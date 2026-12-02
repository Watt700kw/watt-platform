/**
 * The daily spend cap, as the agent layer sees it.
 *
 * This module can only refuse a charge, never permit one. `charge()` holds the cap check
 * inside the transaction that writes the money (`spec/ledger.md` §7.1 step 7), and that
 * check is the authority. This module lets an agent learn it is out of budget without a
 * round trip, and gives it the same failure the server would: `402 spend_cap_exceeded`,
 * nothing charged, not retryable.
 *
 * Two rules are enforced here and tested:
 *
 * A refund does not return budget. `spent_uc` never decreases. The remaining budget is
 * computed from the key's monotonic spend for the UTC day, never from the balance and
 * never net of refunds. Otherwise a key with a $1 cap could spend $5 by failing four
 * outputs. The contract fixes the wording: your balance comes back, the day's budget does
 * not.
 *
 * The comparison is `spent + amount > cap`, not `>=`. A charge that lands exactly on the
 * cap is allowed and the next one fails, so a $1 cap spends exactly $1.
 *
 * All amounts are integer micro-credits. This file contains no division.
 */

import { gatewayError, type WattError } from './errors.ts';
import { formatUc, nextUtcMidnight, utcDate } from './format.ts';
import type { ApiKeyUsage, Me } from './client.ts';

/** What the gateway knows about the presenting credential's budget. */
export type Budget = {
  credential: 'session' | 'api_key';
  apiKeyId: string | null;
  /**
   * The cap, or null when there is none to apply. A session has no cap: the kill switch
   * and the cap are properties of a key (`spec/openapi.yaml`).
   */
  dailyCapUc: number | null;
  /** Monotonic spend for the current UTC day. Null when the server did not say. */
  spentTodayUc: number | null;
  /** What the server said is left, when it said. Preferred over arithmetic. */
  remainingTodayUc: number | null;
  /** Next UTC midnight. Caps reset on the UTC day, everywhere. */
  resetsAt: string;
};

function assertInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw gatewayError(
      'internal_error',
      `The WATT API returned a non-integer in ${field}. Money is integer micro-credits.`,
    );
  }
  return value;
}

/**
 * Read the budget off `GET /v1/me`.
 *
 * `credential.remaining_today_uc` and `credential.daily_cap_uc` are both optional in the
 * contract (only `credential.type` is required), so each is treated as absent until it is
 * seen to be a number. Assuming they are present would produce a remaining budget of
 * `NaN`, and every comparison against `NaN` is false, so the cap would never refuse.
 */
export function budgetFromMe(me: Me, nowIso: string): Budget {
  const credential = me.credential.type === 'api_key' ? 'api_key' : 'session';
  const cap = me.credential.daily_cap_uc;
  const remaining = me.credential.remaining_today_uc;

  return {
    credential,
    apiKeyId: me.credential.api_key_id ?? null,
    dailyCapUc: typeof cap === 'number' ? assertInteger(cap, 'credential.daily_cap_uc') : null,
    spentTodayUc: null,
    remainingTodayUc:
      typeof remaining === 'number'
        ? assertInteger(remaining, 'credential.remaining_today_uc')
        : null,
    resetsAt: nextUtcMidnight(nowIso),
  };
}

/**
 * Fill in `spentTodayUc` from `GET /v1/keys/{key_id}/usage`, for a server that did not
 * put `remaining_today_uc` on `/v1/me`.
 *
 * The row picked is the one whose `utc_date` is today's. A missing row means nothing has
 * been spent today, which is zero and not unknown.
 */
export function withUsage(budget: Budget, usage: ApiKeyUsage, nowIso: string): Budget {
  const today = utcDate(nowIso);
  const row = usage.days.find((d) => d.utc_date === today);
  const spent = row === undefined ? 0 : assertInteger(row.spent_uc, 'days[].spent_uc');
  const cap = assertInteger(usage.daily_cap_uc, 'daily_cap_uc');
  return {
    ...budget,
    dailyCapUc: cap,
    spentTodayUc: spent,
    // Recomputed rather than kept: the cap and the spend both came from this response,
    // so they agree with each other, which a stale `remaining` from /v1/me may not.
    remainingTodayUc: Math.max(0, cap - spent),
  };
}

/**
 * What is left of today's budget, or null when the gateway does not know.
 *
 * Null is not zero and must not be treated as zero, or a gateway that could not read a
 * budget would refuse every charge. When this is null, the pre-flight check stands down
 * and `charge()` decides.
 */
export function remainingUc(budget: Budget): number | null {
  if (budget.remainingTodayUc !== null) return budget.remainingTodayUc;
  if (budget.dailyCapUc === null || budget.spentTodayUc === null) return null;
  return Math.max(0, budget.dailyCapUc - budget.spentTodayUc);
}

/**
 * Whether a charge of `amountUc` would cross the cap.
 *
 * Mirrors `spec/ledger.md` §7.1: step 6 skips the cap entirely for a zero amount, and
 * step 7 compares `spent_uc + amountUc > daily_cap_uc`.
 */
export function wouldExceedCap(budget: Budget, amountUc: number): boolean {
  if (amountUc === 0) return false; // §7.1 step 6: a zero charge records no spend.
  const remaining = remainingUc(budget);
  if (remaining === null) return false; // Unknown is not refused; the server decides.
  return amountUc > remaining;
}

/**
 * The `402 spend_cap_exceeded` an agent gets when the pre-flight check refuses.
 *
 * The `details` are the shape `spec/errors.md` §6 fixes, so an agent that parses the
 * server's version parses this one identically. It is a `402` and never a `429`: a cap is
 * a money limit, not a rate limit.
 */
export function spendCapExceeded(budget: Budget, requestedUc: number): WattError {
  const remaining = remainingUc(budget) ?? 0;
  const cap = budget.dailyCapUc;
  const spent = budget.spentTodayUc ?? (cap === null ? null : cap - remaining);

  return gatewayError(
    'spend_cap_exceeded',
    `This costs ${formatUc(requestedUc)} and only ${formatUc(remaining)} of today's ` +
      `budget is left. Nothing was charged. The cap resets at ${budget.resetsAt}.`,
    {
      ...(budget.apiKeyId === null ? {} : { api_key_id: budget.apiKeyId }),
      ...(cap === null ? {} : { daily_cap_uc: cap }),
      ...(spent === null ? {} : { spent_today_uc: spent }),
      requested_uc: requestedUc,
      remaining_uc: remaining,
      resets_at: budget.resetsAt,
    },
  );
}

/** The fixed product wording about refunds and caps. */
export const REFUND_DOES_NOT_RESTORE_BUDGET =
  'Your balance comes back. The day’s budget does not.';
