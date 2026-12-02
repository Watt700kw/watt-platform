/**
 * The settlement half of `spec/errors.md`, as a thrown carrier.
 *
 * This is not a second error envelope. `spec/errors.md` §12 gives the API layer the
 * error middleware. This module carries exactly the fields the middleware serialises
 * (`code`, `status`, `message`, `details`) plus `retryAfterSeconds` where retrying can
 * succeed. No formatting, no envelope, no `request_id`: the middleware owns those.
 *
 * Two rules from `spec/errors.md` §1.1 that this file enforces mechanically:
 *
 *   - No module invents a code. `SETTLEMENT_ERROR_STATUS` is a closed table, and
 *     `src/chain/chain.test.ts` parses `spec/errors.md` and asserts every entry agrees
 *     with the document, status included.
 *   - The message never leaks. Messages here are second person, present tense, and
 *     name no provider, host, key or address other than the caller's own.
 */

/** Every code in this module's remit: `spec/errors.md` §4–§6 and §9, plus the shared ones. */
export const SETTLEMENT_ERROR_STATUS = {
  // §4 — request shape
  bad_request: 400,
  validation_failed: 422,
  not_found: 404,
  conflict: 409,
  // §3 — identity, the subset settlement raises
  forbidden: 403,
  /**
   * §3. Not `forbidden`, and not `api_key_scope_insufficient`.
   *
   * The three differ in the remedy they imply. `api_key_scope_insufficient` says a
   * scope can be granted; this says no key will ever do this; and `forbidden` is defined
   * as "authenticated, authorised credential type, but not the owner of this resource",
   * which does not apply because an API key is not an authorised credential type here.
   * Answering with a scope name would send an operator to request a scope that cannot be
   * stored.
   */
  session_required: 403,
  wallet_frozen: 403,
  wallet_sanctioned: 403,
  // §5 — idempotency
  idempotency_key_required: 400,
  idempotency_key_malformed: 400,
  idempotency_key_reuse: 409,
  idempotency_request_in_flight: 409,
  // §6 — money
  insufficient_balance: 402,
  amount_below_minimum: 422,
  amount_above_maximum: 422,
  payment_required: 402,
  payment_invalid: 402,
  payment_already_used: 409,
  payout_blocked_machine_running: 409,
  payout_exceeds_refundable: 422,
  payout_asset_unavailable: 409,
  payout_already_in_flight: 409,
  // §9.1. The amount does not cover the cost of sending it, so there is nothing to
  // send. 422 rather than 409 because no state change makes it work.
  payout_below_network_fee: 422,
  // The balance is real but some of it is from a deposit shallower than
  // `CONFIRMATION_DEPTH`. 409 and retryable: waiting is all it takes, so this carries
  // `retry_after_seconds` and `payout_below_network_fee` does not.
  payout_funds_not_final: 409,
  asset_unsupported: 422,
  topup_intent_expired: 409,
  topup_intent_already_settled: 409,
  // §9 — chain and settlement
  authorization_invalid: 422,
  authorization_replayed: 409,
  transaction_reverted: 409,
  chain_unavailable: 503,
  seal_not_written: 409,
  receipt_not_sealable: 409,
  // §10 — system
  internal_error: 500,
  not_implemented: 501,
  dependency_unavailable: 503,
} as const;

export type SettlementErrorCode = keyof typeof SETTLEMENT_ERROR_STATUS;

export type ErrorDetails = Record<string, unknown> | null;

/**
 * What the error middleware needs and nothing more.
 *
 * `details` amounts are integer micro-credits with a `_uc` suffix, per §1. The
 * constructor does not validate that; `money.ts` does, at the edge, before any of this
 * is reachable.
 */
export class SettlementError extends Error {
  readonly code: SettlementErrorCode;
  readonly status: number;
  readonly details: ErrorDetails;
  readonly retryAfterSeconds: number | null;

  constructor(
    code: SettlementErrorCode,
    message: string,
    details: ErrorDetails = null,
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'SettlementError';
    this.code = code;
    this.status = SETTLEMENT_ERROR_STATUS[code];
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isSettlementError(value: unknown): value is SettlementError {
  return value instanceof SettlementError;
}

export function settlementError(
  code: SettlementErrorCode,
  message: string,
  details: ErrorDetails = null,
  retryAfterSeconds: number | null = null,
): SettlementError {
  return new SettlementError(code, message, details, retryAfterSeconds);
}

/* ------------------------------------------------------------------ factories */

/**
 * `spec/errors.md` §4: the only multi-problem code. One field per problem, each with a
 * path and a code from the document's fixed set.
 */
export type FieldProblem = {
  path: string;
  code:
    | 'required'
    | 'unknown_field'
    | 'wrong_type'
    | 'malformed'
    | 'too_short'
    | 'too_long'
    | 'below_minimum'
    | 'above_maximum'
    | 'not_an_integer'
    | 'not_in_enum'
    | 'not_unique';
  message: string;
} & Record<string, unknown>;

export function validationFailed(fields: FieldProblem[]): SettlementError {
  return settlementError(
    'validation_failed',
    fields.length === 1
      ? `Check the ${fields[0]!.path} field and try again.`
      : `Check ${fields.length} fields and try again.`,
    { fields },
  );
}

export function notFound(): SettlementError {
  // §4: never distinguish "no such resource" from "not yours".
  return settlementError('not_found', 'We could not find that.');
}

export function notAnInteger(path: string): SettlementError {
  return validationFailed([
    { path, code: 'not_an_integer', message: `${path} must be a whole number.` },
  ]);
}

/**
 * `spec/errors.md` §10: no `details`. Log the detail, return the request id.
 *
 * The factory takes no details argument, so a caller cannot break the rule. It is for
 * states that should be unreachable, such as a row that violates its own `CHECK`
 * constraints before it is written. The correct answer there is a 500 and a page, not a
 * business error that tells a client to change their request.
 */
export function internalError(): SettlementError {
  return settlementError('internal_error', 'Something went wrong on our side.');
}

/**
 * The asset the caller asked for is not one WATT settles in.
 *
 * The message does not echo what they sent. `message` is rendered to a user verbatim
 * (`spec/errors.md` §1), and an unvalidated string from a request body must never reach
 * it.
 */
export function assetUnsupported(): SettlementError {
  return settlementError('asset_unsupported', 'We settle in USDG and ETH only.', {
    supported: ['USDG', 'ETH'],
  });
}
