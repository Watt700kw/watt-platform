/**
 * The transactional outbox, from `spec/events.md`.
 *
 * Rule 2: an event is written to `event_outbox` in the same transaction as the state
 * change it describes. If the transaction rolls back, the event never existed; if it
 * commits, the event is guaranteed to be delivered. Every `enqueue` here therefore takes
 * a transaction rather than a pool.
 *
 * Rule 7: events never carry money decisions. `output.failed` says the output failed; it
 * does not say how much to refund. The consumer calls `refund()` and the ledger decides.
 * An event that instructed a money movement would be a second path for money.
 */

import { newId } from './ids.ts';
import type { Queryable } from './db.ts';
import { int, json, str, strOrNull, timestamp } from './rows.ts';

/** The eight events the ledger and auth produce. `spec/events.md` §3.1 and the matrix in §4. */
export const LEDGER_EVENTS = [
  'ledger.charged',
  'ledger.refunded',
  'balance.changed',
  'balance.low',
  'balance.exhausted',
  'receipt.finalized',
  'apikey.cap_exceeded',
  'apikey.disabled',
] as const;

export type LedgerEventName = (typeof LEDGER_EVENTS)[number];

/**
 * `spec/events.md` §2: `ref.type` is one of these.
 *
 * `adjustment` is here and is not among the nine values §2 lists. The ledger can commit
 * an entry whose `ref_type` is `adjustment`: `le_ref_type_vals` in `spec/data-model.md`
 * §3.2 permits it, `spec/ledger.md` §11.1 requires adjustment entries as the correction
 * mechanism, and a grant has the same shape. Every such entry emits `ledger.charged` or
 * `ledger.refunded`, and the envelope needs a truthful subject.
 *
 * Sending `wallet` with an adjustment's id would mislead a consumer, and dropping the
 * event would break rule 2. Adding the value is additive: a consumer that switches on the
 * types it knows is unaffected, and one that validates the enum strictly must accept the
 * tenth value.
 */
export type EventRefType =
  | 'instance'
  | 'output'
  | 'deposit'
  | 'payout'
  | 'receipt'
  | 'seal'
  | 'api_key'
  | 'wallet'
  | 'machine_class'
  | 'adjustment';

export type OutboxEvent = {
  name: LedgerEventName;
  /** Null only for `catalog.updated`, which belongs to no wallet. */
  walletId: string | null;
  ref: { type: EventRefType; id: string };
  /**
   * When the fact became true, not when the row was written. §2: "For a late provider
   * stop, the provider's timestamp."
   */
  occurredAt: string;
  payload: Record<string, unknown>;
};

/** The envelope as a consumer receives it. §2. */
export type EventEnvelope = {
  id: string;
  name: string;
  version: number;
  occurred_at: string;
  wallet_id: string | null;
  ref: { type: string; id: string };
  payload: Record<string, unknown>;
};

/**
 * Writes one event, inside the caller's transaction.
 *
 * The id is a ULID, which §4 relies on: "Within one `(ref_type, ref_id)` the outbox is
 * drained in `id` order, and `id` is a ULID, so same-subject events arrive in order."
 */
export async function enqueue(tx: Queryable, event: OutboxEvent): Promise<string> {
  const id = newId('event');
  await tx.query(
    `INSERT INTO event_outbox (id, name, version, wallet_id, ref_type, ref_id, payload, occurred_at)
     VALUES ($1, $2, 1, $3, $4, $5, $6, $7)`,
    [id, event.name, event.walletId, event.ref.type, event.ref.id, event.payload, event.occurredAt],
  );
  return id;
}

export async function enqueueAll(
  tx: Queryable,
  events: readonly OutboxEvent[],
): Promise<readonly string[]> {
  const ids: string[] = [];
  for (const event of events) ids.push(await enqueue(tx, event));
  return ids;
}

/** A handler for one event name. §1.1: it must be idempotent on the envelope's `id`. */
export type EventHandler = (envelope: EventEnvelope) => Promise<void> | void;

