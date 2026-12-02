/**
 * The signatures of `charge()` and `refund()`, copied from `spec/ledger.md` §7 and §9.
 *
 * Callers code against these types and the spec. The field names, the optionality and the
 * doc comments here follow the spec.
 */

/** §7. */
export type ChargeKind = 'machine_meter' | 'output' | 'adjustment';

/**
 * §7. How an amount was derived. Stored verbatim on the entry and the receipt leaf.
 *
 * The fields are snake_case, unlike every other field in this file. The rest of
 * `ChargeRequest` is an argument list that never crosses a boundary as-is. `CostBasis` is
 * a value that crosses three: it is stored verbatim in `ledger_entries.cost_basis`
 * (`data-model.md` §3.2), hashed inside the receipt leaf (§7.1), and returned on the wire
 * by `GET /v1/ledger`, where `openapi.yaml`'s `CostBasis` schema requires these names.
 *
 * One spelling everywhere matters because the request-edge check in `money.ts` denies by
 * name. A decimal in a money field of `cost_basis` would be stored as a float in a
 * `jsonb` column that charges are recomputed from. `isQuantityField` covers the camelCase
 * spellings as well, permanently: a camelCase money field can still arrive from a
 * provider payload or an SDK, and a rename must not defeat the check.
 */
export type CostBasis =
  /**
   * A metered window, `spec/data-model.md` §2f. Both marks are cumulative since the
   * subject started; there is no single `seconds`.
   *
   * §8 gives a 30-hour machine thirty receipts, and `line.amount_uc` accumulates only the
   * entries on its own receipt. A single cumulative `seconds` would describe a different
   * period from the amount beside it from the second hour onwards. With the window, both
   * identities hold from the line alone at every hour:
   * `amount_uc == owed(rate, seconds_to) - owed(rate, seconds_from)`, which is I12 and
   * what `tickDeltaUc` computes, and `metered_seconds == seconds_to - seconds_from`.
   */
  | { unit: 'second'; rate_uc_per_hour: number; seconds_from: number; seconds_to: number }
  | { unit: 'output'; price_uc_per_unit: number; unit_count: number }
  /**
   * A payout. `spec/data-model.md`'s `basis`, per kind table.
   *
   * The basis carries both the fee and the net. `net_uc` is the amount that arrived, and
   * it is the one figure on the line the user can check against their own wallet.
   *
   * `net_uc` is redundant with `amount_uc - network_fee_uc`. That is safe only because
   * `scripts/verify-receipt.ts` compares them: `payouts.net_uc` is `GENERATED ALWAYS` in
   * the table, but in a JSON line it is writable again, so the guarantee is re-established
   * where the line is read.
   */
  | { unit: 'transfer'; asset: string; network_fee_uc: number; net_uc: number }
  | { unit: 'none' };

/** §4.2, and `ledger_entries.ref_type`. */
export type RefType = 'instance' | 'output' | 'deposit' | 'payout' | 'adjustment';

export type ResourceRef = { type: RefType; id: string };

/** §4.1, the chart of accounts. */
export type Account =
  | 'user_balance'
  | 'revenue'
  | 'provider_cost'
  | 'provider_payable'
  | 'deposits_clearing'
  | 'payouts_clearing'
  | 'promotions'
  | 'writeoffs';

export type ProductLine = 'machine' | 'output';

/** §7, plus `'grant'` which `ledger_entries.le_source_vals` permits. */
export type ChargeSource = 'balance' | 'x402' | 'booking';

export type ReceiptWindow = { from: string; to: string };

export type ChargeRequest = {
  /** Required. See §6.5 for the key each caller must use. */
  idempotencyKey: string;
  walletId: string;
  /** The key that authorised this spend, or null for a session-authenticated call. */
  apiKeyId: string | null;
  /**
   * True for a charge that settles what was already used: the last tick of a machine's
   * meter. The key's cap and its enabled state decide whether a key may *start* spending;
   * seconds a machine has already run are owed whatever the key's state is now, so this
   * charge is not refused by them. The spend is still recorded against the key.
   */
  settlesUsage?: boolean;
  kind: ChargeKind;
  /** Integer micro-credits, >= 0, already truncated by the caller with chargeAmount(). */
  amountUc: number;
  /** Integer micro-credits, >= 0, already truncated by the caller with costAmount(). */
  providerCostUc: number;
  /** Required when providerCostUc > 0. */
  providerId: string | null;
  /** How amountUc was derived. Stored for the receipt and for the public books. */
  costBasis: CostBasis;
  /** Whether providerCostUc is a measured figure or a registry estimate. */
  providerCostBasis: 'actual' | 'estimated';
  /** What this charge is for. Drives the receipt line. */
  ref: { type: 'instance' | 'output' | 'adjustment'; id: string };
  /**
   * Plain language for the receipt's `what`, exactly as the public meter prints it:
   * `rtx 4090 · 9s`, `picture · wide`. Format fixed in `data-model.md` §7.1. The caller
   * supplies it because only the caller knows it, and `charge()` is the only thing that
   * writes a receipt.
   */
  receiptWhat: string;
  /** The period the receipt line covers. For an output, requested-to-completed. */
  receiptWindow: ReceiptWindow;
  /** Product line for the revenue posting. */
  productLine: ProductLine;
  /** Where the money comes from. 'booking' is reserved for bookings and rejected today. */
  source: ChargeSource;
  /** Reserved for bookings. Must be null. */
  bookingId: string | null;
  /**
   * RFC3339 with milliseconds. Decides the receipt's hour bucket. Caller-supplied so a
   * late-delivered provider stop does not land in the wrong hour.
   */
  occurredAt: string;
  /**
   * Optional. The running instance whose rate decides the low-balance threshold, so that
   * `balance.low` can carry `rate_uc_per_hour` and `seconds_remaining` (§10.1). Omitted
   * for an output, which has no runway.
   */
  lowBalanceContext?: { instanceId: string; rateUcPerHour: number } | undefined;
};

