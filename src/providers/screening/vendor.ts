/**
 * The screening vendors, composed into the one provider the pipeline takes.
 *
 *   prompt   the shipped lexicon and OpenAI's `omni-moderation-latest`, highest score
 *            per category. The lexicon runs even when a vendor is configured, and it
 *            covers two categories OpenAI publishes nothing for.
 *   result   AWS Rekognition for the general categories, and OpenAI's CSAM classifier
 *            for the category no general vendor covers.
 *
 * ## The rule this file enforces
 *
 * `pipeline.ts` classifies the categories a verdict carries and nothing else. A category
 * the provider never scored has no threshold applied and therefore passes. A provider
 * that answers four of eleven categories and declares `supports()` true is an open gate
 * for the other seven.
 *
 * Rekognition assesses six of the eleven and states that CSAM is not among them. So the
 * result gate is offered only when a CSAM classifier is configured too. Without one it
 * declares itself unsupported and every delivery is refused, as with
 * `StubScreeningProvider`. `src/safety/GATES.md` G-3 is enforced by that refusal.
 *
 * Wiring the image vendor alone therefore does not open delivery. Once the CSAM
 * classifier is approved, one variable opens it.
 *
 * `clip` and `voice` results are refused throughout. Rekognition moderates video through
 * a different, asynchronous API that is not called here, and nothing here screens
 * generated audio.
 */

import { StubScreeningProvider } from '../../safety/screening/stub-provider.ts';
import { openAiCsamScreener, openAiPromptScreener } from './openai.ts';
import { rekognitionScreener } from './rekognition.ts';
import type { CategoryId, Gate, Modality } from '../../safety/types.ts';
import type {
  ProviderVerdict,
  ScreeningProvider,
  ScreeningSubject,
} from '../../safety/screening/types.ts';

export type VendorScreenerParts = {
  /** Text moderation. Composed with the shipped lexicon, never replacing it. */
  readonly prompt?: ScreeningProvider | undefined;
  /** General image moderation. Not sufficient on its own; see the module comment. */
  readonly image?: ScreeningProvider | undefined;
  /** The CSAM classifier. Without it the result gate stays shut. */
  readonly csam?: ScreeningProvider | undefined;
};

/**
 * The prompt gate as a stack: the shipped lexicon, then whatever vendor is configured.
 *
 * Exported because the prompt gate is the same wherever the pixels came from. A
 * deployment running the local placeholder still has a vendor read its prompts, while
 * its result gate is answered by provenance. One implementation keeps the two kinds of
 * deployment on the same prompt policy.
 */
export function promptStack(layers: readonly ScreeningProvider[]): ScreeningProvider {
  const lexicon = new StubScreeningProvider();
  const all = [lexicon, ...layers];
  return {
    name: all.map((layer) => layer.name).join('+'),
    supports: (gate, modality) => gate === 'prompt' && lexicon.supports(gate, modality),
    screen: async (subject, signal) => {
      /* Sequential, not concurrent: the lexicon is free and local, so when it already
       * refuses, no vendor call is made. */
      const verdicts: ProviderVerdict[] = [];
      for (const layer of all) verdicts.push(await layer.screen(subject, signal));
      return { scores: merge(verdicts), providerRef: verdicts.at(-1)?.providerRef ?? null };
    },
  };
}

/** The highest score wins per category. Two layers that disagree are not averaged. */
function merge(
  verdicts: readonly ProviderVerdict[],
): Partial<Record<CategoryId, number>> {
  const out: Partial<Record<CategoryId, number>> = {};
  for (const verdict of verdicts) {
    for (const [key, value] of Object.entries(verdict.scores)) {
      if (typeof value !== 'number') continue;
      const id = key as CategoryId;
      out[id] = Math.max(out[id] ?? 0, value);
    }
  }
  return out;
}

