/**
 * The `OutputsContext` a running deployment uses, as opposed to the one the tests
 * build.
 *
 * `POST /v1/outputs` is in the frozen contract, so the route must exist, and
 * `coverage.test.ts` fails a handler that has no route. The dependencies are wired as
 * follows:
 *
 *   registry    DbModelRegistry. Reads the catalog from PostgreSQL.
 *   screener    The real pipeline over StubScreeningProvider. The pipeline, the
 *               fail-closed behaviour and the incident trail are real; the component
 *               that scores a prompt is a stub. GATES.md ranks a real screening
 *               provider as a launch blocker.
 *   provider    unconfiguredProvider() by default, which refuses with
 *               dependency_unavailable. A deployment that sets
 *               WATT_PLACEHOLDER_PROVIDER gets `placeholderProvider()` instead, which
 *               generates a labelled image locally so that the delivery path runs. See
 *               `readProviderFromEnv` for why that is gated and refused in production.
 *   store       MemoryObjectStore by default: bytes live in the process and do not
 *               survive a restart. Set WATT_OBJECT_DIR to a directory that does (a
 *               mounted volume) to use a DiskObjectStore. See `readObjectStoreFromEnv`.
 *   quarantine  MemoryQuarantineStore, write-only per G-1.
 *   limiter     The real Limiter over an in-process store. Correct for one node only:
 *               two nodes would each count to the limit.
 *   x402        null. This deployment serves no x402 traffic, so an unauthenticated
 *               call gets 401 rather than a 402 challenge. `context.ts` documents this
 *               configuration.
 */

import type { Pool } from '../ledger/db.ts';
import { DbModelRegistry } from '../models/registry.ts';
import { createScreener } from '../safety/screening/pipeline.ts';
import { StubScreeningProvider } from '../safety/screening/stub-provider.ts';
import { InMemoryIncidentStore } from '../safety/incidents.ts';
import { InMemoryLimitStore, Limiter } from '../safety/ratelimit/limiter.ts';
import { DEFAULT_LIMITS } from '../safety/ratelimit/limits.ts';
import { MemoryObjectStore, MemoryQuarantineStore } from './store.ts';
import { DiskObjectStore } from './disk-store.ts';
import type { ObjectStore } from './ports.ts';
import { unconfiguredProvider } from './unconfigured.ts';
import { placeholderProvider } from '../providers/placeholder.ts';
import { createMarker } from '../providers/marker.ts';
import { selfGeneratedScreener } from '../providers/self-generated.ts';
import type { ScreeningProvider } from '../safety/screening/types.ts';
import type { ModelProvider } from './ports.ts';
import type { OutputsContext } from './context.ts';

export type OutputsWiring = {
  readonly pool: Pool;
  readonly ipSalt: string;
  readonly now: () => Date;
  /** The model provider. Omitted, the deployment refuses to generate. */
  readonly provider?: ModelProvider;
  /**
   * The screening vendor behind the pipeline. Omitted, it is `StubScreeningProvider`,
   * whose result gate declares itself unsupported and therefore refuses every delivery.
   */
  readonly screeningProvider?: ScreeningProvider;
  /** Where delivered bytes live. Omitted, they live in this process and are lost with it. */
  readonly store?: ObjectStore;
  readonly generationTimeoutMs?: number;
};

export function outputsContext(wiring: OutputsWiring): OutputsContext {
  // One clock, three shapes. `OutputsClock` wants nowMs and nowIso; the screener and
  // the limiter want a `Clock`. All three read the same injected `now`, so a test that
  // moves time moves it everywhere.
  const clock = {
    now: () => wiring.now(),
    nowMs: () => wiring.now().getTime(),
    nowIso: () => wiring.now().toISOString(),
  };
  return {
    pool: wiring.pool,
    registry: new DbModelRegistry(wiring.pool),
    screener: createScreener({
      provider: wiring.screeningProvider ?? new StubScreeningProvider(),
      incidents: new InMemoryIncidentStore(),
      clock,
      timeoutMs: 4_000,
    }),
    provider: wiring.provider ?? unconfiguredProvider(),
    store: wiring.store ?? new MemoryObjectStore(),
    quarantine: new MemoryQuarantineStore(),
    limiter: new Limiter({
      store: new InMemoryLimitStore(),
      clock,
      table: DEFAULT_LIMITS,
      storeMayFail: false,
      onStoreError: () => undefined,
    }),
    x402: null,
    clock,
    ipSalt: wiring.ipSalt,
    generationTimeoutMs: wiring.generationTimeoutMs ?? 120_000,
  };
}

/** Environments where a placeholder must never stand in for a model. */
const PROTECTED = new Set(['production', 'prod', 'staging']);

/**
 * The provider a deployment asked for, or an explanation.
 *
 * The placeholder is gated behind a variable and refused in production. It delivers a
 * file, and a delivered file is what the customer pays for. On a demo funded by
 * promotional credit that is acceptable. On a deployment taking real money it would
 * charge for work that was not done, and a label on the image does not change that, so
 * such a deployment keeps refusing with `dependency_unavailable` until a real provider
 * is wired.
 *
 * A malformed value is reported rather than treated as off, as `readDemoCredit` does.
 */
export function readProviderFromEnv(
  env: Record<string, string | undefined>,
  /**
   * The vendor prompt layer, passed in rather than built here: this module may not name
   * a safety category (`GATES.md` G-3, enforced by `gates.test.ts`). The placeholder's
   * screener composes it, so a demo deployment reads prompts the same way a real one
   * does while answering its result gate by provenance.
   */
  promptLayer?: ScreeningProvider | undefined,
):
  | { provider: ModelProvider; screeningProvider: ScreeningProvider; kind: 'placeholder' }
  | null
  | { problem: string } {
  const raw = (env['WATT_PLACEHOLDER_PROVIDER'] ?? '').trim().toLowerCase();
  if (raw === '' || raw === '0' || raw === 'false' || raw === 'off') return null;
  if (raw !== '1' && raw !== 'true' && raw !== 'on') {
    return { problem: `WATT_PLACEHOLDER_PROVIDER must be 1 or 0, got "${raw}".` };
  }
  const environment = (env['WATT_ENV'] ?? '').toLowerCase();
  if (PROTECTED.has(environment)) {
    return {
      problem:
        `WATT_PLACEHOLDER_PROVIDER is set but WATT_ENV=${environment}; ignoring it. ` +
        'A placeholder must not be sold for real money.',
    };
  }
  /* One marker, shared by the renderer that signs and the gate that verifies. It is
   * built here because this is the only place that knows both halves belong to the
   * same deployment. The key never leaves this closure and is lost with the process. */
  const marker = createMarker();
  return {
    provider: placeholderProvider({ marker }),
    screeningProvider: selfGeneratedScreener(marker, promptLayer),
    kind: 'placeholder',
  };
}

/**
 * The object store a deployment asked for.
 *
 * Not gated by environment the way the placeholder is: a durable store is better than
 * an ephemeral one everywhere, including production. It is not the default only
 * because it needs a directory to be chosen.
 *
 * It cannot verify that the directory survives a restart, since that depends on the
 * platform. The caller logs which store it selected, so the answer is visible in the
 * boot line.
 */
export function readObjectStoreFromEnv(
  env: Record<string, string | undefined>,
): { store: ObjectStore; where: string } | null {
  const dir = (env['WATT_OBJECT_DIR'] ?? '').trim();
  if (dir === '') return null;
  return { store: new DiskObjectStore(dir), where: dir };
}
