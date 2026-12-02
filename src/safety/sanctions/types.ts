/**
 * Sanctions screening.
 *
 * Paying wallets are screened at top-up, at payout and at x402 settlement. `policy.md`
 * §5.2 explains why the ordering carries more weight than the screening itself, and
 * `screenThenSettle` in `screener.ts` makes the ordering structural.
 *
 * The statuses are the schema's: `wallets.sanctions_status` in `spec/data-model.md`
 * §2.1 is `CHECK`-constrained to these four, and this module adds none.
 */

import type { Severity } from '../types.ts';

export type SanctionsStatus = 'unchecked' | 'clear' | 'flagged' | 'blocked';

/** What the caller is trying to do. The decision differs by direction of value. */
export type SanctionsAction =
  /** Value coming in: a USDG or ETH top-up. */
  | 'deposit'
  /** Value going out: `/v1/payouts`. */
  | 'payout'
  /** An x402 payment being settled into a deposit. */
  | 'x402_settle'
  /** Delivering the product, with no money movement of its own. */
  | 'service';

export type SanctionsFinding = {
  status: SanctionsStatus;
  /** Which list or heuristic matched. Recorded on the incident, shown to a reviewer. */
  matched: readonly string[];
  /** The provider's own reference, so a determination can be taken back to them. */
  providerRef: string | null;
  /** When this determination was made, for `wallets.sanctions_checked_at`. */
  checkedAtMs: number;
};

export type SanctionsProvider = {
  readonly name: string;
  /**
   * Reject or throw on failure. `SanctionsScreener` turns a failure into `unchecked`,
   * and `decide()` refuses every money movement on `unchecked`, so a screening outage
   * stops money moving rather than letting it move unscreened.
   */
  screen: (address: string, chainId: number, signal: AbortSignal) => Promise<SanctionsFinding>;
};

export type SanctionsOutcome = {
  allowed: boolean;
  status: SanctionsStatus;
  /** `spec/errors.md` §3. 403, ledger `none`. */
  errorCode: 'wallet_sanctioned' | null;
  httpStatus: 403 | null;
  /** True where the schema's `sanctions_status = 'blocked'` consequence applies. */
  freezeWallet: boolean;
  incidentSeverity: Severity | null;
  reason: string;
};

/**
 * The decision matrix.
 *
 * | status | deposit | payout | x402_settle | service |
 * |---|---|---|---|---|
 * | `clear` | allow | allow | allow | allow |
 * | `unchecked` | **refuse** | **refuse** | **refuse** | allow |
 * | `flagged` | allow | **refuse** | allow | allow |
 * | `blocked` | **refuse** | **refuse** | **refuse** | **refuse** |
 *
 * Two rows need justifying.
 *
 * `unchecked` refuses money and allows service. An address that has not been screened
 * must not move value in either direction. Refusing service on `unchecked`, however,
 * would mean a screening outage stops delivery for every existing customer, a large
 * availability cost with no sanctions benefit: the money already moved and was screened
 * when it did.
 *
 * `flagged` holds payouts and allows everything else. A flag is a signal, not a
 * determination. It typically means indirect exposure, some number of hops from a
 * sanctioned entity, which many ordinary addresses have, so refusing service and
 * deposits on it has a real false-positive cost. The evasion risk sits in the payout,
 * the leg on which the operator sends value, and refusing there is the reversible
 * choice: a hold that review clears costs the user a delay, whereas a payment sent to
 * a sanctioned party cannot be recalled.
 *
 * `blocked` refuses in every direction including service, because an OFAC match means
 * not transacting at all.
 */
export function decide(status: SanctionsStatus, action: SanctionsAction): SanctionsOutcome {
  const refuse = (reason: string, freeze: boolean, severity: Severity): SanctionsOutcome => ({
    allowed: false,
    status,
    errorCode: 'wallet_sanctioned',
    httpStatus: 403,
    freezeWallet: freeze,
    incidentSeverity: severity,
    reason,
  });
  const allow = (severity: Severity | null): SanctionsOutcome => ({
    allowed: true,
    status,
    errorCode: null,
    httpStatus: null,
    freezeWallet: false,
    incidentSeverity: severity,
    reason: 'permitted',
  });

  if (status === 'blocked') {
    return refuse('sanctions list match', true, 'critical');
  }
  if (status === 'unchecked') {
    return action === 'service'
      ? allow(null)
      : refuse('address not screened', false, 'high');
  }
  if (status === 'flagged') {
    return action === 'payout'
      ? refuse('flagged for review before value leaves the platform', false, 'medium')
      : allow('medium');
  }
  return allow(null);
}
