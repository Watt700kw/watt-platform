/**
 * The error taxonomy, as one module with one type and one factory per code.
 *
 * `spec/errors.md` §12 requires four properties:
 *
 *   1. one `WattError` type and one factory per code; nothing throws a bare `Error`
 *      across a route boundary;
 *   2. unknown throws become `internal_error`, logged with the `request_id`, with the
 *      cause never serialised into the body;
 *   3. `X-Request-Id` on every response, 2xx included;
 *   4. a table-driven test asserting that every code in the document has the status the
 *      document's second column gives it.
 *
 * `errors.test.ts` does (4) by reading `spec/errors.md` rather than by repeating it, so
 * a code added to the document and not to this file fails CI, and so does a status that
 * disagrees. It also checks the Ledger column of §2, the money guarantee each code makes.
 *
 * This module lives in `src/api` because it is the error middleware's module and the
 * status codes are an HTTP concern. `src/ledger` imports it, which is the one direction
 * the dependency can run: the ledger raises `insufficient_balance` and
 * `spend_cap_exceeded` by name, and those names are defined here.
 */

/**
 * What the ledger did, for every code. `spec/errors.md` §2.
 *
 * - `none` — zero postings were written; the balance is byte-identical to before.
 * - `charged` — a charge was committed and stands.
 * - `reversed` — a charge was committed and a matching refund was committed.
 * - `unspecified` — only `internal_error`, which says nothing about the ledger because
 *   the guarantee that holds there is structural: every money write is one transaction,
 *   so a 500 leaves the ledger fully applied or not applied, never half.
 */
export type LedgerGuarantee = 'none' | 'charged' | 'reversed' | 'unspecified';

type Spec = { readonly status: number; readonly ledger: LedgerGuarantee };

const n = (status: number): Spec => ({ status, ledger: 'none' });

/**
 * Every code in the product, with its fixed status and its money guarantee.
 *
 * Additive-only. `spec/errors.md` §12.5: removing or renumbering one is a breaking
 * change to every client.
 */
