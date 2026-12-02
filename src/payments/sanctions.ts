/**
 * Screening, on the three paths where an address is looked at.
 *
 * `wallets.sanctions_status` is read by `guards.ts` here, by the ledger and by the
 * sign-in path. It is written from the three moments an address is actually looked at:
 * a deposit, a payout, and an x402 settlement. All three are in this directory, and the
 * write goes through a port because the `wallets` row belongs to the API layer.
 *
 * ## Record on every outcome, refusals included
 *
 * The finding is written before a refusal is thrown. A refusal is the result most worth
 * persisting: it makes the next call cheap, it is what the ledger's cached checks read,
 * and it is what an operator looking at a wallet sees.
 *
 * ## Screen first, then read the cached column
 *
 * `'unchecked'` is every new wallet's default and the decision matrix refuses it for
 * money movement, so a cached check placed before the screen would refuse every
 * first-time user permanently. The screen writes `clear`, `flagged` or `blocked`, and
 * the cached check then sees the result.
 *
 * ## The two checks are not redundant
 *
 * Every money-moving handler calls `screenMoneyMovement` or `screenThenMove` and then
 * `assertWalletMayMove(caller, action)`. Neither subsumes the other:
 *
 *   - `assertWalletMayMove` reads `caller`, the wallet row as it was when the request
 *     started. It is a stale snapshot and cannot be the control, but it is free: a
 *     wallet already known blocked is turned away without a provider call.
 *   - It also checks `frozen_at`, which the screener knows nothing about. A frozen
 *     wallet is an operator decision, not a sanctions finding. Without this call a
 *     frozen wallet could move money.
 *
 * The live screen is the one that decides.
 *
 * Where the screener fails or times out, the screening pipeline returns `'unchecked'`
 * with a `screening_failed:` marker, and the matrix refuses it for every action but
 * `service`. A screening outage therefore stops money moving (fail-closed).
 *
 * ## The screen must own an irreversible step
 *
 * `screenMoneyMovement` is check-then-act: it refuses, and the irreversible step happens
 * later because the caller placed it after. That is enough on the payout path, where the
 * debit and the send are in the same function. It is not enough on the top-up path,
 * where the refusal would be in the handler and the relay further down in
 * `relayUsdgAuthorization`; a later caller of that function could reach the relay
 * without screening.
 *
 * So the top-up relay sits inside `screenThenMove`, which is `screenThenSettle` with the
 * action as a parameter. `move` is not invoked at all on a refusal: nothing is relayed,
 * no gas is spent, and there is no credit to unwind.
 *
 * ## One screen per request
 *
 * A second `check()` for the same address in the same request would be answered by the
 * provider cache and would still be wrong: `decide('flagged', 'deposit')` allows the
 * deposit and opens a medium incident, so screening twice files the same flagged
 * depositor twice. Each money-moving request screens once, at the point that owns the
 * irreversible step.
 */

import type { SanctionsFinding } from '../safety/sanctions/types.ts';
import type { SanctionsAction } from '../safety/sanctions/types.ts';
import type { SanctionsScreener, WalletSanctionsStore } from '../safety/sanctions/screener.ts';
import { sanctionsRefusal } from './guards.ts';
import type { WalletStore } from './ports.ts';

/**
 * Persist a finding. Never throws for a refusal; the caller decides what to do with it.
 *
 * `checkedAtMs` comes from the screener, not from a clock here, so a cached finding
 * records when it was taken, not when it was last read. A six-hour-old cache hit
 * written with the current time would read as fresh screening that never happened.
 */
export async function recordScreening(
  wallets: WalletStore,
  walletId: string,
  finding: SanctionsFinding,
): Promise<void> {
  await wallets.recordScreening(walletId, {
    status: finding.status,
    checkedAt: new Date(finding.checkedAtMs).toISOString(),
  });
}

/**
 * `WalletStore` seen through the screener's narrower port, so the screener writes its
 * own findings.
 *
 * Persisting from inside `check()` covers every call site, including the screening
 * pipeline and any added later. Passing this adapter makes the screener's write land in
 * the same row the ledger reads.
 *
 * `'unchecked'` never reaches here. The screener drops it before calling, because it
 * records a failure to screen, not a finding about the address, and writing it would
 * replace a good `'clear'` with the record of a vendor outage. A wallet that has never
 * been screened is already `'unchecked'` by schema default.
 */
export function walletSanctionsStore(wallets: WalletStore): WalletSanctionsStore {
  return {
    record: async ({ walletId, status, checkedAtMs }) => {
      await wallets.recordScreening(walletId, {
        status,
        checkedAt: new Date(checkedAtMs).toISOString(),
      });
    },
  };
}

/**
 * Screen an address, and run the irreversible step inside the screen.
 *
 * `move` is never invoked on a refusal, so there is nothing to undo. Use this wherever
 * the guarded step cannot be taken back: relaying a signed authorisation, sending a
 * transaction. Where the guarded step is reversible, or the screen and the step are in
 * the same function, use `screenMoneyMovement`.
 */
export async function screenThenMove<T>(args: {
  screener: SanctionsScreener;
  address: string;
  walletId: string | null;
  action: SanctionsAction;
  move: (finding: SanctionsFinding) => Promise<T>;
}): Promise<T> {
  const outcome = await args.screener.check(args.address, args.action, args.walletId);
  if (!outcome.allowed) throw sanctionsRefusal(outcome);
  return args.move(outcome.finding);
}

/**
 * Screen an address for a money movement and refuse if the matrix says so.
 *
 * The finding is persisted by the screener itself, through `walletSanctionsStore`, on
 * every outcome including this refusal.
 *
 * Used where the guarded step is in the same function as the check. Where it is not,
 * and cannot be taken back, use `screenThenMove` so the screen owns it.
 */
export async function screenMoneyMovement(
  screener: SanctionsScreener,
  args: { address: string; walletId: string; action: SanctionsAction },
): Promise<SanctionsFinding> {
  const outcome = await screener.check(args.address, args.action, args.walletId);
  if (!outcome.allowed) throw sanctionsRefusal(outcome);
  return outcome.finding;
}
