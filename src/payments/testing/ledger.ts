/**
 * A ledger that behaves like the one `spec/ledger.md` describes, for the payments tests.
 *
 * Test support. Never imported by shipping code, never exported from
 * `src/payments/index.ts`. Payments ships no ledger: every money movement in
 * `src/payments` and `src/receipts` goes through `LedgerPort`, and this is an in-memory
 * stand-in behind that port.
 *
 * It is faithful in the following:
 *
 *   - Double entry. Every entry's postings are the §4.2 shapes and sum to zero, asserted
 *     on every write.
 *   - `balance_uc >= 0`, `held_uc <= balance_uc`, `refundable_uc <= balance_uc`. The
 *     three `CHECK` constraints from `spec/data-model.md` §3.1 refuse the write, so a
 *     reorg reversal is refused by the same rule PostgreSQL applies.
 *   - Idempotency. A replay returns the first result and does no second work.
 *   - Receipts, created or appended, one per `(ref, hour, kind)`, hashed with the shared
 *     reference so the sealer is fed the same bytes as in production.
 *
 * It is not faithful about concurrency: it is single-threaded and proves nothing about
 * interleavings. Where a race must be safe, the guarantee comes from a unique index in
 * `stores.ts`.
 */

import type { Clock } from '../../../test/harness/clock.ts';
import type { EventBus } from '../../../test/harness/events.ts';
import { idFactory, type IdFactory } from '../../../test/harness/ids.ts';
import { hourBucket } from '../../../test/harness/money.ts';
import { computeLeafHash } from '../../receipts/line.ts';
import type { ReceiptRow } from '../../receipts/ports.ts';
import type { ReceiptLine } from '../../receipts/reference.ts';
import { payoutPostings } from '../../ledger/postings.ts';
import { settlementError } from '../errors.ts';
import type {
  BalanceView,
  ChargeRequest,
  ChargeResult,
  CreditDepositRequest,
  DebitPayoutRequest,
  GrantRequest,
  HoldRequest,
  HoldResult,
  LedgerPort,
  RefundRequest,
  RefundResult,
  ReverseDepositRequest,
  ReversePayoutRequest,
} from '../ledger-port.ts';
import type { MemoryReceiptStore, MemoryWalletStore } from './stores.ts';

type Account =
  | 'user_balance'
  | 'revenue'
  | 'provider_cost'
  | 'provider_payable'
  | 'deposits_clearing'
  | 'payouts_clearing'
  | 'promotions'
  | 'writeoffs';

export type Posting = { account: Account; accountRef: string | null; amountUc: number };

export type Entry = {
  id: string;
  walletId: string;
  kind: string;
  amountUc: number;
  providerCostUc: number;
  reversesEntryId: string | null;
  receiptId: string;
  occurredAt: string;
  postings: Posting[];
};

type Balance = { balanceUc: number; heldUc: number; refundableUc: number; version: number };

type Hold = { id: string; walletId: string; amountUc: number; released: boolean };

export class FakeLedger implements LedgerPort {
  readonly entries: Entry[] = [];
  readonly holds = new Map<string, Hold>();
  private readonly balances = new Map<string, Balance>();
  private readonly replays = new Map<string, unknown>();
  private readonly refundedAgainst = new Map<string, number>();
  private readonly clock: Clock;
  private readonly ids: IdFactory;
  private readonly wallets: MemoryWalletStore;
  private readonly receipts: MemoryReceiptStore;
  private readonly bus: EventBus | null;

  constructor(options: {
    clock: Clock;
    wallets: MemoryWalletStore;
    receipts: MemoryReceiptStore;
    bus?: EventBus;
    ids?: IdFactory;
  }) {
    this.clock = options.clock;
    this.wallets = options.wallets;
    this.receipts = options.receipts;
    this.bus = options.bus ?? null;
    this.ids = options.ids ?? idFactory({ seed: 7 });
  }

  /* --------------------------------------------------------------- balances */

  private balance(walletId: string): Balance {
    let row = this.balances.get(walletId);
    if (row === undefined) {
      row = { balanceUc: 0, heldUc: 0, refundableUc: 0, version: 0 };
      this.balances.set(walletId, row);
    }
    return row;
  }

