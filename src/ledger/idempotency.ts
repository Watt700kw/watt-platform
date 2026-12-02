/**
 * Idempotency, from `spec/ledger.md` §6.
 *
 * Rule 3 of the six: "Every mutating call carries an idempotency key. A replay returns
 * the first response byte-for-byte."
 *
 * - §6.3: errors are replayed too. If the first attempt returned
 *   `402 insufficient_balance`, so does the replay. The exception is a status of 500 or
 *   above, and 429: those are not stored, because the client has not had a real attempt
 *   and its retry must get one.
 *
 * - §6.4: byte-for-byte means the stored bytes. On replay the server writes the stored
 *   string out unchanged rather than re-serialising an object, so the `request_id` inside
 *   a replayed error body is the original request's while the `X-Request-Id` header is
 *   the current one. Clients must not assert that the two match.
 */

import { createHash } from 'node:crypto';

import { IDEMPOTENCY_RETENTION_DAYS } from './constants.ts';
import { errors, idempotencyInFlight, idempotencyKeyReuse } from '../api/errors.ts';
import { newId } from './ids.ts';
import { SQLSTATE, type Queryable } from './db.ts';
import { PgError } from './db.ts';
import { str, strOrNull, int, timestamp } from './rows.ts';

/** §6.1: `^[A-Za-z0-9_.:-]{8,255}$`, which `idk_key_fmt` also enforces. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,255}$/;

export function assertIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || key === '') {
    throw errors.idempotency_key_required('This call needs an Idempotency-Key header.', {
      details: { header: 'Idempotency-Key' },
    });
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw errors.idempotency_key_malformed(
      'An Idempotency-Key is 8 to 255 characters of letters, digits and _.:- only.',
    );
  }
  return key;
}

/**
 * The canonical request digest, §6.1.
 *
 * "Method, path, sorted query, and the body with keys sorted and insignificant
 * whitespace removed, SHA-256."
 *
 * Keys are sorted here, unlike the receipt leaf in `spec/data-model.md` §7.1, which uses
 * a fixed order. A receipt leaf is hashed by a standalone verifier that must not need a
 * canonicaliser. This digest is only ever compared against itself by this server, and
 * sorting makes two spellings of the same request the same request.
 */
export function requestDigest(args: {
  method: string;
  path: string;
  query?: Record<string, string | string[]> | undefined;
  body?: unknown;
}): string {
  const query = args.query ?? {};
  const sortedQuery = Object.keys(query)
    .sort()
    .map((key) => {
      const value = query[key];
      const values = Array.isArray(value) ? [...value].sort() : [value ?? ''];
      return `${key}=${values.join(',')}`;
    })
    .join('&');

  const canonical = [
    args.method.toUpperCase(),
    args.path,
    sortedQuery,
    args.body === undefined ? '' : canonicalJson(args.body),
  ].join('\n');

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** JSON with object keys sorted and no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The response an idempotent call stored, exactly as it was sent. §6.4. */
export type StoredResponse = {
  status: number;
  /** The exact serialised bytes. Written out unchanged on replay. */
  body: string;
  /** Only `Content-Type`, `Location` and `ETag` are replayed. §6.4. */
  headers: Record<string, string>;
};

/** §6.4: the headers a replay reproduces, and only these. */
export const REPLAYED_HEADERS = ['content-type', 'location', 'etag'] as const;

export function replayableHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if ((REPLAYED_HEADERS as readonly string[]).includes(name.toLowerCase())) {
      out[name.toLowerCase()] = value;
    }
  }
  return out;
}

/**
 * §6.3: which responses are stored at all.
 *
 * A 5xx or a 429 is not stored. A client that was shed or throttled has not had an
 * attempt, and replaying that refusal for seven days would be worse than the failure.
 */
export function isStorable(status: number): boolean {
  return status < 500 && status !== 429;
}

export type ClaimFresh = { outcome: 'fresh'; recordId: string };
export type ClaimReplay = { outcome: 'replay'; recordId: string; response: StoredResponse };
export type Claim = ClaimFresh | ClaimReplay;

export type IdempotencyScope = {
  /** The wallet id, or `x402:0x…` for a payer with no account. §6.1. */
  scope: string;
  method: string;
  path: string;
};

