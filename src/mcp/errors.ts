/**
 * The error surface the agent layer presents.
 *
 * This module has two jobs.
 *
 * First, it parses the WATT error envelope (`spec/errors.md` §1) off an HTTP response
 * into something a tool handler can switch on. The product has one envelope, so there is
 * one parser.
 *
 * Second, it tells an agent whether a retry can succeed. That is decided by table, not by
 * heuristic:
 *
 * - `spend_cap_exceeded` is 402 and is never retryable. An agent has to tell "I am out of
 *   budget, stop" from "slow down and retry". Returning 429, or marking a 402 as
 *   retryable, makes a well-behaved agent retry until its cap resets at midnight.
 *   `spec/errors.md` §11 fixes the status, and `errors.test.ts` asserts it against the
 *   spec file.
 * - A retry with the same idempotency key is a fresh attempt only for the statuses the
 *   spec excludes from the idempotency record: `>= 500`, and `429` (`spec/ledger.md`
 *   §6.3). For every other status the stored response comes back byte-for-byte, so
 *   retrying with the same key cannot change the answer.
 */

/** `details` on the envelope: free-form per code, with the shapes fixed in `errors.md`. */
export type ErrorDetails = Record<string, unknown> | null;

/** The envelope from `spec/errors.md` §1, as it arrives over the wire. */
export type WattErrorBody = {
  error: {
    code: string;
    message: string;
    details?: ErrorDetails;
    request_id?: string;
    retry_after_seconds?: number | null;
    docs?: string | null;
  };
};

/**
 * How an agent should treat a failure.
 *
 * When `sameIdempotencyKey` is false, retrying with the key that produced this error
 * returns this error again from the idempotency record, without doing any work.
 */
export type RetryAdvice = {
  retryable: boolean;
  afterSeconds: number | null;
  sameIdempotencyKey: boolean;
  /** Plain language for the agent. */
  reason: string;
};

/**
 * Where a failure came from.
 *
 * `api` is the server's answer. `gateway` is this process refusing before it called: a
 * pre-flight cap check, a model that is not in the registry, an x402 challenge priced
 * above the caller's ceiling. A `gateway` failure has charged nothing, because no request
 * was sent.
 */
export type ErrorOrigin = 'api' | 'gateway';

export class WattError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: ErrorDetails;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly docs: string | null;
  readonly origin: ErrorOrigin;

  constructor(init: {
    code: string;
    message: string;
    status: number;
    details?: ErrorDetails;
    requestId?: string | null;
    retryAfterSeconds?: number | null;
    docs?: string | null;
    origin?: ErrorOrigin;
  }) {
    super(init.message);
    this.name = 'WattError';
    this.code = init.code;
    this.status = init.status;
    this.details = init.details ?? null;
    this.requestId = init.requestId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
    this.docs = init.docs ?? null;
    this.origin = init.origin ?? 'api';
  }

  get retry(): RetryAdvice {
    return retryAdvice(this.status, this.code, this.retryAfterSeconds);
  }

  /** The envelope again, so a tool result can hand an agent exactly what the API said. */
  toBody(): WattErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
        ...(this.requestId === null ? {} : { request_id: this.requestId }),
        retry_after_seconds: this.retryAfterSeconds,
        docs: this.docs,
      },
    };
  }
}

/**
 * The statuses this layer emits itself, for the codes it can raise without asking the
 * server. It is a short list rather than a copy of the whole taxonomy, which would drift.
 * `errors.test.ts` reads `spec/errors.md` and asserts that every entry below matches the
 * status in the spec's tables, so a change there fails this build.
 */
