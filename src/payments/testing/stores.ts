/**
 * In-memory stores for the payments tests. Test support, never imported by shipping
 * code.
 *
 * Every unique index from `spec/data-model.md` is enforced here, by name. §8.2 puts the
 * replay protection "in the database rather than in a code path", so a test of "credits
 * exactly once" against a store that accepts anything would test nothing.
 * `deposits_log`, `deposits_authorization`, `x402_nonce`, `payouts_one_in_flight` and
 * `topup_intents_nonce` all refuse here, with the same constraint names the schema uses,
 * so the code under test takes the same branch it takes in production.
 *
 * The `CHECK` constraints that carry product promises are enforced too
 * (`dep_credited_positive`, `pay_amount_positive`, `seals_leaf_count_positive`), so a
 * test cannot write a row PostgreSQL would refuse.
 */

import { idFactory, type IdFactory } from '../../../test/harness/ids.ts';
import type { Asset } from '../../chain/constants.ts';
import type { ReceiptRow, ReceiptStore, SealRow, SealStore } from '../../receipts/ports.ts';
import { byLeafOrder, computeLeafHash } from '../../receipts/line.ts';
import {
  CheckViolation,
  UniqueViolation,
  type DepositRow,
  type DepositStore,
  type IdPort,
  type IdempotencyOutcome,
  type IdempotencyPort,
  type IncidentDraft,
  type IncidentStore,
  type PayoutRow,
  type PayoutStore,
  type RunningMachinesPort,
  type StoredResponse,
  type TopupIntentRow,
  type TopupIntentStore,
  type WalletRow,
  type WalletStore,
  type X402PaymentRow,
  type X402PaymentStore,
} from '../ports.ts';

function clone<T>(value: T): T {
  return structuredClone(value);
}

/* ------------------------------------------------------------------ wallets */

export class MemoryWalletStore implements WalletStore {
  readonly rows = new Map<string, WalletRow>();
  private readonly ids: IdFactory;

  constructor(ids: IdFactory) {
    this.ids = ids;
  }

  seed(row: Omit<WalletRow, 'id'> & { id?: string }): WalletRow {
    const created: WalletRow = { id: row.id ?? this.ids.next('wallet'), ...row };
    // `wallets_address_chain`, unique on `(address, chain_id)`.
    for (const existing of this.rows.values()) {
      if (existing.address === created.address && existing.chainId === created.chainId) {
        throw new UniqueViolation('wallets_address_chain');
      }
    }
    this.rows.set(created.id, created);
    return clone(created);
  }

  async findById(walletId: string): Promise<WalletRow | null> {
    const row = this.rows.get(walletId);
    return row === undefined ? null : clone(row);
  }

  async findByAddress(address: string, chainId: number): Promise<WalletRow | null> {
    const wanted = address.toLowerCase();
    for (const row of this.rows.values()) {
      if (row.address === wanted && row.chainId === chainId) return clone(row);
    }
    return null;
  }

  async recordScreening(
    walletId: string,
    screening: { status: WalletRow['sanctionsStatus']; checkedAt: string },
  ): Promise<void> {
    const row = this.rows.get(walletId);
    if (row === undefined) throw new Error(`no wallet ${walletId}`);
    row.sanctionsStatus = screening.status;
    row.sanctionsCheckedAt = screening.checkedAt;
  }

  async ensureX402Payer(address: string, chainId: number, _nowIso: string): Promise<WalletRow> {
    const existing = await this.findByAddress(address, chainId);
    if (existing !== null) return existing;
    return this.seed({
      address: address.toLowerCase(),
      chainId,
      status: 'active',
      kind: 'x402_payer',
      sanctionsStatus: 'unchecked',
      sanctionsCheckedAt: null,
      frozenAt: null,
    });
  }

  /**
   * What happens when the holder of an `x402_payer` address signs in.
   *
   * `spec/data-model.md` §2.1: the wallet's `kind` becomes `user` and "its balance,
   * ledger and receipts come with it. There is no second row and no transfer." The real
   * implementation is in the sign-in path; this stand-in lets a test show that a
   * refunded x402 payment is reachable.
   */
  signIn(walletId: string): WalletRow {
    const row = this.rows.get(walletId);
    if (row === undefined) throw new Error(`no wallet ${walletId}`);
    row.kind = 'user';
    return clone(row);
  }
}