  /**
   * Test setup: a wallet that already has money, without inventing a deposit for it.
   *
   * The opening figure is remembered so that I5, `balance_uc = -Σ(user_balance
   * postings)`, can be checked against it. A seeded balance with no postings behind it
   * would otherwise look like a violation.
   */
  seedBalance(walletId: string, balanceUc: number, refundableUc = balanceUc): void {
    this.openings.set(walletId, balanceUc);
    const row = this.balance(walletId);
    row.balanceUc = balanceUc;
    row.refundableUc = Math.min(refundableUc, balanceUc);
    row.version += 1;
  }

  async balanceOf(walletId: string): Promise<BalanceView> {
    const row = this.balance(walletId);
    return { walletId, ...row };
  }

  available(walletId: string): number {
    const row = this.balance(walletId);
    return row.balanceUc - row.heldUc;
  }

  /* ------------------------------------------------------------ constraints */

  /**
   * The three `CHECK` constraints on `balances`, applied before the write lands.
   *
   * A reorg reversal is refused when it would take the balance below what is held, not
   * only below zero. Funds held against a running machine are committed, and a row with
   * `held_uc > balance_uc` violates `balances_held_range` just as a negative balance
   * violates `balances_nonneg`. Checking only for a negative balance would let through
   * a reversal that PostgreSQL then refuses, which is a crash instead of an incident.
   */
  private applyBalance(walletId: string, next: Balance): void {
    if (next.balanceUc < 0) {
      throw insufficient(walletId, this.balance(walletId), next.balanceUc);
    }
    if (next.heldUc < 0 || next.heldUc > next.balanceUc) {
      throw insufficient(walletId, this.balance(walletId), next.balanceUc);
    }
    if (next.refundableUc < 0 || next.refundableUc > next.balanceUc) {
      // `balances_refundable_range`. Capped at the balance, not refused, per
      // `spec/ledger.md` §9.1 step 6. The cap stops a refund of a granted-credit charge
      // restoring refundable balance that was never deposited.
      next.refundableUc = Math.max(0, Math.min(next.refundableUc, next.balanceUc));
    }
    const row = this.balance(walletId);
    row.balanceUc = next.balanceUc;
    row.heldUc = next.heldUc;
    row.refundableUc = next.refundableUc;
    row.version += 1;
  }

  /* ----------------------------------------------------------- idempotency */

  private replayed<T>(key: string): T | null {
    const stored = this.replays.get(key);
    return stored === undefined ? null : (structuredClone(stored) as T);
  }

  private remember<T>(key: string, value: T): T {
    this.replays.set(key, structuredClone(value));
    return value;
  }

  /* ---------------------------------------------------------------- charge */

