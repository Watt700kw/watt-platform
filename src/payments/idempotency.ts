/**
 * `spec/ledger.md` §6, at the handler boundary.
 *
 * Two mutating endpoints here (creating a top-up intent and submitting an
 * authorisation) change state without calling the ledger, so `charge()`'s own
 * idempotency does not cover them. A client that retries a submit after a timeout must
 * not relay a second authorisation.
 *
 * A replay of a stored error returns that error. "Replays return the first result
 * byte-for-byte" has no exception for error results (§6.3). If the first attempt was
 * `409 topup_intent_expired`, so is the replay.
 *
 * The exception: a response with status `>= 500` is not stored. A 500 is the absence of
 * a result, and a client retrying after one must get a real attempt. `503` and `429`
 * are likewise not stored.
 */

import { createHash } from 'node:crypto';

import { settlementError } from './errors.ts';
import type { IdempotencyPort, StoredResponse } from './ports.ts';

/** `spec/errors.md` §5. */
const KEY_SHAPE = /^[A-Za-z0-9_.:-]{8,255}$/;

/** Retry window on an in-flight duplicate, from the document's `details`. */
export const IN_FLIGHT_RETRY_AFTER_SECONDS = 2;

/** Headers a replay reproduces. `spec/ledger.md` §6.4. */
export const REPLAYED_HEADERS = ['Content-Type', 'Location', 'ETag'] as const;

export type HandlerResult = {
  status: number;
  value: unknown;
  headers?: Record<string, string>;
};

export type WireResponse = StoredResponse & { replay: boolean };

export function assertIdempotencyKey(key: unknown): string {
  if (key === undefined || key === null || key === '') {
    throw settlementError('idempotency_key_required', 'This call needs an Idempotency-Key header.', {
      header: 'Idempotency-Key',
    });
  }
  if (typeof key !== 'string' || !KEY_SHAPE.test(key)) {
    throw settlementError(
      'idempotency_key_malformed',
      'That Idempotency-Key is not in a shape we accept.',
    );
  }
  return key;
}

/**
 * Canonical JSON for the request digest: keys sorted, no insignificant whitespace.
 *
 * Sorted here and not in a receipt line, which uses a fixed order. This digest only has
 * to be stable, and a sort is the cheapest stable order for a body of unknown shape. A
 * receipt line's order is fixed because a standalone verifier has to reproduce it
 * without a canonicaliser.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** `(wallet_id, method, path)` — §6.1. An x402 caller with no wallet is scoped by payer. */
export function idempotencyScope(args: {
  walletId: string | null;
  payerAddress?: string | null;
  method: string;
  path: string;
}): string {
  const subject = args.walletId ?? `payer:${(args.payerAddress ?? '').toLowerCase()}`;
  return `${subject}|${args.method.toUpperCase()}|${args.path}`;
}

/** Method, path, sorted query, canonical body. SHA-256, prefixed as the document prints it. */
export function canonicalRequestDigest(args: {
  method: string;
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
}): string {
  const query = Object.entries(args.query ?? {})
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const material = [args.method.toUpperCase(), args.path, query, canonicalJson(args.body ?? null)].join(
    '\n',
  );
  return `sha256:${createHash('sha256').update(material, 'utf8').digest('hex')}`;
}

function serialise(result: HandlerResult): StoredResponse {
  return {
    status: result.status,
    body: JSON.stringify(result.value),
    headers: { 'Content-Type': 'application/json', ...(result.headers ?? {}) },
  };
}

/**
 * `spec/errors.md` §1: every non-2xx body is this envelope and there is no second error
 * shape anywhere in the product.
 *
 * `request_id` is the caller's, filled in by the error middleware. A replayed error
 * body carries the original request's id and the `X-Request-Id` header carries the
 * current one; §6.4 says they differ on purpose.
 */