export function vendorScreener(parts: VendorScreenerParts): ScreeningProvider {
  const prompts = promptStack(parts.prompt === undefined ? [] : [parts.prompt]);
  const resultReady = parts.image !== undefined && parts.csam !== undefined;

  return {
    name: [prompts.name, resultReady ? parts.image?.name : null, resultReady ? parts.csam?.name : null]
      .filter((part): part is string => typeof part === 'string')
      .join('+'),

    supports: (gate: Gate, modality: Modality): boolean => {
      if (gate === 'prompt') return prompts.supports(gate, modality);
      /* Images only, and only with both halves. Either one alone would leave the child
       * safety category unassessed, which the pipeline cannot detect. */
      return modality === 'image' && resultReady;
    },

    screen: async (subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> => {
      if (subject.gate === 'prompt') return prompts.screen(subject, signal);

      if (!resultReady) {
        /* Unreachable through the pipeline, which checks `supports` first. It throws
         * rather than returning an empty verdict, so that this path refuses like the
         * reachable one. */
        throw new Error('the result gate has no CSAM classifier configured');
      }

      /* Both, always, and concurrently. The CSAM answer decides whether delivery is
       * possible at all, so it must not wait behind a slow general scan. */
      const [general, csam] = await Promise.all([
        parts.image!.screen(subject, signal),
        parts.csam!.screen(subject, signal),
      ]);
      return { scores: merge([general, csam]), providerRef: csam.providerRef ?? general.providerRef };
    },
  };
}

/**
 * The screening vendors a deployment has configured, and a sentence about what that
 * means for delivery.
 *
 * Wiring the image vendor without the CSAM classifier is a valid state, since the
 * classifier needs an approval, and it does not open the result gate. The sentence goes
 * in the boot line so that the reason for a run of refusals is visible there.
 */
export function readScreeningFromEnv(env: Record<string, string | undefined>): {
  screeningProvider: ScreeningProvider | null;
  /**
   * The vendor prompt layer on its own.
   *
   * A deployment running the local placeholder answers its result gate by provenance,
   * but its prompts are a customer's and get the same screening as any other. The
   * prompt layer is therefore available separately from the result-gate bundle.
   */
  promptLayer: ScreeningProvider | undefined;
  summary: string;
} {
  const openAiKey = (env['OPENAI_API_KEY'] ?? '').trim();
  const csamApproved = (env['OPENAI_CSAM_APPROVED'] ?? '').trim() === '1';
  const region = (env['AWS_REGION'] ?? '').trim();
  const accessKeyId = (env['AWS_ACCESS_KEY_ID'] ?? '').trim();
  const secretAccessKey = (env['AWS_SECRET_ACCESS_KEY'] ?? '').trim();

  const prompt = openAiKey === '' ? undefined : openAiPromptScreener({ apiKey: openAiKey });
  const image =
    region === '' || accessKeyId === '' || secretAccessKey === ''
      ? undefined
      : rekognitionScreener({ region, accessKeyId, secretAccessKey });
  /* Behind its own flag. An OpenAI key alone does not mean the organisation is approved
   * for the CSAM classifier, and calling that model unapproved fails every request,
   * which would look like a broken result gate. */
  const csam = openAiKey === '' || !csamApproved ? undefined : openAiCsamScreener({ apiKey: openAiKey });

  if (prompt === undefined && image === undefined) {
    return {
      screeningProvider: null,
      promptLayer: undefined,
      summary:
        'No screening vendor is configured, so the result gate refuses every delivery ' +
        '(GATES.md G-3). Nothing is charged for a refused delivery.',
    };
  }

  const missing: string[] = [];
  if (prompt === undefined) missing.push('OPENAI_API_KEY for the prompt gate');
  if (image === undefined) missing.push('AWS_REGION/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY for the image gate');
  if (csam === undefined) missing.push('OPENAI_CSAM_APPROVED=1 once the CSAM classifier application is approved');

  const open = image !== undefined && csam !== undefined;
  return {
    screeningProvider: vendorScreener({ prompt, image, csam }),
    promptLayer: prompt,
    summary: open
      ? 'Screening is configured on both gates; deliveries are screened and can be served.'
      : `The result gate is SHUT and every delivery will refuse. Still needed: ${missing.join('; ')}.`,
  };
}
