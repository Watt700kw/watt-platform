/**
 * The stores and collaborators payments reads and writes through.
 *
 * These are the row shapes from `spec/data-model.md` §7 and §8 and the operations
 * performed on them, so the handlers here are testable without a database. The
 * PostgreSQL implementations are in `pg/`.
 *
 * Field names are camelCase on this side of the port and the column names are in the
 * doc comments. A store implementation is the one place that knows both spellings.
 *
 * Row types carry no behaviour and no validation. Every money field is an integer by
 * the time it is in one, guaranteed by `money.ts` at the edge and by `assertUc` on the
 * way out of a row (`spec/ledger.md` §2.1, the third boundary).
 */

import type { Asset } from '../chain/constants.ts';

/* ------------------------------------------------------------------ failures */

/**
 * A unique index refused an insert.
 *
 * This is the replay guard. `spec/data-model.md` §8.2: "the two unique indexes are the
 * replay protection, in the database rather than in a code path". A `SELECT` then an
 * `INSERT` is a race that two concurrent submissions of one authorisation win together;
 * the failing insert is what makes "credits exactly once" true under concurrency.
 *
 * `constraint` carries the index name so a caller can tell which uniqueness was
 * violated: the same authorisation (`deposits_authorization`), the same log
 * (`deposits_log`), or an x402 nonce (`x402_nonce`).
 */
export class UniqueViolation extends Error {
  readonly constraint: string;
  constructor(constraint: string, message?: string) {
    super(message ?? `unique constraint ${constraint} refused the row`);
    this.name = 'UniqueViolation';
    this.constraint = constraint;
  }
}

export function isUniqueViolation(error: unknown, constraint?: string): error is UniqueViolation {
  if (!(error instanceof UniqueViolation)) return false;
  return constraint === undefined || error.constraint === constraint;
}

/** A `CHECK` refused the row, most importantly `balances_nonneg`. */
export class CheckViolation extends Error {
  readonly constraint: string;
  constructor(constraint: string, message?: string) {
    super(message ?? `check constraint ${constraint} refused the row`);
    this.name = 'CheckViolation';
    this.constraint = constraint;
  }
}

/* ------------------------------------------------------------------- wallets */

/** `spec/data-model.md` §2.1. */
export type WalletRow = {
  id: string;
  /** Lowercase. */
  address: string;
  chainId: number;
  status: 'active' | 'frozen' | 'closed';
  /**
   * `x402_payer` is created implicitly by a payment with no sign-in. It gets a real
   * balance and real ledger entries (there is one ledger, not two) and becomes `user`
   * when its holder signs in, carrying balance, ledger and receipts with it.
   */
  kind: 'user' | 'x402_payer' | 'treasury' | 'system';
  sanctionsStatus: 'unchecked' | 'clear' | 'flagged' | 'blocked';
  /** When `sanctions_status` was last written. Null until the address is first screened. */
  sanctionsCheckedAt: string | null;
  frozenAt: string | null;
};

export type WalletStore = {
  findById(walletId: string): Promise<WalletRow | null>;
  /**
   * Write a screening result onto the wallet: `sanctions_status` and
   * `sanctions_checked_at`.
   *
   * This is the only writer of `sanctions_status`. The column defaults to
   * `'unchecked'`, and every check that reads it (`guards.ts` here, the ledger, the
   * sign-in path) depends on this write having happened.
   *
   * It is a port on this side because screening happens on the payment paths (a
   * deposit, a payout and an x402 settlement are the three moments an address is looked
   * at) while the `wallets` row belongs to the API layer.
   *
   * The caller is the screener itself, through `sanctions.ts:walletSanctionsStore`, so
   * the write happens on every screen, refusals included. The screener never passes
   * `'unchecked'`: that records a failure to screen, not a finding about the address,
   * and writing it would replace a good `'clear'` with the record of a vendor outage.
   */
  recordScreening(
    walletId: string,
    screening: { status: 'unchecked' | 'clear' | 'flagged' | 'blocked'; checkedAt: string },
  ): Promise<void>;
  findByAddress(address: string, chainId: number): Promise<WalletRow | null>;
  /**
   * Get or create the `x402_payer` wallet for an address.
   *
   * Idempotent on `(address, chain_id)`, which is a unique index, so a burst of x402
   * calls from one payer resolves to one wallet. If a failed x402 output credited a
   * fresh wallet each time, the refund would exist and no caller could ever spend it.
   */
  ensureX402Payer(address: string, chainId: number, nowIso: string): Promise<WalletRow>;
};