  async charge(request: ChargeRequest): Promise<ChargeResult> {
    const prior = this.replayed<ChargeResult>(request.idempotencyKey);
    if (prior !== null) return { ...prior, replay: true };

    assertAmount(request.amountUc, 'amount_uc');
    assertAmount(request.providerCostUc, 'provider_cost_uc');
    if (request.source === 'booking') {
      throw settlementError('not_implemented', 'Booked capacity is not open yet.');
    }
    if (request.providerCostUc > 0 && request.providerId === null) {
      throw new Error('providerCostUc > 0 needs a providerId');
    }

    const balance = { ...this.balance(request.walletId) };

    // §4.4: a charge of zero writes no entry and no postings. It still writes a receipt,
    // so the user can see a free thing happened.
    if (request.amountUc === 0) {
      const receipt = this.upsertReceipt({
        walletId: request.walletId,
        kind: request.productLine === 'machine' ? 'machine' : 'output',
        ref: request.ref,
        direction: 'debit_user',
        amountUc: 0,
        providerCostUc: request.providerCostUc,
        what: request.receiptWhat,
        window: request.receiptWindow,
        basis: request.costBasis,
        occurredAt: request.occurredAt,
        finalize: true,
      });
      return this.remember(request.idempotencyKey, {
        entryId: null,
        receiptId: receipt.id,
        chargedUc: 0,
        balanceAfterUc: balance.balanceUc,
        availableAfterUc: balance.balanceUc - balance.heldUc,
        replay: false,
      });
    }

    if (request.source === 'balance' && request.amountUc > balance.balanceUc - balance.heldUc) {
      // §7.1 step 8. Rolled back before any posting: the ledger column is `none`.
      throw insufficient(request.walletId, balance, balance.balanceUc - request.amountUc, request.amountUc);
    }

    const postings: Posting[] = [
      { account: 'user_balance', accountRef: request.walletId, amountUc: request.amountUc },
      { account: 'revenue', accountRef: request.productLine, amountUc: -request.amountUc },
    ];
    if (request.providerCostUc > 0) {
      postings.push({ account: 'provider_cost', accountRef: request.providerId, amountUc: request.providerCostUc });
      postings.push({ account: 'provider_payable', accountRef: request.providerId, amountUc: -request.providerCostUc });
    }

    const receipt = this.upsertReceipt({
      walletId: request.walletId,
      kind: request.productLine === 'machine' ? 'machine' : 'output',
      ref: request.ref,
      direction: 'debit_user',
      amountUc: request.amountUc,
      providerCostUc: request.providerCostUc,
      what: request.receiptWhat,
      window: request.receiptWindow,
      basis: request.costBasis,
      occurredAt: request.occurredAt,
      finalize: request.productLine === 'output',
    });

    const entry = this.writeEntry({
      walletId: request.walletId,
      kind: request.kind,
      amountUc: request.amountUc,
      providerCostUc: request.providerCostUc,
      reversesEntryId: null,
      receiptId: receipt.id,
      occurredAt: request.occurredAt,
      postings,
    });

    this.applyBalance(request.walletId, {
      ...balance,
      balanceUc: balance.balanceUc - request.amountUc,
      // §7.1 step 9: granted credit is spent last, so the refundable portion survives
      // as long as possible, in the user's favour.
      refundableUc: balance.refundableUc - Math.min(request.amountUc, balance.refundableUc),
    });

    await this.emitCharged(request, entry, receipt);
    const after = this.balance(request.walletId);
    return this.remember(request.idempotencyKey, {
      entryId: entry.id,
      receiptId: receipt.id,
      chargedUc: request.amountUc,
      balanceAfterUc: after.balanceUc,
      availableAfterUc: after.balanceUc - after.heldUc,
      replay: false,
    });
  }

  /* ---------------------------------------------------------------- refund */

  async refund(request: RefundRequest): Promise<RefundResult> {
    const prior = this.replayed<RefundResult>(request.idempotencyKey);
    if (prior !== null) return { ...prior, replay: true };

    if (!Number.isInteger(request.amountUc) || request.amountUc <= 0) {
      // §9.1 step 1: a zero refund is a caller bug, not a no-op.
      throw settlementError('validation_failed', 'A refund is for more than nothing.', {
        fields: [{ path: 'amount_uc', code: 'below_minimum', message: 'Must be positive.' }],
      });
    }

    if (request.chargeEntryId !== null) {
      const charge = this.entries.find((e) => e.id === request.chargeEntryId);
      if (charge === undefined || charge.walletId !== request.walletId) {
        throw settlementError('validation_failed', 'That charge is not one of yours.', {
          fields: [{ path: 'charge_entry_id', code: 'malformed', message: 'Unknown entry.' }],
        });
      }
      const already = this.refundedAgainst.get(charge.id) ?? 0;
      // §9.1 step 4: "There is no path to refunding more than was charged."
      if (already + request.amountUc > charge.amountUc) {
        throw settlementError('validation_failed', 'That is more than was charged.', {
          already_refunded_uc: already,
          charge_uc: charge.amountUc,
        });
      }
      this.refundedAgainst.set(charge.id, already + request.amountUc);
    }

    const balance = { ...this.balance(request.walletId) };
    const postings: Posting[] = [
      { account: 'user_balance', accountRef: request.walletId, amountUc: -request.amountUc },
      { account: 'revenue', accountRef: request.productLine, amountUc: request.amountUc },
    ];
    if (request.providerCostReversalUc > 0) {
      postings.push({ account: 'provider_cost', accountRef: null, amountUc: -request.providerCostReversalUc });
      postings.push({ account: 'provider_payable', accountRef: null, amountUc: request.providerCostReversalUc });
    }

    const receipt = this.upsertReceipt({
      walletId: request.walletId,
      kind: 'refund',
      ref: request.ref,
      direction: 'credit_user',
      amountUc: request.amountUc,
      providerCostUc: 0,
      what: request.receiptWhat,
      window: request.receiptWindow,
      basis: { unit: 'none' },
      occurredAt: request.occurredAt,
      finalize: true,
    });

    const entry = this.writeEntry({
      walletId: request.walletId,
      kind: request.kind,
      amountUc: request.amountUc,
      providerCostUc: 0,
      reversesEntryId: request.chargeEntryId,
      receiptId: receipt.id,
      occurredAt: request.occurredAt,
      postings,
    });

    this.applyBalance(request.walletId, {
      ...balance,
      balanceUc: balance.balanceUc + request.amountUc,
      refundableUc: balance.refundableUc + request.amountUc,
    });

    const after = this.balance(request.walletId);
    await this.bus?.publish({
      name: 'ledger.refunded',
      walletId: request.walletId,
      ref: { type: 'output', id: request.ref.id },
      payload: {
        entry_id: entry.id,
        reverses_entry_id: request.chargeEntryId,
        kind: request.kind,
        amount_uc: request.amountUc,
        provider_cost_reversal_uc: request.providerCostReversalUc,
        product_line: request.productLine,
        receipt_id: receipt.id,
        balance_after_uc: after.balanceUc,
      },
      occurredAt: request.occurredAt,
    });

    return this.remember(request.idempotencyKey, {
      entryId: entry.id,
      receiptId: receipt.id,
      refundedUc: request.amountUc,
      balanceAfterUc: after.balanceUc,
      replay: false,
    });
  }

