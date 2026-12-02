/**
 * Everything the output path is given, in one object.
 *
 * Dependencies are injected, as `spec/ledger.md` §7.2 requires: this code reads no
 * clock, calls no vendor and opens no connection of its own. Each of those is a field
 * here, so a test can substitute any of them.
 *
 * Two fields are not optional, following the loud-or-silent ranking in `GATES.md` §1.2:
 *
 *   - `screener`. A deployment that could leave it out would generate unscreened
 *     images. The shipped stub refuses every generated artefact, so an unconfigured
 *     vendor yields a product that cannot deliver rather than one that delivers
 *     unscreened. That is the self-enforcing half of G-3, and it holds only if `null`
 *     cannot be passed here.
 *   - `quarantine`. `NullQuarantineStore` throws rather than discarding, so a missing
 *     quarantine store fails on the first Tier 1 hit instead of going unnoticed until
 *     an audit.
 */

import type { Pool } from '../ledger/db.ts';
import type { ModelRegistry } from '../models/index.ts';
import type { Screener } from '../safety/screening/pipeline.ts';
import type { Limiter } from '../safety/ratelimit/limiter.ts';
import type {
  ModelProvider,
  ObjectStore,
  OutputsClock,
  QuarantineStore,
} from './ports.ts';
import type { X402Port } from './x402.ts';

/** `spec/data-model.md` §6.2: `expires_at` is `created_at + 24 hours`. */
export const RETENTION_HOURS = 24;

export type OutputsContext = {
  readonly pool: Pool;
  readonly registry: ModelRegistry;
  /** The safety screening pipeline. Called, never re-implemented: `GATES.md` G-3. */
  readonly screener: Screener;
  readonly provider: ModelProvider;
  readonly store: ObjectStore;
  /** Write-only. `GATES.md` G-1. */
  readonly quarantine: QuarantineStore;
  readonly limiter: Limiter;
  /**
   * The x402 half. `null` means this deployment serves no x402 traffic, and an
   * unauthenticated call then gets `401`.
   *
   * That is the one configuration in which `POST /v1/outputs` does not answer `402`.
   * It is still never open: `open-endpoint.test.ts` probes a server built without a
   * port and asserts the refusal.
   */
  readonly x402: X402Port | null;
  readonly clock: OutputsClock;
  /** Salts `sessions.ip_digest` and the limiter's IP key. Never a raw address. */
  readonly ipSalt: string;
  /** How long a provider call may take before it is `output_failed`. */
  readonly generationTimeoutMs: number;
  readonly retentionHours?: number;
};

export const GENERATION_TIMEOUT_MS = 120_000;