export type ChargeResult = {
  /** Null when amountUc was 0 — no entry is written for zero. See §4.4. */
  entryId: string | null;
  receiptId: string;
  chargedUc: number;
  balanceAfterUc: number;
  availableAfterUc: number;
  /** True when this was a replay. The rest of the fields are the original values. */
  replay: boolean;
};

/** §9. */
export type RefundKind =
  | 'output_failed' // provider broke it
  | 'output_blocked' // screening rejected the result
  | 'instance_dropped' // provider killed a running machine
  | 'meter_correction' // a late or duplicate provider stop over-metered
  | 'payment_reversal' // a deposit reorged out
  | 'goodwill'; // a human decided; requires an actor in metadata

export type RefundRequest = {
  idempotencyKey: string;
  walletId: string;
  kind: RefundKind;
  /** Integer micro-credits, > 0. Truncated with creditAmount() if it was divided. */
  amountUc: number;
  /** The entry being reversed. Required for every kind except 'goodwill'. */
  chargeEntryId: string | null;
  /**
   * Almost always 0: a provider that broke an output still bills us. Non-zero only when
   * the provider credited us back, and then it must be evidenced.
   */
  providerCostReversalUc: number;
  ref: ResourceRef;
  receiptWhat: string;
  receiptWindow: ReceiptWindow;
  productLine: ProductLine;
  /** Required when kind is 'goodwill'. Who decided, and why. */
  actor: { type: 'operator' | 'system'; id: string; reason: string } | null;
  occurredAt: string;
};

export type RefundResult = {
  entryId: string;
  receiptId: string;
  refundedUc: number;
  balanceAfterUc: number;
  replay: boolean;
};

/** §10. A hold reserves balance and is not a money movement. */
export type HoldRequest = {
  idempotencyKey: string;
  walletId: string;
  amountUc: number;
  reason: 'instance_start' | 'payout_pending';
  ref: ResourceRef;
  /** RFC3339. An expired hold is swept by a job. */
  expiresAt: string;
  occurredAt: string;
};

export type HoldResult = {
  holdId: string;
  amountUc: number;
  heldAfterUc: number;
  availableAfterUc: number;
  replay: boolean;
};

export type ReleaseHoldResult = {
  holdId: string;
  /** False when the hold was already released — `releaseHold` is idempotent. */
  released: boolean;
  heldAfterUc: number;
  availableAfterUc: number;
};

/** §3.1 of `spec/data-model.md`: the balance a caller sees. */
export type BalanceSnapshot = {
  walletId: string;
  balanceUc: number;
  heldUc: number;
  availableUc: number;
  refundableUc: number;
  /** `balance_uc − refundable_uc`: credit that was granted and never leaves. */
  grantedUc: number;
  lifetimeChargedUc: number;
  lifetimeCreditedUc: number;
  version: number;
  updatedAt: string;
};

/** §4.1. One leg of an entry. Positive is a debit, negative a credit, Σ per entry = 0. */
export type Posting = {
  account: Account;
  accountRef: string | null;
  amountUc: number;
};

/** The direction of an entry. `debit_user` reduces the balance; `credit_user` raises it. */
export type Direction = 'debit_user' | 'credit_user';

/** `spec/data-model.md` §7.1. The canonical, hashed record. */
export type ReceiptLine = {
  v: 1;
  receipt_id: string;
  wallet: string;
  kind: ReceiptKind;
  what: string;
  hour: string;
  from: string;
  to: string;
  metered_seconds: number | null;
  amount_uc: number;
  basis: Record<string, unknown>;
};

export type ReceiptKind =
  | 'machine'
  | 'output'
  | 'deposit'
  | 'payout'
  | 'refund'
  | 'grant'
  | 'adjustment';

export type LedgerEntryView = {
  id: string;
  seq: number;
  kind: string;
  direction: Direction;
  amountUc: number;
  providerCostUc: number;
  balanceAfterUc: number;
  productLine: ProductLine | null;
  source: string;
  ref: ResourceRef;
  receiptId: string;
  apiKeyId: string | null;
  reversesEntryId: string | null;
  costBasis: Record<string, unknown>;
  occurredAt: string;
};