export const ERROR_SPECS = {
  // §3 Authentication and identity
  unauthenticated: n(401),
  session_expired: n(401),
  session_revoked: n(401),
  invalid_signature: n(401),
  nonce_unknown: n(401),
  nonce_expired: n(401),
  nonce_already_used: n(409),
  api_key_invalid: n(401),
  api_key_disabled: n(403),
  api_key_scope_insufficient: n(403),
  // §3: a key cannot reach this operation at any scope. Distinct from the line above
  // because the two imply different remedies: "grant that scope" versus "stop".
  session_required: n(403),
  wallet_frozen: n(403),
  wallet_sanctioned: n(403),
  forbidden: n(403),

  // §4 Request shape
  bad_request: n(400),
  validation_failed: n(422),
  unsupported_media_type: n(415),
  not_found: n(404),
  method_not_allowed: n(405),
  conflict: n(409),
  precondition_failed: n(412),
  payload_too_large: n(413),

  // §5 Idempotency
  idempotency_key_required: n(400),
  idempotency_key_malformed: n(400),
  idempotency_key_reuse: n(409),
  idempotency_request_in_flight: n(409),

  // §6 Money
  insufficient_balance: n(402),
  /**
   * 402, never 429. §11: "A cap is money, not traffic." An agent must be able to tell
   * "I am out of budget, stop" from "slow down and retry", because a 429 makes a
   * well-behaved agent retry until its cap resets.
   */
  spend_cap_exceeded: n(402),
  amount_below_minimum: n(422),
  amount_above_maximum: n(422),
  payment_required: n(402),
  payment_invalid: n(402),
  payment_already_used: n(409),
  payout_blocked_machine_running: n(409),
  payout_exceeds_refundable: n(422),
  /**
   * §9.1: "a payout that nets to zero or less is refused". Distinct from
   * `payout_exceeds_refundable`: the wallet may hold the amount, but the network fee
   * would consume it.
   */
  payout_below_network_fee: n(422),
  /**
   * The balance is there and some of it is not final yet. §9.1 keeps this distinct from
   * `payout_exceeds_refundable`: nothing is wrong with the request, the chain has not
   * caught up, and retrying succeeds once it has. It is the one payout refusal that
   * carries `retry_after_seconds`.
   */
  payout_funds_not_final: n(409),
  payout_asset_unavailable: n(409),
  payout_already_in_flight: n(409),
  asset_unsupported: n(422),
  topup_intent_expired: n(409),
  topup_intent_already_settled: n(409),
  ledger_entry_immutable: n(409),

  // §7 Machines
  machine_class_unknown: n(404),
  machine_unavailable: n(409),
  machine_auto_no_fit: n(409),
  instance_start_failed: n(409),
  instance_limit_reached: n(409),
  instance_not_running: n(409),
  instance_access_not_ready: n(409),
  ssh_key_required: n(422),
  ssh_key_limit_reached: n(409),
  ssh_key_invalid: n(422),
  ssh_key_duplicate: n(409),
  provider_unavailable: n(503),

  // §8 Outputs
  model_unknown: n(404),
  model_unavailable: n(503),
  prompt_too_long: n(422),
  prompt_empty: n(422),
  prompt_rejected: n(422),
  output_blocked: { status: 451, ledger: 'reversed' },
  output_failed: { status: 502, ledger: 'reversed' },
  output_not_ready: { status: 409, ledger: 'charged' },
  output_expired: { status: 410, ledger: 'charged' },
  output_unit_count_invalid: n(422),
  output_params_invalid: n(422),

  // §9 Chain and settlement
  authorization_invalid: n(422),
  authorization_replayed: n(409),
  // There is no `confirmation_pending`. `spec/errors.md` §9: "waiting for depth is not
  // a failure — it is a state, and it is readable". A client polls `confirmations` on
  // the topup.
  transaction_reverted: n(409),
  chain_unavailable: n(503),
  seal_not_written: n(409),
  receipt_not_sealable: n(409),

  // §10 Rate limiting, abuse and system
  rate_limited: n(429),
  concurrency_limited: n(429),
  abuse_detected: n(403),
  terms_violation: n(403),
  internal_error: { status: 500, ledger: 'unspecified' },
  service_unavailable: n(503),
  dependency_unavailable: n(503),
  not_implemented: n(501),

  // §13 Community hosts. Every one is `none`: a host is refused before anything moves.
  host_token_invalid: n(401),
  /** Distinct from invalid for `api_key_disabled`'s reason: "wrong token" and "the host
   * pulled it" need different remedies. */
  host_token_revoked: n(403),
  host_suspended: n(403),
  host_machine_unregistered: n(409),
  host_agent_outdated: n(409),
  host_machine_busy: n(409),
  host_seq_stale: n(409),
  host_requirements_unmet: n(422),
  host_payout_below_minimum: n(422),
  host_payout_exceeds_payable: n(422),
  host_payout_in_flight: n(409),
  community_invite_required: n(403),
  community_notice_required: n(422),
  /** About money, so 402 (§11): granted credit cannot pay a host. */
  promotional_credit_not_accepted: n(402),
} as const satisfies Record<string, Spec>;

export type ErrorCode = keyof typeof ERROR_SPECS;

export const ERROR_CODES = Object.keys(ERROR_SPECS) as ErrorCode[];

export function statusFor(code: ErrorCode): number {
  return ERROR_SPECS[code].status;
}

export function ledgerGuaranteeFor(code: ErrorCode): LedgerGuarantee {
  return ERROR_SPECS[code].ledger;
}

/** The field codes `validation_failed` may use. §4, fixed set. */
export const FIELD_CODES = [
  'required',
  'unknown_field',
  'wrong_type',
  'malformed',
  'too_short',
  'too_long',
  'below_minimum',
  'above_maximum',
  'not_an_integer',
  'not_in_enum',
  'not_unique',
] as const;