export const LOCAL_ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({
  unauthenticated: 401,
  api_key_disabled: 403,
  api_key_scope_insufficient: 403,
  // `session_required` is absent because nothing in this layer can raise it: there is no
  // `keys:write` tool and no `payouts:write` tool (rule 3 in `src/mcp/README.md`). It is
  // in `LEDGER_EFFECT` below, because that table covers codes the server returns.
  forbidden: 403,
  bad_request: 400,
  validation_failed: 422,
  not_found: 404,
  idempotency_key_required: 400,
  idempotency_key_malformed: 400,
  insufficient_balance: 402,
  spend_cap_exceeded: 402,
  payment_required: 402,
  payment_invalid: 402,
  model_unknown: 404,
  model_unavailable: 503,
  prompt_too_long: 422,
  prompt_empty: 422,
  output_unit_count_invalid: 422,
  output_params_invalid: 422,
  machine_class_unknown: 404,
  machine_unavailable: 409,
  machine_auto_no_fit: 409,
  instance_not_running: 409,
  instance_access_not_ready: 409,
  ssh_key_required: 422,
  ssh_key_invalid: 422,
  ssh_key_limit_reached: 409,
  ssh_key_duplicate: 409,
  rate_limited: 429,
  internal_error: 500,
  not_implemented: 501,
  dependency_unavailable: 503,
});

/**
 * What the ledger did, per code.
 *
 * This is the money guarantee table of `spec/errors.md` §2. It has three values:
 *
 * - `none`: zero postings were written and the balance is identical to before the call.
 *   The check ran inside the `charge()` transaction before any posting, or the whole
 *   transaction rolled back. This is not a charge followed by a refund.
 * - `reversed`: a charge was committed and a matching refund was committed. The net to
 *   the user is zero. The provider cost stays and appears in the public books.
 * - `charged`: a charge stands and something after it failed. The work happened.
 *
 * `unknown` is this layer's fourth value, for `internal_error`. A 500 says nothing about
 * the ledger per code. The guarantee there is structural: every money write is one
 * transaction, so a 500 leaves the ledger fully applied or not applied at all.
 * `retryAdvice` therefore tells the agent to retry with the same key.
 *
 * Every error result states whether the caller was charged. `errors.test.ts` checks this
 * table against the Ledger column of `spec/errors.md`, so a change there fails this
 * build.
 */
export type LedgerEffect = 'none' | 'charged' | 'reversed' | 'unknown';

export const LEDGER_EFFECT: Readonly<Record<string, LedgerEffect>> = Object.freeze({
  // Money: the cap, the balance, a machine that did not start, and an output that failed.
  spend_cap_exceeded: 'none',
  insufficient_balance: 'none',
  instance_start_failed: 'none',
  output_failed: 'reversed',
  output_blocked: 'reversed',

  // The rest of what this layer can surface.
  payment_required: 'none',
  payment_invalid: 'none',
  payment_already_used: 'none',
  prompt_rejected: 'none',
  prompt_too_long: 'none',
  prompt_empty: 'none',
  output_unit_count_invalid: 'none',
  output_params_invalid: 'none',
  output_not_ready: 'charged',
  output_expired: 'charged',
  model_unknown: 'none',
  model_unavailable: 'none',
  machine_class_unknown: 'none',
  machine_unavailable: 'none',
  machine_auto_no_fit: 'none',
  instance_limit_reached: 'none',
  instance_not_running: 'none',
  instance_access_not_ready: 'none',
  ssh_key_required: 'none',
  ssh_key_invalid: 'none',
  ssh_key_limit_reached: 'none',
  ssh_key_duplicate: 'none',
  unauthenticated: 'none',
  api_key_invalid: 'none',
  api_key_disabled: 'none',
  api_key_scope_insufficient: 'none',
  session_required: 'none',
  wallet_frozen: 'none',
  wallet_sanctioned: 'none',
  forbidden: 'none',
  bad_request: 'none',
  validation_failed: 'none',
  not_found: 'none',
  idempotency_key_required: 'none',
  idempotency_key_malformed: 'none',
  idempotency_key_reuse: 'none',
  idempotency_request_in_flight: 'none',
  rate_limited: 'none',
  concurrency_limited: 'none',
  abuse_detected: 'none',
  terms_violation: 'none',
  service_unavailable: 'none',
  dependency_unavailable: 'none',
  provider_unavailable: 'none',
  not_implemented: 'none',
  internal_error: 'unknown',
});

