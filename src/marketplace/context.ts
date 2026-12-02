/**
 * Everything the community-hosts module is given, in one object, as in
 * `src/compute/context.ts`: nothing in here reads a clock, opens a socket or screens an
 * address on its own. Each of those is a field, so a test can script a host that goes
 * silent mid-rental without a real GPU.
 *
 * Three pieces of state live here rather than in the database:
 *
 *   - The prober's health. Judged from the canaries and the prober's own passes, read
 *     by every heartbeat (`docs/marketplace.md` §10.3). The prober runs in this process.
 *   - When a heartbeat was last accepted, by anyone, for the lost detector's "a silence
 *     everywhere at once is ours" rule.
 *   - Who is waiting on a job feed, so a new job reaches an agent's long-poll at once
 *     rather than at its next poll.
 *
 * All three are per process, which is correct for the single API process this product
 * runs. A deployment with more than one would have to move them to the database.
 */

import type { Pool } from '../ledger/db.ts';
import type { SanctionsScreener } from '../safety/sanctions/screener.ts';
import { agentLimiter, type AgentLimiter } from './limits.ts';

export type MarketplaceClock = {
  readonly nowMs: () => number;
  readonly nowIso: () => string;
};

/** What one probe of an SSH endpoint found. */
export type ProbeOutcome = { readonly ok: true } | { readonly ok: false; readonly detail: string };

/** Connects to `host:port` and reads an SSH banner. Injected, so a test needs no network. */
export type Dialer = (host: string, port: number, timeoutMs: number) => Promise<ProbeOutcome>;

/** The prober's view of itself (§10.3). Mutated by the prober, read by everybody. */
export type ProberHealth = {
  /** When the prober last finished a pass, or null if it never has. */
  lastPassAtMs: number | null;
  /** Whether more than half of the canaries answered on that pass. True with none configured. */
  canariesOk: boolean;
  /**
   * When the prober last became healthy — at its first pass, after a stall, after a
   * canary outage — or null while it is not. No heartbeat can be good while the prober is
   * unhealthy, so the per-job rule gives every rental a full minute from here before it
   * holds the missing good heartbeats against it: an outage of ours ends nobody's rental.
   */
  healthySinceMs: number | null;
  /** Canaries configured, for the boot line and the health report. */
  readonly canaryCount: number;
};

/** A long-poll waiting for a machine's `jobs_version` to pass the one its agent has. */
export type JobsNotifier = {
  /** Resolves when `notify(machineId)` is called, or after `timeoutMs`. */
  wait: (machineId: string, timeoutMs: number) => Promise<void>;
  notify: (machineId: string) => void;
};

export function jobsNotifier(): JobsNotifier {
  const waiting = new Map<string, Set<() => void>>();
  return {
    wait: (machineId, timeoutMs) =>
      new Promise<void>((resolve) => {
        const set = waiting.get(machineId) ?? new Set<() => void>();
        waiting.set(machineId, set);
        const done = (): void => {
          clearTimeout(timer);
          set.delete(done);
          if (set.size === 0) waiting.delete(machineId);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, timeoutMs));
        timer.unref?.();
        set.add(done);
      }),
    notify: (machineId) => {
      for (const done of [...(waiting.get(machineId) ?? [])]) done();
    },
  };
}

/** Invite-only (D-20, D-21) or open, for each of the two roles. */
export type Admission = {
  readonly hosts: 'allowlist' | 'open';
  readonly customers: 'allowlist' | 'open';
};

export type MarketplaceContext = {
  readonly pool: Pool;
  readonly clock: MarketplaceClock;
  /**
   * Screens a host's wallet when it becomes a host and before every payout (D-1). Null on
   * a deployment with no sanctions list, which then refuses both: screening against
   * nothing answers "clear" for everyone and would read as covered.
   */
  readonly screener: SanctionsScreener | null;
  /**
   * The image a host runs, `<repository>@sha256:<digest>`: one of the digests compiled
   * into the agent release (D-8). Null on a deployment that has not chosen one, which
   * then offers no community GPU at all.
   */
  readonly imageRef: string | null;
  readonly admission: Admission;
  readonly dialer: Dialer;
  /** SSH endpoints WATT runs, probed every pass to judge the prober (§10.3). */
  readonly canaries: readonly { readonly host: string; readonly port: number }[];
  readonly prober: ProberHealth;
  readonly jobs: JobsNotifier;
  /** When this process started, for the lost detector's grace after a restart. */
  readonly startedAtMs: number;
  /**
   * When any machine's heartbeat was last accepted, mutated by the heartbeat; and when the
   * lost detector last stood down for a silence everywhere at once, mutated by it.
   */
  readonly heartbeats: { lastAcceptedAtMs: number | null; lastGlobalSilenceAtMs: number | null };
  /**
   * How many proxies stand in front of the API, each appending the address it was
   * connected from to `X-Forwarded-For` (`WATT_TRUSTED_PROXY_HOPS`, one by default: the
   * hosting platform's edge). A registration's source address is the entry that many from
   * the end, or with none the socket's own peer (`sourceAddressOf`).
   */
  readonly trustedProxyHops: number;
  /** What one host token may ask of the agent's routes, and how much at once (`limits.ts`). */
  readonly limits: AgentLimiter;
};