export type FieldCode = (typeof FIELD_CODES)[number];

/** One entry in `details.fields`. The only multi-problem report in the product. */
export type FieldProblem = {
  path: string;
  code: FieldCode;
  message: string;
} & Record<string, unknown>;

export type ErrorDetails = Record<string, unknown> | null;

export type WattErrorOptions = {
  readonly details?: ErrorDetails;
  /** Non-null only when retrying can succeed. Mirrors the `Retry-After` header. */
  readonly retryAfterSeconds?: number | null;
  readonly docs?: string | null;
  /** Logged, never serialised into the body. §1.1 rule 4: the message never leaks. */
  readonly cause?: unknown;
};

/** §1: the message is ≤ 240 characters, because it is rendered to a user verbatim. */
const MAX_MESSAGE_CHARS = 240;

/**
 * The one error type that crosses a route boundary.
 *
 * It carries the code (which drives client behaviour), the message (which drives
 * display), and nothing a client could mistake for an internal detail. `cause` is kept
 * for the log and is never serialised (§1.1 rule 4 and §12.2).
 */
export class WattError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly ledger: LedgerGuarantee;
  readonly details: ErrorDetails;
  readonly retryAfterSeconds: number | null;
  readonly docs: string | null;
  override readonly cause: unknown;

  constructor(code: ErrorCode, message: string, options: WattErrorOptions = {}) {
    super(message);
    this.name = 'WattError';
    this.code = code;
    const spec = ERROR_SPECS[code];
    this.status = spec.status;
    this.ledger = spec.ledger;
    this.details = options.details ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.docs = options.docs ?? `https://watt.locker/docs/errors#${code}`;
    this.cause = options.cause;
  }

  /**
   * The wire body, per §1.
   *
   * `internal_error` carries no details (§1.1 rule 5). That is enforced here rather
   * than at each call site, so a cause passed as details cannot leak a stack trace.
   */
  toBody(requestId: string): {
    error: {
      code: ErrorCode;
      message: string;
      details: ErrorDetails;
      request_id: string;
      retry_after_seconds: number | null;
      docs: string | null;
    };
  } {
    return {
      error: {
        code: this.code,
        message: this.message.slice(0, MAX_MESSAGE_CHARS),
        details: this.code === 'internal_error' ? null : this.details,
        request_id: requestId,
        retry_after_seconds: this.retryAfterSeconds,
        docs: this.docs,
      },
    };
  }
}

export function isWattError(error: unknown): error is WattError {
  return error instanceof WattError;
}

/**
 * One factory per code, with the status already attached.
 *
 * Generated from `ERROR_SPECS` rather than written out per code, which makes it
 * exhaustive by construction: a code in the table always has a factory, and a factory
 * never exists for a code the table does not define.
 *
 *     throw errors.not_found('No such key.');
 *     throw errors.rate_limited('Too many requests.', { details: {...}, retryAfterSeconds: 12 });
 */
export type ErrorFactory = (message: string, options?: WattErrorOptions) => WattError;

export const errors: Record<ErrorCode, ErrorFactory> = Object.fromEntries(
  ERROR_CODES.map((code) => [
    code,
    (message: string, options: WattErrorOptions = {}) => new WattError(code, message, options),
  ]),
) as Record<ErrorCode, ErrorFactory>;

/* ---------------------------------------------------------------------------
 * The codes whose `details` shape is fixed get a real constructor.
 *
 * A client switching on a code such as `insufficient_balance` relies on the fields the
 * document promises for it, and a factory taking `Record<string, unknown>` can be
 * called without them.
 * ------------------------------------------------------------------------ */

