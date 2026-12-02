/**
 * What `src/outputs` needs from the outside world, as interfaces.
 *
 * Dependencies are injected, as `spec/ledger.md` §7.2 requires: money code reads no
 * clock, calls no provider and opens no connection of its own. Each of those is a field
 * on `OutputsContext`, so a test can substitute any of them.
 *
 * ## The quarantine store has no reader
 *
 * `GATES.md` G-1 asks for "a quarantine store the delivery path cannot read from".
 * `QuarantineStore` declares `preserve` and nothing else, so the delivery path has no
 * method to call. A `get` guarded only by a comment would not meet the gate.
 */

import type { ModelRecord } from '../models/index.ts';

/** The three kinds, from `spec/data-model.md` §6. Same strings as the safety module's `Modality`. */
export type OutputKind = 'image' | 'clip' | 'voice';

/** `out_state_vals`. */
export type OutputState =
  | 'quoted'
  | 'queued'
  | 'running'
  | 'screening'
  | 'ready'
  | 'failed'
  | 'blocked'
  | 'expired'
  | 'deleted';

/** `out_screening_vals`. This module writes only `pending`, `clear` and `rejected`. */
export type ScreeningState = 'pending' | 'skipped' | 'clear' | 'rejected';

export type GeneratedArtefact = {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  /**
   * For a `clip`, the frames the provider decoded.
   *
   * Passed straight to the result gate. `policy.md` §2.2 names frame sampling as a real
   * weakness; carrying the sample explicitly keeps the sample rate "a visible,
   * reviewable number rather than a vendor default nobody checked".
   */
  readonly sampledFrames: readonly Uint8Array[] | null;
};

export type GenerationRequest = {
  readonly model: ModelRecord;
  readonly prompt: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly unitCount: number;
  readonly outputId: string;
};

/**
 * What a generation attempt produced.
 *
 * `providerCostUc` is reported on both arms. Per `spec/errors.md` §8, a refunded
 * output has negative margin: the provider cost entry stays, and the public books
 * publish it.
 */
export type GenerationResult =
  | {
      readonly kind: 'ready';
      readonly artefact: GeneratedArtefact;
      readonly providerRequestId: string | null;
      readonly providerCostUc: number;
    }
  | {
      readonly kind: 'failed';
      /** Free text for the log and the incident. Never returned to a caller. */
      readonly reason: string;
      readonly providerRequestId: string | null;
      readonly providerCostUc: number;
    };

/**
 * A model provider.
 *
 * `generate` resolves with `kind: 'failed'` when the provider ran and produced something
 * unusable. That is `output_failed`, a 502, and the charge is reversed. It throws
 * `ProviderUnreachable` when the provider could not be reached at all. That is
 * `model_unavailable`, a 503, and nothing is charged because the charge has not yet
 * happened at that point in the sequence.
 *
 * `spec/errors.md` §7 draws the same distinction between `machine_unavailable` and
 * `provider_unavailable`. It decides whether a caller should retry.
 */
export type ModelProvider = {
  readonly slug: string;
  generate: (request: GenerationRequest, signal: AbortSignal) => Promise<GenerationResult>;
};

export class ProviderUnreachable extends Error {
  readonly providerSlug: string;
  constructor(providerSlug: string, message: string) {
    super(message);
    this.name = 'ProviderUnreachable';
    this.providerSlug = providerSlug;
  }
}

/** Where a delivered output's bytes live for 24 hours. */
export type ObjectStore = {
  put: (key: string, bytes: Uint8Array, contentType: string) => Promise<void>;
  get: (key: string) => Promise<{ bytes: Uint8Array; contentType: string } | null>;
  /** True when something was there. Idempotent: deleting nothing is not an error. */
  delete: (key: string) => Promise<boolean>;
};

/**
 * Tier 1 preservation. `policy.md` §4.1, `GATES.md` G-1.
 *
 * Write-only by design; see the module header. A store with a reader is one refactor
 * away from being read by the delivery path.
 */
export type QuarantineStore = {
  preserve: (record: {
    readonly outputId: string;
    readonly walletId: string;
    readonly incidentId: string | null;
    readonly promptDigest: string;
    readonly prompt: string | null;
    readonly contentType: string | null;
    readonly bytes: Uint8Array | null;
    readonly screeningDetail: Readonly<Record<string, unknown>>;
    readonly preservedAt: string;
  }) => Promise<void>;
};

/** An injected clock. Structurally the safety module's `Clock` plus the ISO form the ledger uses. */
export type OutputsClock = {
  nowMs: () => number;
  nowIso: () => string;
};

export const systemOutputsClock: OutputsClock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};