/**
 * Claims the key, or reports the replay. §6.2, all four rows of the table.
 *
 * | Situation | Outcome |
 * |---|---|
 * | Key unseen | insert `in_flight` in the same transaction that does the work |
 * | Same digest, `completed` | return the stored response byte-for-byte |
 * | Same digest, `in_flight` | `409 idempotency_request_in_flight` |
 * | Different digest | `409 idempotency_key_reuse`, and the stored response is not returned |
 *
 * The insert happens inside the caller's transaction, so the idempotency record is part
 * of the same all-or-nothing write as the entry and the balance (§5). A rolled-back
 * charge leaves no claim behind, so the retry is a real attempt rather than a permanent
 * `in_flight`.
 */
export async function claim(
  tx: Queryable,
  identity: IdempotencyScope,
  key: string,
  digest: string,
  nowMs: number,
): Promise<Claim> {
  const existing = await tx.one(
    `SELECT id, request_digest, state, response_status, response_body, response_headers,
            created_at
       FROM idempotency_keys
      WHERE scope = $1 AND method = $2 AND path = $3 AND key = $4`,
    [identity.scope, identity.method, identity.path, key],
  );

  if (existing !== null) {
    return decide(existing, digest);
  }

  const recordId = newId('idempotency');
  const expiresAt = new Date(
    nowMs + IDEMPOTENCY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  try {
    await tx.query(
      `INSERT INTO idempotency_keys
         (id, scope, key, method, path, request_digest, state, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'in_flight', $7)`,
      [recordId, identity.scope, key, identity.method, identity.path, digest, expiresAt],
    );
  } catch (error: unknown) {
    if (error instanceof PgError && error.code === SQLSTATE.uniqueViolation) {
      // §7.1 step 3: a unique violation here means a concurrent first attempt, which is
      // `idempotency_request_in_flight`. `idempotency_unique` makes this race safe in
      // the database.
      throw idempotencyInFlight();
    }
    throw error;
  }

  return { outcome: 'fresh', recordId };
}

type ExistingRow = Record<string, unknown>;

function decide(row: ExistingRow, digest: string): Claim {
  const recordId = str(row, 'id');
  const storedDigest = str(row, 'request_digest');

  if (storedDigest !== digest) {
    // §6.2: the stored response is not returned. Reusing a key for different work is a
    // client bug and is surfaced as one.
    throw idempotencyKeyReuse(timestamp(row, 'created_at'), storedDigest);
  }

  if (str(row, 'state') === 'in_flight') {
    throw idempotencyInFlight();
  }

  const body = strOrNull(row, 'response_body');
  if (body === null) {
    // `completed` with no stored body should be unreachable. Treating it as in-flight is
    // the safe reading: the caller retries rather than being handed an empty success.
    throw idempotencyInFlight();
  }

  const headers = row['response_headers'];
  return {
    outcome: 'replay',
    recordId,
    response: {
      status: int(row, 'response_status'),
      body,
      headers:
        headers === null || typeof headers !== 'object'
          ? {}
          : (headers as Record<string, string>),
    },
  };
}

/**
 * Marks the claim `completed` with the bytes that were sent. §6.2, last column.
 *
 * Runs inside the same transaction as the work: §7.1 puts it at step 13, after the
 * response is serialised and before the commit. `entry_id` is recorded when there was
 * one, so reconciliation can tie a replayed response back to the money it moved.
 */
export async function complete(
  tx: Queryable,
  recordId: string,
  response: StoredResponse,
  entryId: string | null,
  nowMs: number,
): Promise<void> {
  if (!isStorable(response.status)) {
    // §6.3. Nothing is stored, and the claim is removed so the next attempt is a real
    // one rather than a permanent in_flight.
    await tx.query('DELETE FROM idempotency_keys WHERE id = $1', [recordId]);
    return;
  }
  await tx.query(
    `UPDATE idempotency_keys
        SET state = 'completed', response_status = $2, response_body = $3,
            response_headers = $4, entry_id = $5, completed_at = $6
      WHERE id = $1`,
    [
      recordId,
      response.status,
      response.body,
      replayableHeaders(response.headers),
      entryId,
      new Date(nowMs).toISOString(),
    ],
  );
}

/**
 * Releases a claim whose work failed in a way that is not a stored result.
 *
 * Only reached when the transaction itself survives. A rolled-back transaction takes the
 * claim with it, which is the ordinary case.
 */
export async function release(tx: Queryable, recordId: string): Promise<void> {
  await tx.query(`DELETE FROM idempotency_keys WHERE id = $1 AND state = 'in_flight'`, [recordId]);
}

/** §6.1: retention is seven days. Deletes the records past it. */
export async function sweepExpired(db: Queryable, nowMs: number): Promise<number> {
  const result = await db.query('DELETE FROM idempotency_keys WHERE expires_at < $1', [
    new Date(nowMs).toISOString(),
  ]);
  return result.rowCount ?? 0;
}