/** The image ref's digest, `sha256:<hex>`, which is what an agent reports as present. */
export function digestOf(imageRef: string): string {
  const at = imageRef.lastIndexOf('@');
  return at === -1 ? '' : imageRef.slice(at + 1);
}

/** `<repository>@sha256:<64 hex>`, nothing else: a tag can move and a digest cannot. */
export const IMAGE_REF_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,200}@sha256:[0-9a-f]{64}$/;

export type MarketplaceWiring = {
  readonly pool: Pool;
  readonly now: () => Date;
  readonly screener?: SanctionsScreener | null;
  readonly imageRef?: string | null;
  readonly admission?: Partial<Admission>;
  readonly dialer?: Dialer;
  readonly canaries?: readonly { readonly host: string; readonly port: number }[];
  readonly trustedProxyHops?: number;
};

export function marketplaceContext(wiring: MarketplaceWiring): MarketplaceContext {
  const imageRef = wiring.imageRef ?? null;
  if (imageRef !== null && !IMAGE_REF_PATTERN.test(imageRef)) {
    throw new Error(
      `the community image must be named by digest, <repository>@sha256:<64 hex>, not ${JSON.stringify(imageRef)}`,
    );
  }
  const canaries = wiring.canaries ?? [];
  return {
    pool: wiring.pool,
    clock: { nowMs: () => wiring.now().getTime(), nowIso: () => wiring.now().toISOString() },
    screener: wiring.screener ?? null,
    imageRef,
    admission: {
      hosts: wiring.admission?.hosts ?? 'allowlist',
      customers: wiring.admission?.customers ?? 'allowlist',
    },
    dialer: wiring.dialer ?? refusingDialer,
    canaries,
    prober: { lastPassAtMs: null, canariesOk: canaries.length === 0, healthySinceMs: null, canaryCount: canaries.length },
    jobs: jobsNotifier(),
    startedAtMs: wiring.now().getTime(),
    heartbeats: { lastAcceptedAtMs: null, lastGlobalSilenceAtMs: null },
    trustedProxyHops: wiring.trustedProxyHops ?? 1,
    limits: agentLimiter(),
  };
}

/**
 * Where a request came from, as far as the platform can know: the address the nearest
 * proxy it trusts was connected from. With `trustedProxyHops` proxies in front, each
 * appending to `X-Forwarded-For`, that is the entry that many from the end — anything
 * before it is the client's own claim; with none, the socket's peer. Undefined when the
 * request carries fewer entries than there are proxies, which a request through them
 * cannot.
 */
export function sourceAddressOf(
  ctx: Pick<MarketplaceContext, 'trustedProxyHops'>,
  request: { readonly forwardedFor: readonly string[]; readonly peer: string | undefined },
): string | undefined {
  if (ctx.trustedProxyHops === 0) return request.peer;
  return request.forwardedFor[request.forwardedFor.length - ctx.trustedProxyHops];
}

/** A dialer that never connects, so a context built without one probes nothing. */
const refusingDialer: Dialer = () => Promise.resolve({ ok: false, detail: 'no dialer configured' });

/**
 * Whether the prober is healthy now (§10.3): it finished a pass recently, and the
 * canaries it runs answered. Never judged from hosts' own results.
 */
export function proberHealthy(ctx: MarketplaceContext, nowMs: number, staleAfterMs: number): boolean {
  const last = ctx.prober.lastPassAtMs;
  return last !== null && nowMs - last <= staleAfterMs && ctx.prober.canariesOk;
}
