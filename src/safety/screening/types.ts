/**
 * The screening vendor interface.
 *
 * A working stub ships behind this interface, and the choice of vendor is an open
 * decision: `GATES.md` §5 V-1.
 *
 * A provider returns scores and the pipeline applies policy. A provider that returns
 * "blocked" has made a policy decision that cannot be audited, cannot be reproduced
 * when thresholds change, and cannot be compared against a second vendor. Scores go
 * in, a decision comes out, and the thresholds live in one versioned file.
 */

import type { CategoryId, Gate, Modality } from '../types.ts';

export type PromptSubject = {
  gate: 'prompt';
  modality: Modality;
  text: string;
  /** The request's structured `params`. Screened too: a safe prompt with an unsafe param is a bypass. */
  params: Readonly<Record<string, unknown>>;
};

export type ResultSubject = {
  gate: 'result';
  modality: Modality;
  contentType: string;
  bytes: Uint8Array;
  durationMs: number | null;
  /**
   * For `clip`, the decoded frames the caller sampled. `policy.md` §2.2 names frame
   * sampling as a real weakness. Making the sample explicit here keeps the sample rate
   * a visible, reviewable number rather than a vendor default nobody checked.
   */
  sampledFrames: readonly Uint8Array[] | null;
};

export type ScreeningSubject = PromptSubject | ResultSubject;

/** Integer scores in `[0, 1000]`. A category the provider did not assess is absent. */
export type ProviderVerdict = {
  scores: Readonly<Partial<Record<CategoryId, number>>>;
  /** The vendor's own id for this call, so a decision can be taken back to them. */
  providerRef: string | null;
};

export type ScreeningProvider = {
  readonly name: string;

  /**
   * Whether this provider can assess this gate and modality.
   *
   * Without this method, a vendor that does images but not audio would be handed a
   * voice clip and return an empty score set, which reads as "nothing detected" and
   * delivers. `false` here makes the pipeline return `error`, which refuses. See
   * `pipeline.test.ts`, "an unsupported modality refuses".
   */
  supports: (gate: Gate, modality: Modality) => boolean;

  /**
   * Reject or throw on failure. The pipeline converts any failure into `error`, which
   * refuses. A provider must never return a verdict it is not confident it produced.
   */
  screen: (subject: ScreeningSubject, signal: AbortSignal) => Promise<ProviderVerdict>;
};
