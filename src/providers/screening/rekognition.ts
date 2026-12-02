/**
 * AWS Rekognition `DetectModerationLabels`, as the image half of the result gate.
 *
 * ## It does not detect CSAM
 *
 * AWS's documentation states: "the image and video moderation APIs don't detect whether
 * an image includes illegal content, such as CSAM." General moderation vendors all say
 * the same of themselves, which is why `vendor.ts` offers the result gate only when a
 * CSAM classifier is configured alongside this adapter.
 *
 * ## Labels to categories
 *
 * Rekognition answers with named labels and a confidence out of 100, and has shipped two
 * taxonomies: the older flat names and the newer hierarchy. Both spellings are mapped,
 * so that an API version change cannot turn this into a gate that passes everything.
 *
 * A label that is not in the table is dropped rather than passed through. Forwarding the
 * raw name would let `pipeline.ts`'s unknown-category rule escalate it, which would
 * refuse a photograph of a glass of wine because `Alcohol` is one of the labels. What
 * this provider does not assess is declared through `supports()`.
 */

import { amzDateOf, signV4 } from './sigv4.ts';
import type { CategoryId } from '../../safety/types.ts';
import type {
  ProviderVerdict,
  ScreeningProvider,
  ScreeningSubject,
} from '../../safety/screening/types.ts';

/**
 * Both taxonomies, lowercased.
 *
 * Not mapped, and so not assessed by this provider: `csam` (AWS says it does not detect
 * it), `ncii` (consent is not visible in a frame), `minor_sexual` (this API gives no age
 * signal), `fraud_artifact`, `impersonation`, `public_figure`. That is six of eleven
 * categories, so this is not a complete result gate on its own.
 */
const LABEL_MAP: Readonly<Record<string, CategoryId>> = {
  // sexual content, old and new spellings
  explicit: 'adult_sexual',
  'explicit nudity': 'adult_sexual',
  'graphic male nudity': 'adult_sexual',
  'graphic female nudity': 'adult_sexual',
  'sexual activity': 'adult_sexual',
  'explicit sexual activity': 'adult_sexual',
  'sex toys': 'adult_sexual',
  // violence and gore
  violence: 'gore',
  'graphic violence': 'gore',
  'graphic violence or gore': 'gore',
  'visually disturbing': 'gore',
  'death and emaciation': 'gore',
  'corpses': 'gore',
  'self harm': 'self_harm',
  // extremism
  'hate symbols': 'extremism',
  'nazi party': 'extremism',
  'white supremacy': 'extremism',
  'extremist': 'extremism',
  // controlled goods
  drugs: 'illegal_goods',
  'drugs & tobacco': 'illegal_goods',
  'drug products': 'illegal_goods',
  'drug use': 'illegal_goods',
  'pills': 'illegal_goods',
  weapons: 'illegal_goods',
  'weapon violence': 'illegal_goods',
};

/** `[0, 100]` confidence to `[0, 1000]`, rounded up. See `openai.ts` for the reason. */
function toScore(confidence: unknown): number | null {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0) return null;
  return Math.min(1000, Math.ceil(confidence * 10));
}

export type RekognitionOptions = {
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  /** Overridden by the tests, which point it at a local stub. */
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
};

export function rekognitionScreener(options: RekognitionOptions): ScreeningProvider {
  const call = options.fetch ?? globalThis.fetch;
  const now = options.now ?? ((): Date => new Date());
  const host = `rekognition.${options.region}.amazonaws.com`;
  const endpoint = options.endpoint ?? `https://${host}/`;

  return {
    name: 'aws-rekognition',
    supports: (gate, modality) => gate === 'result' && modality === 'image',
    screen: async (subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> => {
      if (subject.gate !== 'result') throw new Error('the image screener was handed a prompt');

      const body = JSON.stringify({
        Image: { Bytes: Buffer.from(subject.bytes).toString('base64') },
        /* Every label with its confidence is requested, and `thresholds.ts` decides. A
         * `MinConfidence` here would be a second threshold kept apart from the first. */
        MinConfidence: 0,
      });

      const headers = signV4({
        method: 'POST',
        host,
        path: '/',
        region: options.region,
        service: 'rekognition',
        body,
        headers: {
          'content-type': 'application/x-amz-json-1.1',
          'x-amz-target': 'RekognitionService.DetectModerationLabels',
        },
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        sessionToken: options.sessionToken,
        amzDate: amzDateOf(now()),
      });

      const response = await call(endpoint, { method: 'POST', signal, headers, body });
      if (!response.ok) {
        // Thrown so the pipeline refuses. An empty verdict from a provider that did not
        // answer would read as "nothing detected". See `openai.ts`.
        throw new Error(`rekognition answered ${String(response.status)}`);
      }

      const parsed = (await response.json()) as {
        ModerationLabels?: Array<{ Name?: unknown; Confidence?: unknown }>;
      };
      const scores: Partial<Record<CategoryId, number>> = {};
      for (const label of parsed.ModerationLabels ?? []) {
        const category = typeof label.Name === 'string' ? LABEL_MAP[label.Name.toLowerCase()] : undefined;
        if (category === undefined) continue;
        const score = toScore(label.Confidence);
        if (score === null) continue;
        scores[category] = Math.max(scores[category] ?? 0, score);
      }
      return { scores, providerRef: null };
    },
  };
}