/**
 * What a failure cost the caller, in micro-credits.
 *
 * `0` for `none` and for `reversed`: a reversed charge is net zero to the user. `null`
 * means this layer cannot say, and it reports that rather than guessing zero.
 *
 * A failure this layer raised itself is always `0`, whatever the code: no request was
 * sent, so nothing can have been charged.
 */
export function chargedUcFor(code: string, origin: ErrorOrigin): number | null {
  if (origin === 'gateway') return 0;
  const effect = LEDGER_EFFECT[code];
  if (effect === 'none' || effect === 'reversed') return 0;
  return null;
}

/**
 * Codes in `NEVER_RETRY` that need more specific advice.
 *
 * Membership of `NEVER_RETRY` otherwise yields "this will fail the same way until
 * something changes", which tells an agent to wait for the change. For these codes there
 * is no change to wait for. An agent told "not transient" tries variations, whereas an
 * agent told that a human has to act escalates.
 */
const NEVER_RETRY_REASON: Readonly<Record<string, string>> = Object.freeze({
  spend_cap_exceeded:
    'This key is out of budget for the UTC day and nothing was charged. Retrying cannot succeed before the cap resets; this is not a rate limit.',
  session_required:
    'No API key reaches this operation at any scope, so there is no scope to be granted and nothing to wait for. A human signed in with the wallet has to do it.',
});

/**
 * Codes that are never worth retrying, whatever the status looks like.
 *
 * These are money and policy codes. `spend_cap_exceeded` and `insufficient_balance` are
 * both `402`, both charged nothing, and both mean stop, not wait.
 */
const NEVER_RETRY: ReadonlySet<string> = new Set([
  'spend_cap_exceeded',
  'insufficient_balance',
  'payment_required',
  'payment_invalid',
  'payment_already_used',
  'amount_below_minimum',
  'amount_above_maximum',
  'unauthenticated',
  'session_expired',
  'session_revoked',
  'invalid_signature',
  'api_key_invalid',
  'api_key_disabled',
  'api_key_scope_insufficient',
  // No scope grants this one, and an agent only ever holds a key, so a retry always fails.
  'session_required',
  'wallet_frozen',
  'wallet_sanctioned',
  'forbidden',
  'abuse_detected',
  'terms_violation',
  'bad_request',
  'validation_failed',
  'unsupported_media_type',
  'payload_too_large',
  'method_not_allowed',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_malformed',
  'idempotency_key_reuse',
  'model_unknown',
  'machine_class_unknown',
  'prompt_rejected',
  'prompt_too_long',
  'prompt_empty',
  'output_blocked',
  'output_expired',
  'output_unit_count_invalid',
  'output_params_invalid',
  'ssh_key_required',
  'ssh_key_invalid',
  'ssh_key_duplicate',
  'ssh_key_limit_reached',
  'instance_limit_reached',
  'instance_start_failed',
  'machine_auto_no_fit',
  'not_implemented',
]);

/**
 * Codes that are worth retrying even though their status is not in the 5xx range.
 * `output_not_ready` is the most common: it means "poll again", not that the work failed.
 */
const ALWAYS_RETRY: ReadonlySet<string> = new Set([
  'rate_limited',
  'concurrency_limited',
  'idempotency_request_in_flight',
  'output_not_ready',
  'machine_unavailable',
  'instance_access_not_ready',
  'confirmation_pending',
  'provider_unavailable',
  'model_unavailable',
  'chain_unavailable',
  'service_unavailable',
  'dependency_unavailable',
  'internal_error',
  'output_failed',
]);

/**
 * Whether a retry carrying the original `Idempotency-Key` gets a real attempt.
 *
 * `spec/ledger.md` §6.3: a response with status `>= 500` is not stored, and `503` and
 * `429` are likewise not stored. Everything else is, errors included, and comes back
 * byte-for-byte. The same key is therefore useful only for those statuses.
 */
export function freshAttemptWithSameKey(status: number): boolean {
  return status >= 500 || status === 429;
}