export function errorBody(
  error: { code: string; message: string; details: unknown; retryAfterSeconds: number | null },
  requestId: string,
): Record<string, unknown> {
  return {
    error: {
      code: error.code,
      message: error.message,
      details: error.details ?? null,
      request_id: requestId,
      retry_after_seconds: error.retryAfterSeconds,
      docs: `https://watt.locker/docs/errors#${error.code}`,
    },
  };
}

export type IdempotentCallArgs = {
  port: IdempotencyPort;
  key: unknown;
  scope: string;
  digest: string;
  nowIso: string;
  requestId: string;
};

/**
 * Run `work` at most once per `(key, scope)`, storing its response for replay.
 *
 * The in-flight record is inserted before `work` runs, so a concurrent duplicate sees
 * `in_flight` and is told to retry instead of doing the work twice. On a 5xx the record
 * is abandoned, so the retry is a real attempt.
 */
export async function idempotentCall(
  args: IdempotentCallArgs,
  work: () => Promise<HandlerResult>,
): Promise<WireResponse> {
  const key = assertIdempotencyKey(args.key);
  const outcome = await args.port.begin({
    key,
    scope: args.scope,
    digest: args.digest,
    nowIso: args.nowIso,
  });

  if (outcome.state === 'completed') {
    return { ...outcome.response, replay: true };
  }
  if (outcome.state === 'in_flight') {
    throw settlementError(
      'idempotency_request_in_flight',
      'That request is still running. Try the same key again in a moment.',
      { retry_after_seconds: IN_FLIGHT_RETRY_AFTER_SECONDS },
      IN_FLIGHT_RETRY_AFTER_SECONDS,
    );
  }
  if (outcome.state === 'conflict') {
    // §5: the stored response is not returned. Reusing a key for different work is a
    // client bug and is surfaced as one.
    throw settlementError(
      'idempotency_key_reuse',
      'That Idempotency-Key was used for a different request.',
      { first_seen_at: outcome.firstSeenAt, original_request_digest: outcome.originalRequestDigest },
    );
  }

  let response: StoredResponse;
  try {
    response = serialise(await work());
  } catch (error: unknown) {
    const carried = carriedError(error);
    if (carried === null || !isStorableStatus(carried.status)) {
      // Not a result. Let the client retry into a real attempt.
      await args.port.abandon({ key, scope: args.scope });
      throw error;
    }
    response = {
      status: carried.status,
      body: JSON.stringify(errorBody(carried, args.requestId)),
      headers: { 'Content-Type': 'application/json' },
    };
    await args.port.complete({ key, scope: args.scope, response });
    throw error;
  }

  if (!isStorableStatus(response.status)) {
    await args.port.abandon({ key, scope: args.scope });
    return { ...response, replay: false };
  }
  await args.port.complete({ key, scope: args.scope, response });
  return { ...response, replay: false };
}

/**
 * Whether §6.3 lets this status be stored for replay.
 *
 * `>= 500` is the document's rule. `429` and `503` are named alongside it for the same
 * reason: both mean "ask again", and a stored "ask again" would be handed back on every
 * retry with that key, so the request could never be attempted.
 */
export function isStorableStatus(status: number): boolean {
  return status < 500 && status !== 429;
}

type CarriedError = {
  status: number;
  code: string;
  message: string;
  details: unknown;
  retryAfterSeconds: number | null;
};

/** An error that carries a response, as opposed to an unhandled throw. */
function carriedError(error: unknown): CarriedError | null {
  if (typeof error !== 'object' || error === null) return null;
  const e = error as Record<string, unknown>;
  if (typeof e['status'] !== 'number' || typeof e['code'] !== 'string') return null;
  return {
    status: e['status'],
    code: e['code'],
    message: typeof e['message'] === 'string' ? e['message'] : '',
    details: e['details'] ?? null,
    retryAfterSeconds: typeof e['retryAfterSeconds'] === 'number' ? e['retryAfterSeconds'] : null,
  };
}