/* ------------------------------------------------------------- topup intents */

export class MemoryTopupIntentStore implements TopupIntentStore {
  readonly rows = new Map<string, TopupIntentRow>();

  async insert(row: TopupIntentRow): Promise<TopupIntentRow> {
    if (this.rows.has(row.id)) throw new UniqueViolation('topup_intents_pkey');
    if (row.authorizationNonce !== null) {
      for (const existing of this.rows.values()) {
        if (existing.authorizationNonce === row.authorizationNonce) {
          throw new UniqueViolation('topup_intents_nonce');
        }
      }
    }
    if (row.asset === 'USDG' && row.requestedUc === null) {
      throw new CheckViolation('ti_usdg_has_uc');
    }
    if (row.requestedUc !== null && (row.requestedUc < 5_000_000 || row.requestedUc > 1_000_000_000)) {
      throw new CheckViolation('ti_range');
    }
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async findById(id: string): Promise<TopupIntentRow | null> {
    const row = this.rows.get(id);
    return row === undefined ? null : clone(row);
  }

  async findOpenForTransfer(args: {
    walletId: string;
    asset: string;
    assetAmount: string;
    nowIso: string;
  }): Promise<TopupIntentRow | null> {
    const nowMs = Date.parse(args.nowIso);
    for (const row of this.rows.values()) {
      if (row.walletId !== args.walletId) continue;
      if (row.asset !== args.asset) continue;
      if (row.assetAmount !== args.assetAmount) continue;
      if (row.state !== 'open' && row.state !== 'submitted') continue;
      if (row.depositId !== null) continue;
      if (Date.parse(row.expiresAt) <= nowMs) continue;
      return clone(row);
    }
    return null;
  }

  async update(id: string, patch: Partial<TopupIntentRow>): Promise<TopupIntentRow> {
    const row = this.rows.get(id);
    if (row === undefined) throw new Error(`no topup intent ${id}`);
    Object.assign(row, patch);
    return clone(row);
  }
}

/* ------------------------------------------------------------------ deposits */

export class MemoryDepositStore implements DepositStore {
  readonly rows = new Map<string, DepositRow>();

  async insert(row: DepositRow): Promise<DepositRow> {
    if (row.creditedUc <= 0) throw new CheckViolation('dep_credited_positive');
    if (row.rateUcPerWholeUnit <= 0) throw new CheckViolation('dep_rate_positive');
    for (const existing of this.rows.values()) {
      // `deposits_log`, partial: `WHERE tx_hash IS NOT NULL`.
      if (
        row.txHash !== null &&
        existing.txHash === row.txHash &&
        existing.chainId === row.chainId &&
        existing.logIndex === row.logIndex
      ) {
        throw new UniqueViolation('deposits_log');
      }
      // `deposits_authorization`, partial: `WHERE authorization_nonce IS NOT NULL`.
      if (
        row.authorizationNonce !== null &&
        existing.authorizationNonce === row.authorizationNonce &&
        existing.authorizer === row.authorizer
      ) {
        throw new UniqueViolation('deposits_authorization');
      }
    }
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async findById(id: string): Promise<DepositRow | null> {
    const row = this.rows.get(id);
    return row === undefined ? null : clone(row);
  }

  async findByAuthorization(authorizer: string, nonce: string): Promise<DepositRow | null> {
    const who = authorizer.toLowerCase();
    for (const row of this.rows.values()) {
      if (row.authorizer === who && row.authorizationNonce === nonce) return clone(row);
    }
    return null;
  }

  async findByLog(chainId: number, txHash: string, logIndex: number): Promise<DepositRow | null> {
    for (const row of this.rows.values()) {
      if (row.chainId === chainId && row.txHash === txHash && row.logIndex === logIndex) {
        return clone(row);
      }
    }
    return null;
  }

  async listPending(): Promise<DepositRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.state === 'detected' || r.state === 'confirming')
      .map(clone);
  }

  async listReorgWatch(): Promise<DepositRow[]> {
    return [...this.rows.values()].filter((r) => r.state === 'credited').map(clone);
  }

  async update(id: string, patch: Partial<DepositRow>): Promise<DepositRow> {
    const row = this.rows.get(id);
    if (row === undefined) throw new Error(`no deposit ${id}`);
    Object.assign(row, patch);
    return clone(row);
  }