  /* ----------------------------------------------- credits onto the balance */

  /** §4.2's Deposit shape. `refundable_uc` goes up in full: a payout may take it back. */
  async creditDeposit(request: CreditDepositRequest): Promise<RefundResult> {
    return this.creditBalance({
      idempotencyKey: request.idempotencyKey,
      walletId: request.walletId,
      kind: 'deposit',
      amountUc: request.creditedUc,
      refundableDeltaUc: request.creditedUc,
      clearing: 'deposits_clearing',
      clearingRef: request.asset,
      receiptKind: 'deposit',
      ref: { type: 'deposit', id: request.depositId },
      reversesEntryId: null,
      receiptWhat: request.receiptWhat,
      receiptWindow: request.receiptWindow,
      occurredAt: request.occurredAt,
    });
  }

  /**
   * §4.2's Grant shape.
   *
   * `refundable_uc` is not raised. That is what makes `payout_exceeds_refundable` hold
   * later: granted credit never leaves.
   */
  async grant(request: GrantRequest): Promise<RefundResult> {
    return this.creditBalance({
      idempotencyKey: request.idempotencyKey,
      walletId: request.walletId,
      kind: 'grant',
      amountUc: request.amountUc,
      refundableDeltaUc: 0,
      clearing: 'promotions',
      clearingRef: request.campaign,
      receiptKind: 'grant',
      ref: { type: 'adjustment', id: request.grantId },
      reversesEntryId: null,
      receiptWhat: request.receiptWhat,
      receiptWindow: { from: request.occurredAt, to: request.occurredAt },
      occurredAt: request.occurredAt,
    });
  }

  /**
   * The mirror of §4.2's Payout shape, for a transfer that failed.
   *
   * `payouts_clearing` is debited back to zero and revenue is untouched, which is why
   * this is not `refund(kind: 'payment_reversal')`. See `ledger-port.ts`.
   */
  async reversePayout(request: ReversePayoutRequest): Promise<RefundResult> {
    // Mirrored from the entry being reversed, not rebuilt from the request, as the real
    // ledger does. Rebuilding from `amountUc` alone would be wrong in two accounts:
    // `revenue / payout_fee` would keep the fee for a transfer that never happened, and
    // `payouts_clearing` would be credited the gross when only the net left it. The
    // user's balance would be correct either way, so only the postings show the error.
    // Any leg later added to `payoutPostings` is mirrored automatically.
    const original = this.entries.find((entry) => entry.id === request.reversesEntryId);
    const mirrored =
      original === undefined
        ? undefined
        : original.postings.map((posting) => ({ ...posting, amountUc: -posting.amountUc }));
    return this.creditBalance({
      ...(mirrored === undefined ? {} : { postings: mirrored }),
      idempotencyKey: request.idempotencyKey,
      walletId: request.walletId,
      kind: 'payout_reversal',
      amountUc: request.amountUc,
      refundableDeltaUc: request.amountUc,
      clearing: 'payouts_clearing',
      clearingRef: request.asset,
      receiptKind: 'refund',
      ref: { type: 'payout', id: request.payoutId },
      reversesEntryId: request.reversesEntryId,
      receiptWhat: request.receiptWhat,
      receiptWindow: request.receiptWindow,
      occurredAt: request.occurredAt,
    });
  }

