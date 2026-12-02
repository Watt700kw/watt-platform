/**
 * The identity refusals every mutating settlement call makes first.
 *
 * `spec/errors.md` §3: a frozen wallet fails every mutating call and can still read its
 * own data; a sanctions hit blocks deposits and payouts both. These run before anything
 * is written, so each refusal leaves the ledger untouched without needing a rollback.
 */

import { decide, type SanctionsAction, type SanctionsOutcome } from '../safety/sanctions/types.ts';
import type { SanctionsScreener } from '../safety/sanctions/screener.ts';
import { settlementError, type SettlementError } from './errors.ts';
import type { Caller } from './context.ts';

/**
 * The identity refusals, for one action.
 *
 * The sanctions decision depends on `action`. The matrix refuses `'unchecked'` for
 * every money movement and refuses `'flagged'` only on the way out: a flag is a signal,
 * not a conviction, and a payout is where the choice stops being reversible. Refusing
 * `'blocked'` alone would let a flagged address take value off the platform and let an
 * unscreened one do anything.
 *
 * The decision is `decide()`'s, so there is one matrix in the product and this file
 * cannot drift from it.
 *
 * Call this after the live screen, not before. `'unchecked'` is every new wallet's
 * default, so a cached check placed first would refuse every first-time user
 * permanently. See `sanctions.ts`.
 */
export function assertWalletMayMove(caller: Caller, action: SanctionsAction): void {
  if (caller.status === 'frozen') {
    throw settlementError('wallet_frozen', 'This wallet is on hold. Email us and we will look.', {
      frozen_at: caller.frozenAt,
      contact: 'abuse@watt.locker',
    });
  }
  if (caller.status === 'closed') {
    throw settlementError('forbidden', 'This wallet is closed.');
  }
  const outcome = decide(caller.sanctionsStatus, action);
  // §3: no details. A screening result is not something to explain to the subject.
  if (!outcome.allowed) throw sanctionsRefusal(outcome);
}

/**
 * The operations a key can never reach, at any scope.
 *
 * `openapi.yaml` gives twelve operations `sessionAuth` alone, and six of them are here:
 * the three top-up operations and the three payout ones. An API key is a spending
 * credential with a daily cap and a kill switch. Moving the balance off the platform is
 * not spending, reading payouts lists every address a wallet has withdrawn to, and a
 * top-up intent carries EIP-712 typed data for a human to sign, so a key that could
 * fetch one could put a signing request in front of a wallet holder.
 *
 * `details` is `{ required_credential: 'session' }` and nothing else. It carries no
 * scope list and no `required_scope`: a scope list beside this 403 would suggest that
 * some scope is missing, when no scope can ever authorise the call.
 */
export function assertSessionCredential(caller: Caller): void {
  if (caller.credential !== 'session') {
    throw settlementError(
      'session_required',
      'This needs a signed-in session. An API key cannot do it at any scope.',
      { required_credential: 'session' },
    );
  }
}

/**
 * Turn a screening outcome into the refusal `spec/errors.md` §3 specifies.
 *
 * This code carries no `details`: a screening result is not explained to its subject,
 * and the status, the matched entries and the reason stay in the incident the screener
 * opens. The outcome's own `httpStatus` is asserted, not trusted, so there is one
 * source for the status.
 */
export function sanctionsRefusal(outcome: SanctionsOutcome): SettlementError {
  if (outcome.errorCode !== 'wallet_sanctioned' || outcome.httpStatus !== 403) {
    throw new Error(`a sanctions refusal must be wallet_sanctioned/403, got ${outcome.errorCode}`);
  }
  return settlementError('wallet_sanctioned', 'We cannot process this.');
}

/**
 * Screen an address before value crosses the platform boundary.
 *
 * Used for `payout`, where the direction is outbound and the decision matrix refuses a
 * `flagged` address as well as a `blocked` one. The x402 path does not use this: it
 * needs the screen to own the settlement call, so it goes through `screenThenSettle`.
 */
export async function assertNotSanctioned(
  screener: SanctionsScreener,
  address: string,
  action: SanctionsAction,
  walletId: string | null,
): Promise<void> {
  const outcome = await screener.check(address, action, walletId);
  if (!outcome.allowed) throw sanctionsRefusal(outcome);
}