  async listByWallet(walletId: string, options: { limit: number }): Promise<DepositRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.walletId === walletId)
      .sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1))
      .slice(0, options.limit + 1)
      .map(clone);
  }

  async listShallowCredited(walletId: string, minConfirmations: number): Promise<DepositRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.walletId === walletId && r.state === 'credited')
      .filter((r) => r.confirmations < minConfirmations)
      .map(clone);
  }

  async creditedAssets(walletId: string): Promise<Asset[]> {
    const assets = new Set<Asset>();
    for (const row of this.rows.values()) {
      if (row.walletId === walletId && row.state === 'credited') assets.add(row.asset);
    }
    return [...assets].sort();
  }
}

/* ------------------------------------------------------------------- payouts */

export class MemoryPayoutStore implements PayoutStore {
  readonly rows = new Map<string, PayoutRow>();

  async insert(row: PayoutRow): Promise<PayoutRow> {
    if (row.amountUc <= 0) throw new CheckViolation('pay_amount_positive');
    if (row.state === 'blocked' && row.blockedReason === null) {
      throw new CheckViolation('pay_blocked_has_reason');
    }
    // `payouts_one_in_flight`, partial unique on `wallet_id WHERE state IN
    // ('requested','submitted')`. One payout at a time, enforced by the index. A
    // check-then-insert would let two concurrent requests both pass.
    if (row.state === 'requested' || row.state === 'submitted') {
      for (const existing of this.rows.values()) {
        if (
          existing.walletId === row.walletId &&
          (existing.state === 'requested' || existing.state === 'submitted')
        ) {
          throw new UniqueViolation('payouts_one_in_flight');
        }
      }
    }
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async findById(id: string): Promise<PayoutRow | null> {
    const row = this.rows.get(id);
    return row === undefined ? null : clone(row);
  }

  async findInFlight(walletId: string): Promise<PayoutRow | null> {
    for (const row of this.rows.values()) {
      if (row.walletId === walletId && (row.state === 'requested' || row.state === 'submitted')) {
        return clone(row);
      }
    }
    return null;
  }

  async listPending(): Promise<PayoutRow[]> {
    return [...this.rows.values()].filter((r) => r.state === 'submitted').map(clone);
  }

  async update(id: string, patch: Partial<PayoutRow>): Promise<PayoutRow> {
    const row = this.rows.get(id);
    if (row === undefined) throw new Error(`no payout ${id}`);
    const next = { ...row, ...patch };
    if (
      (next.state === 'requested' || next.state === 'submitted') &&
      next.state !== row.state
    ) {
      for (const existing of this.rows.values()) {
        if (existing.id === row.id) continue;
        if (
          existing.walletId === next.walletId &&
          (existing.state === 'requested' || existing.state === 'submitted')
        ) {
          throw new UniqueViolation('payouts_one_in_flight');
        }
      }
    }
    Object.assign(row, patch);
    return clone(row);
  }

  async listByWallet(walletId: string, options: { limit: number }): Promise<PayoutRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.walletId === walletId)
      .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
      .slice(0, options.limit + 1)
      .map(clone);
  }
}

/* --------------------------------------------------------------------- x402 */

export class MemoryX402PaymentStore implements X402PaymentStore {
  readonly rows = new Map<string, X402PaymentRow>();

  async insert(row: X402PaymentRow): Promise<X402PaymentRow> {
    for (const existing of this.rows.values()) {
      // `x402_nonce`, unique on `(payer_address, nonce)`. This makes
      // `payment_already_used` a constraint, not a lookup.
      if (existing.payerAddress === row.payerAddress && existing.nonce === row.nonce) {
        throw new UniqueViolation('x402_nonce');
      }
    }
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async findById(id: string): Promise<X402PaymentRow | null> {
    const row = this.rows.get(id);
    return row === undefined ? null : clone(row);
  }

  async findByNonce(payerAddress: string, nonce: string): Promise<X402PaymentRow | null> {
    const who = payerAddress.toLowerCase();
    for (const row of this.rows.values()) {
      if (row.payerAddress === who && row.nonce === nonce) return clone(row);
    }
    return null;
  }

  async update(id: string, patch: Partial<X402PaymentRow>): Promise<X402PaymentRow> {
    const row = this.rows.get(id);
    if (row === undefined) throw new Error(`no x402 payment ${id}`);
    Object.assign(row, patch);
    return clone(row);
  }
}

/* ---------------------------------------------------------------- receipts */

export class MemoryReceiptStore implements ReceiptStore {
  readonly rows = new Map<string, ReceiptRow>();

