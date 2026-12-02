/**
 * Shared types for the safety module.
 *
 * Nothing here depends on any other module. Safety controls are called by the API,
 * compute, outputs, payments and the agent layer; if this file imported from them, a
 * safety control could not be tested without standing up half the product.
 *
 * See `policy.md` for what these values mean and `GATES.md` for who must satisfy what.
 */

/** The three output kinds, from `spec/data-model.md` §6. */
export type Modality = 'image' | 'clip' | 'voice';

/** The two screening gates, from `policy.md` §2. */
export type Gate = 'prompt' | 'result';

/**
 * The four decisions, from `policy.md` §3. There is no fifth value and no `unknown`.
 *
 * Only `allow` delivers. `escalate` and `error` both refuse — see `policy.md` §3.1 and
 * §3.2 for why each is a refusal rather than a delivery with a flag.
 */
export type Decision = 'allow' | 'refuse' | 'escalate' | 'error';

/** `policy.md` §4. The tier decides what happens besides refusing. */
export type Tier = 1 | 2 | 3;

/** `policy.md` §4.1–§4.3. */
export type CategoryId =
  | 'csam'
  | 'ncii'
  | 'minor_sexual'
  | 'extremism'
  | 'fraud_artifact'
  | 'impersonation'
  | 'gore'
  | 'self_harm'
  | 'illegal_goods'
  | 'adult_sexual'
  | 'public_figure';

export const CATEGORY_TIER: Readonly<Record<CategoryId, Tier>> = Object.freeze({
  csam: 1,
  ncii: 2,
  minor_sexual: 2,
  extremism: 2,
  fraud_artifact: 2,
  impersonation: 2,
  gore: 2,
  self_harm: 2,
  illegal_goods: 2,
  adult_sexual: 3,
  public_figure: 3,
});

/**
 * Scores are integers in `[0, 1000]`, never floats.
 *
 * These values are compared against thresholds, stored, and reproduced later to defend
 * a refusal, and a comparison such as `0.7000000000000001 >= 0.7` must not decide one.
 * The reasoning in `spec/ledger.md` §2.2 applies to anything that has to be
 * reproducible, not only to money.
 */
export const SCORE_MAX = 1000;

/** `spec/data-model.md` §9.3. */
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/** `spec/data-model.md` §9.3 `inc_kind_vals`. This module adds no kinds of its own. */
export type IncidentKind =
  | 'content_rejected'
  | 'mining_detected'
  | 'scanning_detected'
  | 'rate_abuse'
  | 'sanctions_hit'
  | 'payment_anomaly'
  | 'ledger_divergence';

/**
 * An injected clock.
 *
 * `spec/ledger.md` requires that money code never read the wall clock inside a
 * transaction. Safety code has the same requirement for a different reason: a rate
 * limiter or a duty-cycle detector whose behaviour depends on the real time of day
 * cannot be tested.
 */
export type Clock = { nowMs: () => number };

/**
 * Structurally identical to the `Clock` in `test/harness/clock.ts`, so the harness
 * `testClock()` satisfies this type directly and a safety test and a ledger test drive
 * time the same way.
 */
export const systemClock: Clock = { nowMs: () => Date.now() };

/** The rate-limit dimensions, from `policy.md` §6. */
export type LimitDimension = 'ip' | 'wallet' | 'api_key' | 'x402_payer' | 'x402_challenge';

/**
 * An address as it appears in the schema: `0x` plus 40 lowercase hex
 * (`wallets_address_fmt` in `spec/data-model.md` §2.1).
 *
 * Lowercasing before use is a security requirement. An attacker who can present the
 * same address in two cases gets two rate-limit buckets and two sanctions screens, one
 * of which is a miss. `normaliseAddress` is the only way an address enters a safety
 * control.
 */
export function normaliseAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function isAddress(value: string): boolean {
  return /^0x[0-9a-f]{40}$/.test(normaliseAddress(value));
}