/* ------------------------------------------------------------- topup intents */

/** `spec/data-model.md` §8.1. */
export type TopupIntentRow = {
  id: string;
  walletId: string;
  asset: Asset;
  /** `requested_uc`. Set for USDG, null for ETH, which is priced on confirmation. */
  requestedUc: number | null;
  /** `asset_amount`, base units as a decimal string. */
  assetAmount: string;
  assetDecimals: number;
  /** EIP-712 typed data, verbatim, as the wallet is handed it. */
  toSign: Record<string, unknown>;
  authorizationNonce: string | null;
  validAfter: string | null;
  validBefore: string | null;
  state: 'open' | 'submitted' | 'settled' | 'expired' | 'failed';
  depositId: string | null;
  expiresAt: string;
  createdAt: string;
};

export type TopupIntentStore = {
  insert(row: TopupIntentRow): Promise<TopupIntentRow>;
  findById(id: string): Promise<TopupIntentRow | null>;
  /**
   * An unexpired, unsettled intent of this wallet for exactly this asset and amount.
   *
   * The ETH path needs it: there is no authorisation to look up, so an incoming plain
   * transfer is attributed by `(wallet, asset, exact base units)`. The match is exact,
   * so a transfer of a different amount is never attributed to an intent that asked for
   * another one. The intent's EIP-712 attestation binds that amount to that wallet.
   *
   * An intent that already has a `deposit_id` is not a match. One intent funds one
   * deposit; attributing a second transfer of the same amount to it would overwrite the
   * deposit that intent settled.
   */
  findOpenForTransfer(args: {
    walletId: string;
    asset: Asset;
    assetAmount: string;
    nowIso: string;
  }): Promise<TopupIntentRow | null>;
  update(id: string, patch: Partial<TopupIntentRow>): Promise<TopupIntentRow>;
};

/* ------------------------------------------------------------------ deposits */

/** `spec/data-model.md` §8.2. */
export type DepositRow = {
  id: string;
  walletId: string;
  intentId: string | null;
  asset: Asset;
  assetAmount: string;
  assetDecimals: number;
  /** Rounded up from the asset amount, in the user's favour. */
  creditedUc: number;
  /** Stored permanently: a deposit's credit is never recomputed. */
  rateUcPerWholeUnit: number;
  rateSource: string;
  rateAt: string;
  method: 'eip3009' | 'transfer' | 'x402';
  chainId: number;
  txHash: string | null;
  logIndex: number | null;
  blockNumber: number | null;
  confirmations: number;
  authorizer: string | null;
  authorizationNonce: string | null;
  state: 'detected' | 'confirming' | 'credited' | 'reorged' | 'failed';
  ledgerEntryId: string | null;
  receiptId: string | null;
  reorgedAt: string | null;
  reversalEntryId: string | null;
  detectedAt: string;
  confirmedAt: string | null;
  creditedAt: string | null;
};

export type DepositStore = {
  /**
   * @throws UniqueViolation `deposits_log` for a repeated `(chain_id, tx_hash,
   * log_index)`, or `deposits_authorization` for a repeated `(authorizer, nonce)`.
   */
  insert(row: DepositRow): Promise<DepositRow>;
  findById(id: string): Promise<DepositRow | null>;
  findByAuthorization(authorizer: string, nonce: string): Promise<DepositRow | null>;
  findByLog(chainId: number, txHash: string, logIndex: number): Promise<DepositRow | null>;
  /** Everything the watcher still has to decide about: `detected` and `confirming`. */
  listPending(): Promise<DepositRow[]>;
  /** Credited deposits still shallow enough to be reorged out. */
  listReorgWatch(): Promise<DepositRow[]>;
  update(id: string, patch: Partial<DepositRow>): Promise<DepositRow>;
  listByWallet(walletId: string, options: { limit: number; before?: string }): Promise<DepositRow[]>;
  /**
   * The assets this wallet has actually had credited.
   *
   * Its own query, not a scan of `listByWallet`, because "payouts return the asset that
   * paid in" has to hold for a wallet whose one ETH deposit is a thousand USDG top-ups
   * ago. A paged scan would answer `payout_asset_unavailable` for an asset the wallet
   * did deposit.
   *
   * Only `credited` counts. A `detected` deposit has not landed on the balance and a
   * `reorged` one was taken back; paying out against either would send real value for a
   * credit that does not stand.
   */
  creditedAssets(walletId: string): Promise<Asset[]>;
  /**
   * Credited deposits whose transaction is not yet at confirmation depth.
   *
   * This query stops credited but unfinalised value leaving the platform.
   *
   * An x402 payment credits on relay, before depth, because a payer is holding an HTTP
   * connection open. On the spend path that exposure is one quote: the credit can only
   * become an output. On the payout path it could become USDG in a wallet, so a payout
   * gated only on `refundable_uc` would send real value against a transfer that never
   * finalised, and rotating payer addresses is free, so no per-wallet limit binds it.
   *
   * The rule: credit-on-relay is only safe while the credited value cannot leave before
   * finality. The query is by asset and state, not by `method`, so any path that
   * credits early is covered without being added to a list.
   *
   * A top-up never appears here: it is only `credited` at depth.
   */
  listShallowCredited(walletId: string, minConfirmations: number): Promise<DepositRow[]>;
};