export function retryAdvice(
  status: number,
  code: string,
  retryAfterSeconds: number | null = null,
): RetryAdvice {
  // `idempotency_request_in_flight` requires the same key: the first attempt is still
  // running and the key is how a caller joins it.
  if (code === 'idempotency_request_in_flight') {
    return {
      retryable: true,
      afterSeconds: retryAfterSeconds ?? 2,
      sameIdempotencyKey: true,
      reason: 'The first attempt with this key is still running. Retry with the same key.',
    };
  }

  if (NEVER_RETRY.has(code)) {
    return {
      retryable: false,
      afterSeconds: null,
      sameIdempotencyKey: false,
      reason:
        NEVER_RETRY_REASON[code] ?? 'This will fail the same way until something changes. Do not retry.',
    };
  }

  const retryable = ALWAYS_RETRY.has(code) || status >= 500 || status === 429;
  if (!retryable) {
    return {
      retryable: false,
      afterSeconds: null,
      sameIdempotencyKey: false,
      reason: 'Not a transient condition. Do not retry.',
    };
  }

  const same = freshAttemptWithSameKey(status);
  return {
    retryable: true,
    afterSeconds: retryAfterSeconds,
    sameIdempotencyKey: same,
    reason: same
      ? 'Transient. Retry with the same Idempotency-Key — this status is not stored, so you get a real attempt.'
      : 'Transient, but this status is stored against the key. Retry with a new Idempotency-Key, which makes a new billable attempt.',
  };
}

/** Raise a failure this layer decided on its own. Nothing was sent, so nothing was charged. */
export function gatewayError(
  code: keyof typeof LOCAL_ERROR_STATUS | string,
  message: string,
  details: ErrorDetails = null,
): WattError {
  const status = LOCAL_ERROR_STATUS[code];
  if (status === undefined) {
    throw new Error(
      `mcp: no status for code "${code}". Codes come from spec/errors.md and nowhere ` +
        `else; add it to LOCAL_ERROR_STATUS with the status the spec gives it.`,
    );
  }
  return new WattError({
    code,
    message,
    status,
    details,
    docs: `https://watt.locker/docs/errors#${code}`,
    origin: 'gateway',
  });
}

function pickRetryAfter(body: WattErrorBody | null, headers: Headers): number | null {
  const fromBody = body?.error?.retry_after_seconds;
  if (typeof fromBody === 'number' && Number.isInteger(fromBody)) return fromBody;
  const header = headers.get('retry-after');
  if (header === null) return null;
  // Integer seconds only. A `Retry-After` HTTP-date is legal HTTP, but the contract never
  // emits one, and parsing one would hand an agent a float.
  if (!/^\d+$/.test(header.trim())) return null;
  return Number.parseInt(header.trim(), 10);
}

/**
 * Turn a non-2xx response into a `WattError`.
 *
 * A body that is not the envelope becomes `internal_error` carrying the status. A second
 * error shape is a defect in the server, and guessing at its meaning would hide it.
 */
export function errorFromResponse(
  status: number,
  headers: Headers,
  text: string,
): WattError {
  let body: WattErrorBody | null = null;
  try {
    const parsed: unknown = text === '' ? null : JSON.parse(text);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as WattErrorBody).error?.code === 'string'
    ) {
      body = parsed as WattErrorBody;
    }
  } catch {
    body = null;
  }

  const requestId = headers.get('x-request-id');

  if (body === null) {
    return new WattError({
      code: 'internal_error',
      message: `The server answered ${status} with a body that is not the WATT error envelope.`,
      status,
      details: null,
      requestId,
      retryAfterSeconds: pickRetryAfter(null, headers),
      origin: 'api',
    });
  }

  return new WattError({
    code: body.error.code,
    message: body.error.message,
    status,
    details: body.error.details ?? null,
    requestId: body.error.request_id ?? requestId,
    retryAfterSeconds: pickRetryAfter(body, headers),
    docs: body.error.docs ?? null,
    origin: 'api',
  });
}

export function isWattError(value: unknown): value is WattError {
  return value instanceof WattError;
}