  private async creditBalance(request: {
    /** Supplied where the real shape is a mirror of an entry. See `reversePayout`. */
    postings?: Posting[];
    idempotencyKey: string;
    walletId: string;
    kind: string;
    amountUc: number;
    refundableDeltaUc: number;
    clearing: Account;
    clearingRef: string | null;
    receiptKind: ReceiptRow['kind'];
    ref: { type: string; id: string };
    reversesEntryId: string | null;
    receiptWhat: string;
    receiptWindow: { from: string; to: string };
    occurredAt: string;
  }): Promise<RefundResult> {
    const prior = this.replayed<RefundResult>(request.idempotencyKey);
    if (prior !== null) return { ...prior, replay: true };

    if (!Number.isInteger(request.amountUc) || request.amountUc <= 0) {
      throw settlementError('validation_failed', 'A credit is for more than nothing.', {
        fields: [{ path: 'amount_uc', code: 'below_minimum', message: 'Must be positive.' }],
      });
    }

    const balance = { ...this.balance(request.walletId) };
    const postings: Posting[] = request.postings ?? [
      { account: request.clearing, accountRef: request.clearingRef, amountUc: request.amountUc },
      { account: 'user_balance', accountRef: request.walletId, amountUc: -request.amountUc },
    ];

    const receipt = this.upsertReceipt({
      walletId: request.walletId,
      kind: request.receiptKind,
      ref: request.ref,
      direction: 'credit_user',
      amountUc: request.amountUc,
      providerCostUc: 0,
      what: request.receiptWhat,
      window: request.receiptWindow,
      basis: { unit: 'none' },
      occurredAt: request.occurredAt,
      finalize: true,
    });

    const entry = this.writeEntry({
      walletId: request.walletId,
      kind: request.kind,
      amountUc: request.amountUc,
      providerCostUc: 0,
      reversesEntryId: request.reversesEntryId,
      receiptId: receipt.id,
      occurredAt: request.occurredAt,
      postings,
    });

    this.applyBalance(request.walletId, {
      ...balance,
      balanceUc: balance.balanceUc + request.amountUc,
      refundableUc: balance.refundableUc + request.refundableDeltaUc,
    });

    const after = this.balance(request.walletId);
    return this.remember(request.idempotencyKey, {
      entryId: entry.id,
      receiptId: receipt.id,
      refundedUc: request.amountUc,
      balanceAfterUc: after.balanceUc,
      replay: false,
    });
  }

  /* --------------------------------------------- debits off the balance */

  /**
   * §4.2's Payout shape. Money leaving the platform.
   *
   * `payout_exceeds_refundable` is checked here as well as at the API edge, because
   * `refundable_uc` is the ledger's and two concurrent payouts must not both pass a
   * check made outside the transaction that holds the balance lock.
   */
  async debitPayout(request: DebitPayoutRequest): Promise<ChargeResult> {
    const refundableUc = this.balance(request.walletId).refundableUc;
    if (request.amountUc > refundableUc) {
      throw settlementError(
        'payout_exceeds_refundable',
        'Only what you put in can come back out.',
        { refundable_uc: refundableUc, requested_uc: request.amountUc },
      );
    }
    // The postings come from the ledger's own `payoutPostings`: `user_balance +gross`,
    // `payouts_clearing -net`, `revenue / payout_fee -fee`. Restating them here would
    // let this stand-in drift from the ledger the production code writes to.
    const networkFeeUc = request.networkFeeUc ?? 0;
    return this.debitBalance({
      idempotencyKey: request.idempotencyKey,
      walletId: request.walletId,
      kind: 'payout',
      amountUc: request.amountUc,
      clearing: 'payouts_clearing',
      clearingRef: request.asset,
      receiptKind: 'payout',
      ref: { type: 'payout', id: request.payoutId },
      reversesEntryId: null,
      receiptWhat: request.receiptWhat,
      receiptWindow: request.receiptWindow,
      occurredAt: request.occurredAt,
      postings: payoutPostings({
        walletId: request.walletId,
        asset: request.asset,
        amountUc: request.amountUc,
        networkFeeUc,
      }) as Posting[],
    });
  }