  put(row: ReceiptRow): ReceiptRow {
    // `receipts_subject_hour`, unique on `(ref_type, ref_id, hour, kind)`.
    for (const existing of this.rows.values()) {
      if (
        existing.id !== row.id &&
        existing.refType === row.refType &&
        existing.refId === row.refId &&
        existing.hour === row.hour &&
        existing.kind === row.kind
      ) {
        throw new UniqueViolation('receipts_subject_hour');
      }
    }
    if (row.state !== 'open' && row.leafHash === null) {
      throw new CheckViolation('rcp_final_has_hash');
    }
    if (row.state === 'sealed' && row.sealHour === null) {
      throw new CheckViolation('rcp_sealed_has_seal');
    }
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  findSubject(refType: string, refId: string, hour: string, kind: string): ReceiptRow | null {
    for (const row of this.rows.values()) {
      if (row.refType === refType && row.refId === refId && row.hour === hour && row.kind === kind) {
        return row;
      }
    }
    return null;
  }

  async findById(id: string): Promise<ReceiptRow | null> {
    const row = this.rows.get(id);
    return row === undefined ? null : clone(row);
  }

  async listForWallet(
    walletId: string,
    options: { limit: number; kind?: string; refId?: string; from?: string; to?: string },
  ): Promise<ReceiptRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.walletId === walletId)
      .filter((r) => options.kind === undefined || r.kind === options.kind)
      .filter((r) => options.refId === undefined || r.refId === options.refId)
      .filter((r) => options.from === undefined || r.openedAt >= options.from)
      .filter((r) => options.to === undefined || r.openedAt < options.to)
      .sort((a, b) => (a.openedAt < b.openedAt ? 1 : a.openedAt > b.openedAt ? -1 : 0))
      .slice(0, options.limit + 1)
      .map(clone);
  }

  async listSealableAt(hour: string): Promise<ReceiptRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.state === 'final' && r.sealHour === null && r.hour <= hour)
      .sort(byLeafOrder)
      .map(clone);
  }

  async listBySealHour(hour: string): Promise<ReceiptRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.sealHour === hour)
      .sort((a, b) => (a.leafIndex ?? 0) - (b.leafIndex ?? 0))
      .map(clone);
  }

  async assignLeaves(hour: string, leaves: Array<{ id: string; leafIndex: number }>): Promise<void> {
    for (const leaf of leaves) {
      const row = this.rows.get(leaf.id);
      if (row === undefined) throw new Error(`no receipt ${leaf.id}`);
      row.leafIndex = leaf.leafIndex;
      row.sealHour = hour;
    }
  }

  /**
   * Close every `open` receipt whose hour has ended, as the hour-boundary job does.
   *
   * `spec/ledger.md` §8.1: a receipt becomes `final` at the earlier of its hour ending
   * or its subject ending. A machine still running at the top of the hour is closed by
   * the first, so a 30-hour machine produces thirty sealable receipts.
   *
   * Test support. It computes the leaf hash with the same shared reference the sealer
   * and the standalone verifier use.
   */
  finalizeOpenBefore(hour: string, at: string): ReceiptRow[] {
    const closed: ReceiptRow[] = [];
    for (const row of this.rows.values()) {
      if (row.state !== 'open' || row.hour >= hour) continue;
      row.state = 'final';
      row.finalizedAt = at;
      row.leafHash = computeLeafHash(row.line);
      closed.push(clone(row));
    }
    return closed;
  }

  async markSealed(hour: string, sealedAt: string): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.sealHour !== hour) continue;
      row.state = 'sealed';
      row.sealedAt = sealedAt;
    }
  }

  async unmarkSealed(hour: string): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.sealHour !== hour || row.state !== 'sealed') continue;
      row.state = 'final';
      row.sealedAt = null;
    }
  }
}

/* ------------------------------------------------------------------- seals */

export class MemorySealStore implements SealStore {
  readonly rows = new Map<string, SealRow>();

