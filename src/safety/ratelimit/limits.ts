/**
 * The limit table.
 *
 * `policy.md` §6. Limits are per minute with a burst allowance, across the five
 * dimensions in `types.ts` and five route classes. A flat per-endpoint limit would be
 * either too tight for reads or too loose for generation, which is why routes are
 * grouped into classes.
 */

import type { LimitDimension } from '../types.ts';

/**
 * Route classes. A route belongs to exactly one.
 *
 * `generate` is `POST /v1/outputs`, the expensive one and the only x402 route. `rent`
 * is instance creation. `money` is top-ups and payouts. `auth` is the sign-in nonce
 * and verify pair, which is a brute-force surface rather than a cost surface.
 */
export type RouteClass = 'generate' | 'rent' | 'read' | 'auth' | 'money';

export type Limit = {
  /** Sustained rate. This is the number reported in the error's `details.limit`. */
  perMinute: number;
  /** How far ahead of the sustained rate a caller may run. */
  burst: number;
};

/**
 * `null` means the dimension does not apply to that route class. For example,
 * `x402_payer` is null on machine rental, because `spec/openapi.yaml` says x402 does
 * not apply to machine rental.
 */
export type LimitTable = Readonly<
  Record<RouteClass, Readonly<Partial<Record<LimitDimension, Limit>>>>
>;

export const DEFAULT_LIMITS: LimitTable = Object.freeze({
  generate: Object.freeze({
    // Authenticated callers sit behind a balance and a daily spend cap as well, so these
    // bound work rather than money. 120/min is roughly two outputs a second sustained.
    wallet: { perMinute: 120, burst: 40 },
    api_key: { perMinute: 120, burst: 40 },

    /* `policy.md` §6.2: an x402 payer has no balance and no daily cap, so this is the
     * only ceiling on their volume. It is not tighter than the authenticated
     * dimensions, because an agent paying per request is a customer and should not be
     * throttled below a session holder. It is not looser either. */
    x402_payer: { perMinute: 120, burst: 40 },

    /* The pre-payment challenge, keyed by IP. It is credited back on settlement (see
     * `README.md` §2), which lets it be generous without leaving a free, unmetered
     * quote endpoint open. */
    x402_challenge: { perMinute: 120, burst: 60 },

    // A backstop under everything, including authenticated traffic from one host.
    ip: { perMinute: 240, burst: 80 },
  }),

  rent: Object.freeze({
    // One running machine per wallet at launch, so a high rate here buys a caller
    // nothing but churn, and churn costs provider allocations.
    wallet: { perMinute: 10, burst: 5 },
    api_key: { perMinute: 10, burst: 5 },
    ip: { perMinute: 30, burst: 10 },
  }),

  read: Object.freeze({
    wallet: { perMinute: 600, burst: 120 },
    api_key: { perMinute: 600, burst: 120 },
    ip: { perMinute: 600, burst: 120 },
  }),

  auth: Object.freeze({
    /* Tight, and keyed by IP because there is no identity yet. The surface being
     * protected is nonce issuance and signature verification: `spec/errors.md` §3 has
     * `nonce_already_used` and `invalid_signature`, both of which are cheap to probe. */
    ip: { perMinute: 20, burst: 10 },
  }),

  money: Object.freeze({
    wallet: { perMinute: 20, burst: 5 },
    ip: { perMinute: 30, burst: 10 },
  }),
});