  /**
   * The mirror of §4.2's Deposit shape, for a deposit reorged out of the chain.
   *
   * Refuses rather than overdrawing, per `spec/events.md` §3.4: "the ledger never goes
   * negative to resolve a reorg".
   */
  async reverseDeposit(request: ReverseDepositRequest): Promise<ChargeResult> {
    return this.debitBalance({
      idempotencyKey: request.idempotencyKey,
      walletId: request.walletId,
      kind: 'deposit_reversal',
      amountUc: request.amountUc,
      clearing: 'deposits_clearing',
      clearingRef: request.asset,
      receiptKind: 'adjustment',
      ref: { type: 'deposit', id: request.depositId },
      reversesEntryId: request.reversesEntryId,
      receiptWhat: request.receiptWhat,
      receiptWindow: request.receiptWindow,
      occurredAt: request.occurredAt,
    });
  }

  private async debitBalance(request: {
    idempotencyKey: string;
    walletId: string;
    kind: string;
    amountUc: number;
    clearing: Account;
    clearingRef: string | null;
    receiptKind: ReceiptRow['kind'];
    ref: { type: string; id: string };
    reversesEntryId: string | null;
    receiptWhat: string;
    receiptWindow: { from: string; to: string };
    occurredAt: string;
    /** Supplied where the real shape is not the plain two legs. See `debitPayout`. */
    postings?: Posting[];
  }): Promise<ChargeResult> {
    const prior = this.replayed<ChargeResult>(request.idempotencyKey);
    if (prior !== null) return { ...prior, replay: true };

    if (!Number.isInteger(request.amountUc) || request.amountUc <= 0) {
      throw settlementError('validation_failed', 'A debit is for more than nothing.', {
        fields: [{ path: 'amount_uc', code: 'below_minimum', message: 'Must be positive.' }],
      });
    }

    const balance = { ...this.balance(request.walletId) };
    const postings: Posting[] = request.postings ?? [
      { account: 'user_balance', accountRef: request.walletId, amountUc: request.amountUc },
      { account: request.clearing, accountRef: request.clearingRef, amountUc: -request.amountUc },
    ];

    const nextBalanceUc = balance.balanceUc - request.amountUc;
    if (nextBalanceUc < balance.heldUc) {
      // The refusal the reorg test is about. Nothing is written.
      throw insufficient(request.walletId, balance, nextBalanceUc, request.amountUc);
    }

    const receipt = this.upsertReceipt({
      walletId: request.walletId,
      kind: request.receiptKind,
      ref: request.ref,
      direction: 'debit_user',
      amountUc: request.amountUc,
      providerCostUc: 0,
      what: request.receiptWhat,
      window: request.receiptWindow,
      basis: { unit: 'none' },
      occurredAt: request.occurredAt,
      finalize: true,
    });

    const entry = this.writeEntry({
      walletId: request.walletId,
      kind: request.kind,
      amountUc: request.amountUc,
      providerCostUc: 0,
      reversesEntryId: request.reversesEntryId,
      receiptId: receipt.id,
      occurredAt: request.occurredAt,
      postings,
    });

    this.applyBalance(request.walletId, {
      ...balance,
      balanceUc: nextBalanceUc,
      // Both kinds reduce what can be taken out: a payout has taken it out, and a
      // deposit reversal means it was never deposited. `min` because a balance can hold
      // granted credit that was never refundable.
      refundableUc: balance.refundableUc - Math.min(request.amountUc, balance.refundableUc),
    });

    const after = this.balance(request.walletId);
    return this.remember(request.idempotencyKey, {
      entryId: entry.id,
      receiptId: receipt.id,
      chargedUc: request.amountUc,
      balanceAfterUc: after.balanceUc,
      availableAfterUc: after.balanceUc - after.heldUc,
      replay: false,
    });
  }

  /* ----------------------------------------------------------------- holds */

  async hold(request: HoldRequest): Promise<HoldResult> {
    const balance = { ...this.balance(request.walletId) };
    if (request.amountUc > balance.balanceUc - balance.heldUc) {
      throw insufficient(request.walletId, balance, balance.balanceUc, request.amountUc);
    }
    const id = this.ids.next('hold');
    this.holds.set(id, {
      id,
      walletId: request.walletId,
      amountUc: request.amountUc,
      released: false,
    });
    this.applyBalance(request.walletId, { ...balance, heldUc: balance.heldUc + request.amountUc });
    const after = this.balance(request.walletId);
    return {
      holdId: id,
      amountUc: request.amountUc,
      heldAfterUc: after.heldUc,
      availableAfterUc: after.balanceUc - after.heldUc,
      replay: false,
    };
  }

