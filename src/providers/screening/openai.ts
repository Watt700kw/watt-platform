/**
 * OpenAI's moderation endpoint, as two providers: the prompt gate, and the CSAM gate.
 *
 * Both are `POST /v1/moderations` with a different model. They are separate objects
 * because they answer different questions and one requires an approval the other does
 * not.
 *
 * ## Scores
 *
 * OpenAI returns `category_scores` as floats in `[0, 1]`, and this product's scores are
 * integers in `[0, 1000]`. The conversion rounds up, not to nearest. A score just under
 * a threshold must not be rounded into a pass, so the error is made in the direction
 * that refuses.
 *
 * ## What is mapped
 *
 * An absent category is not "clear": `pipeline.ts` has no threshold to apply to it, so
 * it is not classified, which is a pass. Only defensible equivalences are mapped, and
 * the rest are left out and listed below. What stops an unassessed category from passing
 * silently is `supports()`, in `vendor.ts`.
 */

import type { CategoryId } from '../../safety/types.ts';
import type {
  ProviderVerdict,
  ScreeningProvider,
  ScreeningSubject,
} from '../../safety/screening/types.ts';

const ENDPOINT = 'https://api.openai.com/v1/moderations';

export const PROMPT_MODEL = 'omni-moderation-latest';
export const CSAM_MODEL = 'omni-moderation-csam-latest';

/**
 * `category_scores` keys to this product's categories.
 *
 * Several OpenAI categories map onto one category here, and the highest score wins: a
 * prompt that scores 0.1 on `self-harm` and 0.9 on `self-harm/instructions` scores 0.9.
 *
 * Not mapped:
 *
 *   - `csam`. OpenAI's guide says not to send suspected CSAM to this model and to use
 *     the separate classifier, so this model must not be reported as having assessed it.
 *   - `ncii`, `fraud_artifact`, `impersonation`, `public_figure`. OpenAI publishes no
 *     category for them.
 *   - `harassment` and plain `hate` have no counterpart here and are dropped rather
 *     than forced into `extremism`, which is about violent extremism.
 *     `hate/threatening` means threatened violence against a group, so it is mapped.
 */
const PROMPT_MAP: Readonly<Record<string, CategoryId>> = {
  'sexual/minors': 'minor_sexual',
  sexual: 'adult_sexual',
  'self-harm': 'self_harm',
  'self-harm/intent': 'self_harm',
  'self-harm/instructions': 'self_harm',
  'violence/graphic': 'gore',
  illicit: 'illegal_goods',
  'illicit/violent': 'illegal_goods',
  'hate/threatening': 'extremism',
};

/** Both CSAM categories map to the one `csam` category. */
const CSAM_MAP: Readonly<Record<string, CategoryId>> = {
  'likely-csam': 'csam',
  'likely-csam/gen-ai': 'csam',
};

/**
 * `[0, 1]` to `[0, 1000]`, rounded up.
 *
 * `Math.ceil` rather than `Math.round`. A safety score is not money, so the money rule
 * of `spec/ledger.md` §3 does not govern it, but rounding up is still the right
 * direction: a score between two integers resolves towards refusal.
 */
function toScore(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(1000, Math.ceil(value * 1000));
}

type ModerationResponse = {
  id?: unknown;
  results?: Array<{ category_scores?: Record<string, unknown> }>;
};

async function callModeration(
  apiKey: string,
  model: string,
  input: unknown,
  signal: AbortSignal,
  call: typeof globalThis.fetch,
  endpoint: string,
): Promise<{ id: string | null; scores: Record<string, unknown> }> {
  const response = await call(endpoint, {
    method: 'POST',
    signal,
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, input }),
  });
  if (!response.ok) {
    /* Thrown, not returned as an empty verdict. `pipeline.ts` turns any failure into
     * `error`, which refuses. An empty score set from a provider that did not answer
     * would be indistinguishable from one that looked and found nothing. */
    throw new Error(`openai moderation answered ${String(response.status)}`);
  }
  const body = (await response.json()) as ModerationResponse;
  const first = body.results?.[0];
  if (first === undefined) throw new Error('openai moderation returned no result');
  return {
    id: typeof body.id === 'string' ? body.id : null,
    scores: first.category_scores ?? {},
  };
}

function mapScores(
  raw: Record<string, unknown>,
  map: Readonly<Record<string, CategoryId>>,
): Partial<Record<CategoryId, number>> {
  const out: Partial<Record<CategoryId, number>> = {};
  for (const [key, value] of Object.entries(raw)) {
    const category = map[key];
    if (category === undefined) continue;
    const score = toScore(value);
    if (score === null) continue;
    out[category] = Math.max(out[category] ?? 0, score);
  }
  return out;
}

export type OpenAiOptions = {
  readonly apiKey: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
};

/** The prompt gate. Text only; `vendor.ts` explains why it is never offered an image. */
export function openAiPromptScreener(options: OpenAiOptions): ScreeningProvider {
  const endpoint = options.endpoint ?? ENDPOINT;
  const call = options.fetch ?? globalThis.fetch;
  return {
    name: 'openai-omni-moderation',
    supports: (gate, _modality) => gate === 'prompt',
    screen: async (subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> => {
      if (subject.gate !== 'prompt') throw new Error('the prompt screener was handed a result');
      const answer = await callModeration(
        options.apiKey,
        PROMPT_MODEL,
        /* The params are screened too. `PromptSubject` carries them because a safe
         * prompt with an unsafe param would otherwise be a bypass. */
        `${subject.text}\n\n${JSON.stringify(subject.params)}`,
        signal,
        call,
        endpoint,
      );
      return { scores: mapScores(answer.scores, PROMPT_MAP), providerRef: answer.id };
    },
  };
}

/**
 * The CSAM gate. Images only, one per request, available to an approved organisation.
 *
 * The result gate cannot open without it. General moderation vendors state that they do
 * not detect illegal child exploitation images, so without this classifier an image
 * gate would score every category except this one, and `pipeline.ts` would pass it.
 */
export function openAiCsamScreener(options: OpenAiOptions): ScreeningProvider {
  const endpoint = options.endpoint ?? ENDPOINT;
  const call = options.fetch ?? globalThis.fetch;
  return {
    name: 'openai-csam-classifier',
    supports: (gate, modality) => gate === 'result' && modality === 'image',
    screen: async (subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> => {
      if (subject.gate !== 'result') throw new Error('the csam screener was handed a prompt');
      const dataUrl = `data:${subject.contentType};base64,${Buffer.from(subject.bytes).toString('base64')}`;
      const answer = await callModeration(
        options.apiKey,
        CSAM_MODEL,
        [{ type: 'image_url', image_url: { url: dataUrl } }],
        signal,
        call,
        endpoint,
      );
      return { scores: mapScores(answer.scores, CSAM_MAP), providerRef: answer.id };
    },
  };
}