/** §1.1: twelve attempts, then `last_error` is set and the row stops being retried. */
export const MAX_DELIVERY_ATTEMPTS = 12;

/** §1.1: the money-adjacent names, whose final failure opens an incident. */
const MONEY_ADJACENT = /^(ledger|deposit|payout)\./;

export type DrainResult = {
  published: number;
  failed: number;
  exhausted: string[];
};

/**
 * Drains the outbox once.
 *
 * §1.1: the outbox is drained by an in-process poller. The contract is the table and the
 * envelope, not the transport, so it can become a queue later without touching a
 * producer or a consumer.
 *
 * A handler that throws leaves `published_at` null and the row is retried with backoff,
 * up to twelve attempts. Then `last_error` is set, and for a money-adjacent name an
 * `incidents` row of kind `ledger_divergence` is opened. Delivery is at-least-once and
 * every consumer is idempotent on `id`.
 */
export async function drain(
  db: Queryable,
  handlers: ReadonlyMap<string, readonly EventHandler[]>,
  options: { readonly limit?: number; readonly nowIso?: string } = {},
): Promise<DrainResult> {
  const limit = options.limit ?? 100;
  const nowIso = options.nowIso ?? new Date().toISOString();

  const result = await db.query(
    `SELECT id, name, version, wallet_id, ref_type, ref_id, payload, occurred_at, attempts
       FROM event_outbox
      WHERE published_at IS NULL AND attempts < $2
      ORDER BY id
      LIMIT $1`,
    [limit, MAX_DELIVERY_ATTEMPTS],
  );

  const out: DrainResult = { published: 0, failed: 0, exhausted: [] };

  for (const row of result.rows) {
    const envelope: EventEnvelope = {
      id: str(row, 'id'),
      name: str(row, 'name'),
      version: int(row, 'version'),
      occurred_at: timestamp(row, 'occurred_at'),
      wallet_id: strOrNull(row, 'wallet_id'),
      ref: { type: str(row, 'ref_type'), id: str(row, 'ref_id') },
      payload: json(row, 'payload'),
    };

    const registered = handlers.get(envelope.name) ?? [];
    try {
      for (const handler of registered) await handler(envelope);
      await db.query('UPDATE event_outbox SET published_at = $2, attempts = attempts + 1 WHERE id = $1', [
        envelope.id,
        nowIso,
      ]);
      out.published += 1;
    } catch (error: unknown) {
      const attempts = int(row, 'attempts') + 1;
      const message = error instanceof Error ? error.message : String(error);
      await db.query('UPDATE event_outbox SET attempts = $2, last_error = $3 WHERE id = $1', [
        envelope.id,
        attempts,
        message.slice(0, 2000),
      ]);
      out.failed += 1;

      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        out.exhausted.push(envelope.id);
        if (MONEY_ADJACENT.test(envelope.name)) {
          await openDeliveryIncident(db, envelope, message, nowIso);
        }
      }
    }
  }

  return out;
}

async function openDeliveryIncident(
  db: Queryable,
  envelope: EventEnvelope,
  message: string,
  nowIso: string,
): Promise<void> {
  await db.query(
    `INSERT INTO incidents (id, kind, wallet_id, ref_type, ref_id, severity, detail, opened_at)
     VALUES ($1, 'ledger_divergence', $2, $3, $4, 'critical', $5, $6)`,
    [
      newId('incident'),
      envelope.wallet_id,
      envelope.ref.type,
      envelope.ref.id,
      {
        reason: 'event_delivery_exhausted',
        event_id: envelope.id,
        event_name: envelope.name,
        attempts: MAX_DELIVERY_ATTEMPTS,
        last_error: message.slice(0, 2000),
      },
      nowIso,
    ],
  );
}

/** §9.1 of `spec/data-model.md`: published rows are swept after seven days. */
export async function sweepPublished(db: Queryable, nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
  const result = await db.query(
    'DELETE FROM event_outbox WHERE published_at IS NOT NULL AND published_at < $1',
    [cutoff],
  );
  return result.rowCount ?? 0;
}