/** §6. The balance is reported with the four figures a client needs to explain itself. */
export function insufficientBalance(args: {
  balanceUc: number;
  heldUc: number;
  requiredUc: number;
}): WattError {
  const availableUc = args.balanceUc - args.heldUc;
  return new WattError(
    'insufficient_balance',
    `Your balance is ${formatForMessage(availableUc)} and this costs ${formatForMessage(args.requiredUc)}.`,
    {
      details: {
        balance_uc: args.balanceUc,
        held_uc: args.heldUc,
        available_uc: availableUc,
        required_uc: args.requiredUc,
      },
    },
  );
}

/**
 * §6. The status is 402, never 429.
 *
 * `remaining_uc` is `daily_cap_uc − spent_today_uc`, and `resets_at` is the next UTC
 * midnight, because caps reset on the UTC day everywhere.
 */
export function spendCapExceeded(args: {
  apiKeyId: string;
  dailyCapUc: number;
  spentTodayUc: number;
  requestedUc: number;
  resetsAt: string;
}): WattError {
  const remainingUc = args.dailyCapUc - args.spentTodayUc;
  return new WattError(
    'spend_cap_exceeded',
    `This key has ${formatForMessage(remainingUc)} of today's budget left and this costs ` +
      `${formatForMessage(args.requestedUc)}. Your balance comes back, the day's budget does not.`,
    {
      details: {
        api_key_id: args.apiKeyId,
        daily_cap_uc: args.dailyCapUc,
        spent_today_uc: args.spentTodayUc,
        requested_uc: args.requestedUc,
        remaining_uc: remainingUc,
        resets_at: args.resetsAt,
      },
      // Null: a cap does not clear by waiting a moment, and a Retry-After here would
      // tell a client to retry when it should stop.
      retryAfterSeconds: null,
    },
  );
}

/** §4. The only code that may list more than one problem. */
export function validationFailed(fields: readonly FieldProblem[], message?: string): WattError {
  if (fields.length === 0) {
    throw new Error('validationFailed needs at least one field problem');
  }
  const first = fields[0]!;
  return new WattError(
    'validation_failed',
    message ??
      (fields.length === 1
        ? `${first.path}: ${first.message}`
        : `${fields.length} fields are wrong, starting with ${first.path}.`),
    { details: { fields: fields.map((field) => ({ ...field })) } },
  );
}

/** §4, the single-field case, which is most of them. */
export function fieldInvalid(
  path: string,
  code: FieldCode,
  message: string,
  extra: Record<string, unknown> = {},
): WattError {
  return validationFailed([{ path, code, message, ...extra }]);
}

/**
 * §4. `not_an_integer` exists because money is integers.
 *
 * The request-edge walk in `spec/ledger.md` §2.1 raises this, and it is the only thing
 * standing between `"amount_uc": 2.5` and a user charged three micro-credits for two
 * and a half — §2.2 measured that a `bigint` column rounds it rather than refusing it.
 */
export function notAnInteger(path: string): WattError {
  return fieldInvalid(path, 'not_an_integer', 'must be an integer, not a decimal');
}

/** §3. Distinct from `api_key_invalid` so an operator can tell wrong from switched off. */
export function apiKeyDisabled(disabledAt: string): WattError {
  return new WattError(
    'api_key_disabled',
    'This key has been switched off by its owner. Only the owning wallet can switch it back on.',
    { details: { disabled_at: disabledAt } },
  );
}

/** §3. Says what was needed and what was granted, so a caller can fix its own request. */
export function scopeInsufficient(requiredScope: string, grantedScopes: readonly string[]): WattError {
  return new WattError(
    'api_key_scope_insufficient',
    `This key does not have the ${requiredScope} scope.`,
    { details: { required_scope: requiredScope, granted_scopes: [...grantedScopes] } },
  );
}

