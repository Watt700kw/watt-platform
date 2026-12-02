/**
 * How much one host token may ask of the API (`docs/marketplace.md` §7.1), and how much
 * at once.
 *
 * A host token is the host's, and so is its agent: a modified agent can send heartbeats,
 * events and registrations as fast as its uplink allows, and hold as many job-feed
 * long-polls as it likes. Each heartbeat and event takes one of the API's ten pool
 * connections and then waits on its machine's lock, so without these limits one token's
 * flood would hold the whole pool, with every customer request, the meter, the stopper and
 * the deposit watcher queued behind it.
 *
 * The limits apply per token, before the token is looked up, so a flood is turned away
 * without a database read:
 *
 *   - heartbeats one per 5 s, burst 3 (§7.1);
 *   - the job feed 60 a minute, burst 10, and at most `AGENT_HELD_FEEDS_LIMIT` held at once;
 *   - registrations and job events together 60 a minute, burst 30 — a machine of eight
 *     GPUs reports twenty-four events in its first seconds;
 *   - at most `AGENT_POSTS_IN_FLIGHT_LIMIT` of its POSTs in flight at once. The agent sends
 *     one at a time (§7.1); two leaves room for a request the agent timed out and the API
 *     has not finished.
 *
 * Keyed by the digest of the token as presented, so a token that does not exist is limited
 * like one that does and costs a lookup only when its bucket allows one. GCRA, with the
 * arithmetic of `src/safety/ratelimit/limiter.ts`, in this process, which is correct for
 * the single API process this product runs.
 */

import { errors } from '../api/errors.ts';
import { gcraFor, type Gcra } from '../safety/ratelimit/limiter.ts';
import type { Limit } from '../safety/ratelimit/limits.ts';

export type AgentRouteClass = 'heartbeat' | 'feed' | 'report';

export const AGENT_LIMITS: Readonly<Record<AgentRouteClass, Limit>> = Object.freeze({
  heartbeat: { perMinute: 12, burst: 3 },
  feed: { perMinute: 60, burst: 10 },
  report: { perMinute: 60, burst: 30 },
});

export const AGENT_POSTS_IN_FLIGHT_LIMIT = 2;
export const AGENT_HELD_FEEDS_LIMIT = 2;

/** Buckets not touched for this long are dropped, so the map stays the size of the traffic. */
const SWEEP_EVERY_MS = 60_000;

export type AgentLimiter = {
  /** Spends one request of `routeClass` for this token, or refuses it with `rate_limited`. */
  check(tokenDigest: string, routeClass: AgentRouteClass, nowMs: number): void;
  /**
   * Holds one of this token's slots of `kind` for the duration of `work`, or refuses with
   * `concurrency_limited` while every slot is taken.
   */
  hold<T>(tokenDigest: string, kind: 'post' | 'feed', work: () => Promise<T>): Promise<T>;
};

export function agentLimiter(): AgentLimiter {
  const gcra: Record<AgentRouteClass, Gcra> = {
    heartbeat: gcraFor(AGENT_LIMITS.heartbeat),
    feed: gcraFor(AGENT_LIMITS.feed),
    report: gcraFor(AGENT_LIMITS.report),
  };
  /** Theoretical arrival time per bucket, in microseconds. */
  const arrivals = new Map<string, number>();
  const inFlight = new Map<string, number>();
  let sweptAtMs = 0;

  const sweep = (nowMs: number): void => {
    if (nowMs - sweptAtMs < SWEEP_EVERY_MS) return;
    sweptAtMs = nowMs;
    const nowMicros = nowMs * 1_000;
    for (const [key, tat] of arrivals) if (tat <= nowMicros) arrivals.delete(key);
  };

  return {
    check(tokenDigest, routeClass, nowMs) {
      sweep(nowMs);
      const limit = AGENT_LIMITS[routeClass];
      const { emissionIntervalMicros, delayToleranceMicros } = gcra[routeClass];
      const nowMicros = nowMs * 1_000;
      const key = `${routeClass}:${tokenDigest}`;
      const effective = Math.max(arrivals.get(key) ?? nowMicros, nowMicros);
      const allowAtMicros = effective - delayToleranceMicros;
      if (allowAtMicros > nowMicros) {
        const retryAfterSeconds = Math.max(1, Math.ceil((allowAtMicros - nowMicros) / 1_000_000));
        throw errors.rate_limited('Too many requests from this host token. Slow down and retry.', {
          details: { scope: 'host_token', limit: limit.perMinute, window_seconds: 60, retry_after_seconds: retryAfterSeconds },
          retryAfterSeconds,
        });
      }
      arrivals.set(key, effective + emissionIntervalMicros);
    },

    async hold(tokenDigest, kind, work) {
      const limit = kind === 'post' ? AGENT_POSTS_IN_FLIGHT_LIMIT : AGENT_HELD_FEEDS_LIMIT;
      const key = `${kind}:${tokenDigest}`;
      const held = inFlight.get(key) ?? 0;
      if (held >= limit) {
        throw errors.concurrency_limited('Too many requests from this host token at once. Wait for the ones in flight.', {
          details: { limit, retry_after_seconds: 1 },
          retryAfterSeconds: 1,
        });
      }
      inFlight.set(key, held + 1);
      try {
        return await work();
      } finally {
        const left = (inFlight.get(key) ?? 1) - 1;
        if (left <= 0) inFlight.delete(key);
        else inFlight.set(key, left);
      }
    },
  };
}