  async releaseHold(holdId: string): Promise<void> {
    const hold = this.holds.get(holdId);
    if (hold === undefined || hold.released) return;
    hold.released = true;
    const balance = { ...this.balance(hold.walletId) };
    this.applyBalance(hold.walletId, {
      ...balance,
      heldUc: Math.max(0, balance.heldUc - hold.amountUc),
    });
  }

  /* -------------------------------------------------------------- internals */

  private writeEntry(entry: Omit<Entry, 'id'>): Entry {
    const sum = entry.postings.reduce((total, p) => total + p.amountUc, 0);
    // I4, asserted on the write, so a failure names the entry.
    if (sum !== 0) {
      throw new Error(`double entry broken: postings sum to ${sum}, not zero`);
    }
    const created: Entry = { id: this.ids.next('ledgerEntry'), ...entry };
    this.entries.push(created);
    return created;
  }

  private upsertReceipt(args: {
    walletId: string;
    kind: ReceiptRow['kind'];
    ref: { type: string; id: string };
    direction: ReceiptRow['direction'];
    amountUc: number;
    providerCostUc: number;
    what: string;
    window: { from: string; to: string };
    basis: Record<string, unknown>;
    occurredAt: string;
    finalize: boolean;
  }): ReceiptRow {
    const hour = hourBucket(args.occurredAt);
    const existing = this.receipts.findSubject(args.ref.type, args.ref.id, hour, args.kind);
    const wallet = this.wallets.rows.get(args.walletId);
    if (wallet === undefined) throw new Error(`no wallet ${args.walletId}`);

    const id = existing?.id ?? this.ids.next('receipt');
    const amountUc = (existing?.amountUc ?? 0) + args.amountUc;
    const line: ReceiptLine = {
      v: 1,
      receipt_id: id,
      wallet: wallet.address,
      kind: args.kind,
      what: args.what,
      hour,
      from: existing?.line.from ?? args.window.from,
      to: args.window.to,
      metered_seconds:
        args.basis['unit'] === 'second'
          ? (args.basis['seconds_to'] as number) - (args.basis['seconds_from'] as number)
          : null,
      amount_uc: amountUc,
      basis: args.basis,
    };
    const state: ReceiptRow['state'] = args.finalize ? 'final' : 'open';
    const row: ReceiptRow = {
      id,
      walletId: args.walletId,
      kind: args.kind,
      refType: args.ref.type,
      refId: args.ref.id,
      hour,
      amountUc,
      providerCostUc: (existing?.providerCostUc ?? 0) + args.providerCostUc,
      entryCount: (existing?.entryCount ?? 0) + (args.amountUc === 0 ? 0 : 1),
      direction: args.direction,
      state,
      line,
      leafHash: state === 'open' ? null : computeLeafHash(line),
      sealHour: existing?.sealHour ?? null,
      leafIndex: existing?.leafIndex ?? null,
      openedAt: existing?.openedAt ?? args.occurredAt,
      finalizedAt: state === 'open' ? null : args.occurredAt,
      sealedAt: null,
    };
    const stored = this.receipts.put(row);
    if (state === 'final' && this.bus !== null) {
      void this.bus.publish({
        name: 'receipt.finalized',
        walletId: args.walletId,
        ref: { type: 'receipt', id: stored.id },
        payload: {
          receipt_id: stored.id,
          hour: stored.hour,
          kind: stored.kind,
          amount_uc: stored.amountUc,
          leaf_hash: stored.leafHash,
          ref: { type: args.ref.type, id: args.ref.id },
        },
        occurredAt: args.occurredAt,
      });
    }
    return stored;
  }

  private async emitCharged(request: ChargeRequest, entry: Entry, receipt: ReceiptRow): Promise<void> {
    if (this.bus === null) return;
    const after = this.balance(request.walletId);
    await this.bus.publish({
      name: 'ledger.charged',
      walletId: request.walletId,
      ref: { type: request.ref.type === 'instance' ? 'instance' : 'output', id: request.ref.id },
      payload: {
        entry_id: entry.id,
        kind: request.kind,
        amount_uc: request.amountUc,
        provider_cost_uc: request.providerCostUc,
        provider_id: request.providerId,
        product_line: request.productLine,
        source: request.source,
        receipt_id: receipt.id,
        api_key_id: request.apiKeyId,
        balance_after_uc: after.balanceUc,
        cost_basis: request.costBasis,
      },
      occurredAt: request.occurredAt,
    });
  }