/* ------------------------------------------------------------------- payouts */

/** `spec/data-model.md` §8.3. */
export type PayoutRow = {
  id: string;
  walletId: string;
  asset: Asset;
  /** What comes off the balance: the amount requested. */
  amountUc: number;
  /**
   * The gas cost charged to this payout. `spec/data-model.md` §8.3, `errors.md` §9.1.
   *
   * `NOT NULL` in the schema, so every payout row carries one, and `net_uc` is
   * `GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED`, so the derived figure
   * the user reads as the amount that arrived cannot be written independently.
   *
   * The gross `amountUc` is debited, the net is sent, and the fee is posted in the same
   * ledger entry (`revenue / payout_fee`). Debiting gross and sending net without that
   * leg would leave the fee in `payouts_clearing` on every payout with the balance
   * still correct.
   *
   * A payout whose quoted fee is not less than its amount is refused
   * (`payout_below_network_fee`).
   */
  networkFeeUc: number;
  /**
   * What the transfer moves: `amountUc - networkFeeUc`, computed by the database.
   *
   * Read-only. It is never sent on an insert, because PostgreSQL refuses a value for a
   * generated column, and `pay_net_positive CHECK (net_uc > 0)` guarantees in the
   * schema that no payout nets to zero.
   */
  readonly netUc: number;
  assetAmount: string;
  assetDecimals: number;
  rateUcPerWholeUnit: number;
  rateAt: string;
  /** Always the wallet's own address. Never from request input. */
  destinationAddress: string;
  state: 'requested' | 'blocked' | 'submitted' | 'confirmed' | 'failed' | 'cancelled';
  blockedReason: string | null;
  chainId: number;
  txHash: string | null;
  blockNumber: number | null;
  confirmations: number;
  holdId: string | null;
  ledgerEntryId: string | null;
  receiptId: string | null;
  requestedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  failedAt: string | null;
};

export type PayoutStore = {
  /** @throws UniqueViolation `payouts_one_in_flight` — one payout at a time per wallet. */
  insert(row: PayoutRow): Promise<PayoutRow>;
  findById(id: string): Promise<PayoutRow | null>;
  /** The `requested` or `submitted` payout for this wallet, if there is one. */
  findInFlight(walletId: string): Promise<PayoutRow | null>;
  listPending(): Promise<PayoutRow[]>;
  update(id: string, patch: Partial<PayoutRow>): Promise<PayoutRow>;
  listByWallet(walletId: string, options: { limit: number; before?: string }): Promise<PayoutRow[]>;
};

/* -------------------------------------------------------------------- x402 */

/** `spec/data-model.md` §8.4. */
export type X402PaymentRow = {
  id: string;
  payerAddress: string;
  /** The `x402_payer` wallet. There is one ledger, not two. */
  walletId: string;
  scheme: 'exact';
  network: string;
  asset: Asset;
  assetAmount: string;
  assetDecimals: number;
  quoteUc: number;
  nonce: string;
  resource: string;
  state: 'presented' | 'verified' | 'settled' | 'rejected' | 'expired';
  depositId: string | null;
  outputId: string | null;
  expiresAt: string;
  settledAt: string | null;
  createdAt: string;
};