/**
 * An operation `openapi.yaml` declares `sessionAuth` only, called with an API key.
 *
 * Twelve operations are in that set, and no key at any scope reaches any of them.
 *
 * This is not `scopeInsufficient`. That code means "grant that scope", and here it would
 * name a scope §2.4 forbids any key from holding. Two codes differ by the remedy they
 * imply: `api_key_scope_insufficient` means a scope can be granted; this means no scope
 * exists.
 *
 * It is not `forbidden` either, whose §3 definition is "authenticated, authorised
 * credential type, but not the owner of this resource". An API key is not an authorised
 * credential type here.
 *
 * `details` carries `required_credential` and nothing else. It carries no scope list,
 * because a list of scopes next to a 403 invites the reader to ask which one is missing,
 * and none is. A key cannot hold a forbidden scope in any case: `assertScopes` refuses
 * it at creation.
 */
export function sessionRequired(operation: string): WattError {
  return new WattError(
    'session_required',
    `${operation} needs a signed-in session. No API key scope grants it.`,
    { details: { required_credential: 'session' } },
  );
}

/** §5. The stored response is not returned: reusing a key for other work is a bug. */
export function idempotencyKeyReuse(firstSeenAt: string, originalRequestDigest: string): WattError {
  return new WattError(
    'idempotency_key_reuse',
    'This idempotency key was already used for a different request. Use a new key for new work.',
    {
      details: {
        first_seen_at: firstSeenAt,
        original_request_digest: `sha256:${originalRequestDigest}`,
      },
    },
  );
}

/** §5. Same key, same request, first attempt still running. Retry. */
export function idempotencyInFlight(): WattError {
  return new WattError(
    'idempotency_request_in_flight',
    'An identical request is still running. Retry in a moment with the same key.',
    { details: { retry_after_seconds: 2 }, retryAfterSeconds: 2 },
  );
}

/** §3. All mutating calls fail; reads of own data still work. */
export function walletFrozen(frozenAt: string): WattError {
  return new WattError('wallet_frozen', 'This wallet is frozen. Contact abuse@watt.locker.', {
    details: { frozen_at: frozenAt, contact: 'abuse@watt.locker' },
  });
}

export function walletSanctioned(): WattError {
  return new WattError(
    'wallet_sanctioned',
    'This wallet cannot be used for deposits or payouts. Contact abuse@watt.locker.',
  );
}

/**
 * §10. Carries no details, ever, and never the cause.
 *
 * The cause rides along on the error object for the log and is dropped by `toBody`.
 */
export function internalError(cause?: unknown): WattError {
  return new WattError('internal_error', 'Something went wrong on our side.', { cause });
}

/** §10. Rate limiting is traffic, which is why it is the one that carries Retry-After. */
export function rateLimited(args: {
  scope: 'wallet' | 'api_key' | 'ip' | 'x402_payer';
  limit: number;
  windowSeconds: number;
  retryAfterSeconds: number;
}): WattError {
  return new WattError('rate_limited', 'Too many requests. Slow down and retry.', {
    details: {
      scope: args.scope,
      limit: args.limit,
      window_seconds: args.windowSeconds,
      retry_after_seconds: args.retryAfterSeconds,
    },
    retryAfterSeconds: args.retryAfterSeconds,
  });
}

/** §13, reserved for bookings: `source: 'booking'` until the booking market ships. */
export function notImplemented(what: string): WattError {
  return new WattError('not_implemented', `${what} is not available yet.`);
}

/**
 * Amounts inside a `message`, for a human to read.
 *
 * This is not `formatUc` from the ledger: `spec/ledger.md` §12 puts display formatting
 * outside the money directories so the float ban is not weakened by it, and the error
 * middleware is outside. It truncates, because a message must never show a user more
 * money than they have.
 */
function formatForMessage(uc: number): string {
  const sign = uc < 0 ? '-' : '';
  const abs = Math.abs(uc);
  const whole = Math.floor(abs / 1000000);
  const frac = String(abs % 1000000).padStart(6, '0').slice(0, 4);
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${grouped}.${frac}`;
}
