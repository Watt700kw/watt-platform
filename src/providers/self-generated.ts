/**
 * A screening provider for a deployment whose only generator is the placeholder.
 *
 * It does not screen images. It answers one narrow question, whether this process's own
 * renderer produced these exact bytes, and refuses everything else. That is sufficient
 * for the placeholder, whose output contains no model result. A real model's bytes carry
 * no marker and are refused, so wiring a real model still requires wiring a real
 * screening vendor (`src/safety/GATES.md` G-3).
 *
 * The prompt gate is not reimplemented here. It delegates to `promptStack`, the same
 * stack a deployment with a real model uses: the shipped lexicon plus whatever vendor is
 * configured. Only the result gate is answered by provenance.
 *
 * `scores: {}` on the allow path means no category was assessed. The pipeline reads an
 * empty score set as "nothing detected", so `supports()` must be false for anything this
 * provider cannot vouch for. `stub-provider.ts` documents that hazard.
 */

import { promptStack } from './screening/vendor.ts';
import type { Gate, Modality } from '../safety/types.ts';
import type {
  ProviderVerdict,
  ScreeningProvider,
  ScreeningSubject,
} from '../safety/screening/types.ts';
import type { Marker } from './marker.ts';

/**
 * Raised when the result gate is handed bytes with no valid marker.
 *
 * Thrown rather than returned as a high score, because a score is a judgement about
 * content and this is not one. The pipeline turns any failure into `error`, which
 * refuses, as the unconfigured stub does.
 */
export class NotSelfGenerated extends Error {
  constructor() {
    super('this file was not produced by the local renderer, and there is no screening vendor configured');
    this.name = 'NotSelfGenerated';
  }
}

export function selfGeneratedScreener(
  marker: Marker,
  promptLayer?: ScreeningProvider | undefined,
): ScreeningProvider {
  const prompts = promptStack(promptLayer === undefined ? [] : [promptLayer]);
  return {
    name: `self-generated-only(${prompts.name})`,

    supports: (gate: Gate, modality: Modality): boolean =>
      gate === 'prompt' ? prompts.supports(gate, modality) : modality === 'image',

    screen: async (subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> => {
      if (subject.gate === 'prompt') return prompts.screen(subject, signal);
      if (!marker.verify(subject.bytes)) throw new NotSelfGenerated();
      return { scores: {}, providerRef: 'self-generated' };
    },
  };
}