export type X402PaymentStore = {
  /** @throws UniqueViolation `x402_nonce` — `(payer_address, nonce)` settles once. */
  insert(row: X402PaymentRow): Promise<X402PaymentRow>;
  findById(id: string): Promise<X402PaymentRow | null>;
  findByNonce(payerAddress: string, nonce: string): Promise<X402PaymentRow | null>;
  update(id: string, patch: Partial<X402PaymentRow>): Promise<X402PaymentRow>;
};

/* ------------------------------------------------------------------ machines */

/**
 * What compute (machine rental) knows that a payout has to ask about.
 *
 * A payout is blocked while an instance is `running` or `stopping`
 * (`payout_blocked_machine_running`), because a running meter and a draining balance
 * cannot be reconciled afterwards. It is a port, not a query, so that `src/payments`
 * does not read the machines tables.
 */
export type RunningMachinesPort = {
  runningInstanceIds(walletId: string): Promise<string[]>;
};

/* --------------------------------------------------------------- incidents */

/** `spec/data-model.md` §9.3. Payments opens incidents and never resolves them. */
export type IncidentDraft = {
  kind: 'payment_anomaly' | 'ledger_divergence';
  walletId: string | null;
  refType: string | null;
  refId: string | null;
  severity: 'low' | 'medium' | 'high' | 'critical';
  detail: Record<string, unknown>;
  openedAt: string;
};

export type IncidentStore = {
  open(draft: IncidentDraft): Promise<{ id: string }>;
};

/* ------------------------------------------------------------- idempotency */

/**
 * `spec/ledger.md` §6, as a port.
 *
 * The API layer owns `idempotency_keys` and the middleware. The handlers here still
 * take part, because two endpoints (creating a top-up intent and submitting an
 * authorisation) mutate state without calling the ledger, so the ledger's own
 * idempotency does not cover them.
 *
 * The four outcomes are §6.2's, unchanged. `completed` returns the stored response
 * byte-for-byte, including when that response was an error: "replays return the first
 * result byte-for-byte" has no exception for error results (§6.3).
 */
export type StoredResponse = {
  status: number;
  /** The exact serialised body. Written out unchanged; never re-serialised. */
  body: string;
  headers: Record<string, string>;
};

export type IdempotencyOutcome =
  | { state: 'fresh' }
  | { state: 'completed'; response: StoredResponse }
  | { state: 'in_flight' }
  | { state: 'conflict'; firstSeenAt: string; originalRequestDigest: string };

export type IdempotencyPort = {
  /** Keys are scoped to `(wallet_id, method, path)`; `scope` carries that triple. */
  begin(args: {
    key: string;
    scope: string;
    digest: string;
    nowIso: string;
  }): Promise<IdempotencyOutcome>;
  complete(args: { key: string; scope: string; response: StoredResponse }): Promise<void>;
  /** A 5xx is not a result and is not stored (§6.3). Releases the in-flight record. */
  abandon(args: { key: string; scope: string }): Promise<void>;
};

/* ------------------------------------------------------------------- events */

/** The four event names payments produces. `spec/events.md` §3.4. */
export type SettlementEventName = 'deposit.confirmed' | 'deposit.reorged' | 'payout.settled' | 'seal.written';

export type RefType = 'deposit' | 'payout' | 'receipt' | 'seal' | 'wallet';

/**
 * Publishing an event.
 *
 * In production this writes `event_outbox` in the same transaction as the state change
 * it describes (`spec/events.md` rule 2). There is no window where the state changed
 * and the event was lost, and none where the event fired and the state did not change.
 *
 * The shape is `test/harness/events.ts`'s `publish`, so the harness bus satisfies this
 * port directly and the tests assert against the same envelope as the rest of the
 * product.
 */
export type EventPublisher = {
  publish(input: {
    name: SettlementEventName;
    walletId?: string | null;
    ref?: { type: RefType; id: string } | null;
    payload: Record<string, unknown>;
    occurredAt?: string;
    version?: number;
  }): Promise<unknown>;
};

/* -------------------------------------------------------------------- ids */

/** `spec/data-model.md` §1.1: a prefixed ULID. The shared id generator in production. */
export type IdPort = {
  deposit(): string;
  payout(): string;
  topupIntent(): string;
  x402Payment(): string;
};
