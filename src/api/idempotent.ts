/**
 * The idempotency middleware for mutating HTTP routes.
 *
 * `spec/ledger.md` §6, at the HTTP edge rather than inside `charge()`. The ledger has its
 * own claim on `(wallet, LEDGER, charge)`; this is the one on `(wallet, method, path)`
 * that `openapi.yaml` requires of "every mutating request".
 *
 * §6.4 requires a replay to be byte-for-byte: "The stored response is the exact
 * serialised body. On replay the server writes those bytes out unchanged — it does not
 * re-serialise an object." So the stored string is returned as `raw`, with two
 * consequences:
 *
 *   - the `request_id` inside a replayed error body is the original request's, while
 *     the `X-Request-Id` header is the current one. Clients must not assert they match.
 *   - timestamps in a replayed body are the original ones.
 *
 * §6.3: a stored error is replayed too. If the first attempt returned
 * `402 insufficient_balance`, so does the replay. The exception is a status of 500 or
 * above, plus 429. Those are not results and are not stored.
 */

import { transaction, type Pool } from '../ledger/db.ts';
import {
  assertIdempotencyKey,
  claim,
  complete,
  isStorable,
  requestDigest,
} from '../ledger/idempotency.ts';
import type { Reply, RequestContext } from './http.ts';
import { isWattError } from './errors.ts';

/** §6.4: the headers a replay reproduces, and only these. */
const REPLAYED = ['content-type', 'location', 'etag'] as const;

export type IdempotentHandler = (context: RequestContext) => Promise<Reply>;

/**
 * Wraps a mutating handler so it replays rather than repeats.
 *
 * `scope` is the wallet id, or `x402:0x…` for a payer with no account (§6.1).
 *
 * The handler runs outside the claim's transaction. A route like `POST /v1/keys` does
 * its work in its own transaction, and `POST /v1/outputs` hands its transaction to
 * `charge()`; an outer transaction here would nest them. So the claim is taken, the
 * work runs, and the claim is completed. If the process dies between the first two, the
 * claim is `in_flight` and the client is told to retry.
 */
export function idempotent(pool: Pool, scopeOf: (context: RequestContext) => string) {
  return (handler: IdempotentHandler): IdempotentHandler =>
    async (context: RequestContext): Promise<Reply> => {
      const key = assertIdempotencyKey(firstHeader(context.headers['idempotency-key']));
      const identity = { scope: scopeOf(context), method: context.method, path: context.path };
      const digest = requestDigest({
        method: context.method,
        path: context.path,
        query: context.query,
        body: context.body,
      });
      const nowMs = Date.parse(context.nowIso);

      const claimed = await transaction(pool, (tx) =>
        claim(tx, identity, key, digest, nowMs),
      );

      if (claimed.outcome === 'replay') {
        const stored = claimed.response;
        return {
          status: stored.status,
          // The stored bytes, written out unchanged. Not a re-serialisation.
          raw: stored.body,
          headers: { ...pickReplayed(stored.headers), 'idempotent-replay': 'true' },
        };
      }

      let reply: Reply;
      try {
        reply = await handler(context);
      } catch (error: unknown) {
        // §6.3: a stored error is replayed too — but only if it is a result. A 500, a 503
        // or a 429 is the absence of one, so the claim is released and the next attempt
        // is a real attempt.
        const status = isWattError(error) ? error.status : 500;
        if (!isStorable(status)) {
          await transaction(pool, async (tx) => {
            const { release } = await import('../ledger/idempotency.ts');
            await release(tx, claimed.recordId);
          });
          throw error;
        }
        const body = isWattError(error) ? error.toBody(context.requestId) : null;
        await transaction(pool, (tx) =>
          complete(
            tx,
            claimed.recordId,
            {
              status,
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json; charset=utf-8' },
            },
            null,
            nowMs,
          ),
        );
        throw error;
      }

      const raw = reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
      // What goes on the wire now, and what is kept for a replay, are not always the
      // same bytes. See `Reply.storeRaw`: the only response that differs is the one
      // carrying a plaintext API key secret, which §1.6 says is never stored.
      const stored = reply.storeRaw ?? raw;
      await transaction(pool, (tx) =>
        complete(
          tx,
          claimed.recordId,
          {
            status: reply.status,
            body: stored,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              ...(reply.headers ?? {}),
            },
          },
          null,
          nowMs,
        ),
      );

      return { ...reply, raw };
    };
}

function pickReplayed(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if ((REPLAYED as readonly string[]).includes(name.toLowerCase())) out[name.toLowerCase()] = value;
  }
  return out;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