  async findByHour(hour: string): Promise<SealRow | null> {
    const row = this.rows.get(hour);
    return row === undefined ? null : clone(row);
  }

  async insert(row: SealRow): Promise<SealRow> {
    if (this.rows.has(row.hour)) throw new UniqueViolation('seals_pkey');
    if (row.leafCount <= 0) throw new CheckViolation('seals_leaf_count_positive');
    this.rows.set(row.hour, clone(row));
    return clone(row);
  }

  async update(hour: string, patch: Partial<SealRow>): Promise<SealRow> {
    const row = this.rows.get(hour);
    if (row === undefined) throw new Error(`no seal for ${hour}`);
    Object.assign(row, patch);
    return clone(row);
  }

  async listPending(options: { reorgWatchFromBlock: number }): Promise<SealRow[]> {
    return [...this.rows.values()]
      .filter((r) => {
        if (r.state === 'pending' || r.state === 'submitted' || r.state === 'reorged') return true;
        // A confirmed root can still be reorged out, so it stays under watch until it is
        // deep enough. The reorged-seal tests depend on this.
        return r.state === 'confirmed' && (r.blockNumber ?? 0) >= options.reorgWatchFromBlock;
      })
      .map(clone);
  }

  async list(options: { limit: number }): Promise<SealRow[]> {
    return [...this.rows.values()]
      .sort((a, b) => (a.hour < b.hour ? 1 : -1))
      .slice(0, options.limit + 1)
      .map(clone);
  }
}

/* --------------------------------------------------------------- incidents */

export class MemoryIncidentStore implements IncidentStore {
  readonly opened: Array<IncidentDraft & { id: string }> = [];
  private readonly ids: IdFactory;

  constructor(ids: IdFactory) {
    this.ids = ids;
  }

  async open(draft: IncidentDraft): Promise<{ id: string }> {
    const id = this.ids.next('incident');
    this.opened.push({ id, ...clone(draft) });
    return { id };
  }

  ofKind(kind: IncidentDraft['kind']): Array<IncidentDraft & { id: string }> {
    return this.opened.filter((i) => i.kind === kind);
  }
}

/* --------------------------------------------------------------- machines */

export class StubRunningMachines implements RunningMachinesPort {
  private readonly running = new Map<string, string[]>();

  set(walletId: string, instanceIds: string[]): void {
    this.running.set(walletId, instanceIds);
  }

  async runningInstanceIds(walletId: string): Promise<string[]> {
    return [...(this.running.get(walletId) ?? [])];
  }
}

/* ------------------------------------------------------------ idempotency */

type Record_ = { digest: string; state: 'in_flight' | 'completed'; firstSeenAt: string; response?: StoredResponse };

export class MemoryIdempotency implements IdempotencyPort {
  private readonly records = new Map<string, Record_>();

  async begin(args: {
    key: string;
    scope: string;
    digest: string;
    nowIso: string;
  }): Promise<IdempotencyOutcome> {
    const id = `${args.scope}|${args.key}`;
    const existing = this.records.get(id);
    if (existing === undefined) {
      this.records.set(id, { digest: args.digest, state: 'in_flight', firstSeenAt: args.nowIso });
      return { state: 'fresh' };
    }
    if (existing.digest !== args.digest) {
      return {
        state: 'conflict',
        firstSeenAt: existing.firstSeenAt,
        originalRequestDigest: existing.digest,
      };
    }
    if (existing.state === 'in_flight') return { state: 'in_flight' };
    return { state: 'completed', response: clone(existing.response as StoredResponse) };
  }

  async complete(args: { key: string; scope: string; response: StoredResponse }): Promise<void> {
    const id = `${args.scope}|${args.key}`;
    const existing = this.records.get(id);
    if (existing === undefined) throw new Error(`no idempotency record ${id}`);
    existing.state = 'completed';
    existing.response = clone(args.response);
  }

  async abandon(args: { key: string; scope: string }): Promise<void> {
    this.records.delete(`${args.scope}|${args.key}`);
  }
}

/* -------------------------------------------------------------------- ids */

export function memoryIds(ids: IdFactory = idFactory()): IdPort {
  return {
    deposit: () => ids.next('deposit'),
    payout: () => ids.next('payout'),
    topupIntent: () => ids.next('topupIntent'),
    x402Payment: () => ids.next('x402Payment'),
  };
}