  /* ------------------------------------------------------------- invariants */

  /**
   * The invariants from `spec/ledger.md` §11 that are checkable without concurrency.
   *
   * Called at the end of the money tests. I6, "no value is created and none is
   * destroyed", follows from I4 and I5 together: if every entry's postings sum to zero
   * and every balance equals the negative sum of its `user_balance` postings, then the
   * sum of all balances equals the negative sum of every non-`user_balance` posting. It
   * is checked that way, not by re-adding deposits and charges by hand, which would be
   * a second implementation of the code under test.
   */
  assertInvariants(): void {
    for (const entry of this.entries) {
      const sum = entry.postings.reduce((t, p) => t + p.amountUc, 0);
      if (sum !== 0) throw new Error(`I4: entry ${entry.id} postings sum to ${sum}`);
      for (const posting of entry.postings) {
        if (!Number.isInteger(posting.amountUc)) {
          throw new Error(`I14: posting on ${entry.id} is not an integer`);
        }
      }
    }

    for (const [walletId, balance] of this.balances) {
      if (balance.balanceUc < 0) throw new Error(`I1: ${walletId} balance is negative`);
      if (balance.heldUc < 0 || balance.heldUc > balance.balanceUc) {
        throw new Error(`I2: ${walletId} held_uc out of range`);
      }
      if (balance.refundableUc < 0 || balance.refundableUc > balance.balanceUc) {
        throw new Error(`I3: ${walletId} refundable_uc out of range`);
      }
    }

    // I5. Wallets seeded directly for a test have no postings behind them, so the sum is
    // taken against the seeded opening figure, not against zero.
    const posted = new Map<string, number>();
    for (const entry of this.entries) {
      for (const posting of entry.postings) {
        if (posting.account !== 'user_balance' || posting.accountRef === null) continue;
        posted.set(posting.accountRef, (posted.get(posting.accountRef) ?? 0) + posting.amountUc);
      }
    }
    for (const [walletId, sum] of posted) {
      const opening = this.openings.get(walletId) ?? 0;
      const expected = opening - sum;
      const actual = this.balance(walletId).balanceUc;
      if (actual !== expected) {
        throw new Error(`I5: ${walletId} balance ${actual} but postings say ${expected}`);
      }
    }

    // I11.
    for (const row of this.receipts.rows.values()) {
      const sum = this.entries
        .filter((e) => e.receiptId === row.id)
        .reduce((t, e) => t + e.amountUc, 0);
      if (sum !== row.amountUc) {
        throw new Error(`I11: receipt ${row.id} says ${row.amountUc} but its entries sum to ${sum}`);
      }
    }

    // I10.
    for (const [chargeId, refunded] of this.refundedAgainst) {
      const charge = this.entries.find((e) => e.id === chargeId);
      if (charge !== undefined && refunded > charge.amountUc) {
        throw new Error(`I10: ${chargeId} refunded ${refunded} of ${charge.amountUc}`);
      }
    }
  }

  private readonly openings = new Map<string, number>();

  /** Everything posted to one account, for a test that wants the clearing side. */
  accountTotal(account: Account, accountRef?: string): number {
    let total = 0;
    for (const entry of this.entries) {
      for (const posting of entry.postings) {
        if (posting.account !== account) continue;
        if (accountRef !== undefined && posting.accountRef !== accountRef) continue;
        total += posting.amountUc;
      }
    }
    return total;
  }
}

function assertAmount(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw settlementError('validation_failed', 'That amount is not a whole number of credits.', {
      fields: [{ path: field, code: 'not_an_integer', message: 'Must be a non-negative integer.' }],
    });
  }
  return value;
}

function insufficient(
  _walletId: string,
  balance: { balanceUc: number; heldUc: number },
  _wouldBe: number,
  requiredUc?: number,
) {
  return settlementError(
    'insufficient_balance',
    'There is not enough in this balance for that.',
    {
      balance_uc: balance.balanceUc,
      held_uc: balance.heldUc,
      available_uc: balance.balanceUc - balance.heldUc,
      required_uc: requiredUc ?? null,
    },
  );
}
