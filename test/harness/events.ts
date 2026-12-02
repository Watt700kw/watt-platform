/**
 * The event bus from `spec/events.md`.
 *
 * In-memory, with a recorder. Tests use this rather than a hand-rolled mock, so a
 * payload shape is checked against the contract before integration.
 *
 * The envelope and the 21 names are the contract. The transport is not: in production
 * this is a transactional outbox drained by a poller, and the shape is identical so it
 * can become a queue without touching a producer or a consumer.
 */

import { type Clock, systemClock } from './clock.ts';
import { idFactory, type IdFactory } from './ids.ts';

/**
 * The events that belong to no wallet, per `spec/events.md` §2.
 *
 * `catalog.updated` is about the price list. `seal.written` is about an hour: the root
 * covers every wallet with a receipt in it, so naming one would be a false attribution.
 */
export const WALLETLESS_EVENTS: readonly string[] = ['catalog.updated', 'seal.written'];

export const EVENT_NAMES = [
  // Ledger
  'ledger.charged',
  'ledger.refunded',
  'balance.changed',
  'balance.low',
  'balance.exhausted',
  'receipt.finalized',
  'apikey.cap_exceeded',
  'apikey.disabled',
  // Compute
  'instance.answered',
  'instance.start_failed',
  'meter.started',
  'meter.stopped',
  'catalog.updated',
  // Outputs
  'output.ready',
  'output.failed',
  'output.blocked',
  // Payments
  'deposit.confirmed',
  'deposit.reorged',
  'payout.settled',
  'seal.written',
  // Safety
  'wallet.frozen',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

/** Exactly one producer per event. Asserted by the contract test. */
export const EVENT_PRODUCERS: Record<EventName, string> = {
  'ledger.charged': 'ledger',
  'ledger.refunded': 'ledger',
  'balance.changed': 'ledger',
  'balance.low': 'ledger',
  'balance.exhausted': 'ledger',
  'receipt.finalized': 'ledger',
  'apikey.cap_exceeded': 'ledger',
  'apikey.disabled': 'ledger',
  'instance.answered': 'compute',
  'instance.start_failed': 'compute',
  'meter.started': 'compute',
  'meter.stopped': 'compute',
  'catalog.updated': 'compute',
  'output.ready': 'outputs',
  'output.failed': 'outputs',
  'output.blocked': 'outputs',
  'deposit.confirmed': 'payments',
  'deposit.reorged': 'payments',
  'payout.settled': 'payments',
  'seal.written': 'payments',
  'wallet.frozen': 'safety',
};

export type RefType =
  | 'instance'
  | 'output'
  | 'deposit'
  | 'payout'
  | 'receipt'
  | 'seal'
  | 'api_key'
  | 'wallet'
  | 'machine_class';

export type WattEvent<P = Record<string, unknown>> = {
  id: string;
  name: EventName;
  version: number;
  occurredAt: string;
  /**
   * Null for `catalog.updated` and `seal.written`, which belong to no wallet.
   *
   * A seal covers every wallet that has a receipt in that hour, so naming one of them
   * would be a false attribution. The hour is the subject of the event.
   */
  walletId: string | null;
  ref: { type: RefType; id: string } | null;
  payload: P;
};

export type Handler = (event: WattEvent) => void | Promise<void>;

export class EventContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventContractError';
  }
}

export type PublishInput = {
  name: EventName;
  walletId?: string | null;
  ref?: { type: RefType; id: string } | null;
  payload: Record<string, unknown>;
  occurredAt?: string;
  version?: number;
};

export class EventBus {
  private readonly clock: Clock;
  private readonly ids: IdFactory;
  private readonly handlers = new Map<EventName, Handler[]>();
  /** Everything published, in order. The recorder. */
  readonly recorded: WattEvent[] = [];
  /** Delivered event ids, so a redelivery is visibly a redelivery. */
  private readonly delivered = new Set<string>();

  constructor(options: { clock?: Clock; ids?: IdFactory } = {}) {
    this.clock = options.clock ?? systemClock;
    this.ids = options.ids ?? idFactory();
  }

  on(name: EventName, handler: Handler): this {
    if (!EVENT_NAMES.includes(name)) {
      throw new EventContractError(`${name} is not in spec/events.md §3`);
    }
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
    return this;
  }

  async publish(input: PublishInput): Promise<WattEvent> {
    if (!EVENT_NAMES.includes(input.name)) {
      throw new EventContractError(`${input.name} is not in spec/events.md §3`);
    }
    const walletId = input.walletId ?? null;
    if (walletId === null && !WALLETLESS_EVENTS.includes(input.name)) {
      throw new EventContractError(
        `${input.name} must carry a wallet_id — only ${WALLETLESS_EVENTS.join(' and ')} may omit it`,
      );
    }
    assertNoFloatMoney(input.name, input.payload);
    const event: WattEvent = {
      id: this.ids.next('event'),
      name: input.name,
      version: input.version ?? 1,
      occurredAt: input.occurredAt ?? this.clock.nowIso(),
      walletId,
      ref: input.ref ?? null,
      payload: input.payload,
    };
    this.recorded.push(event);
    await this.deliver(event);
    return event;
  }

  /**
   * Deliver an event again, as at-least-once delivery will. Every consumer must be
   * idempotent on `event.id`, and this is how a test proves it.
   */
  async redeliver(eventId: string): Promise<void> {
    const event = this.recorded.find((e) => e.id === eventId);
    if (!event) throw new EventContractError(`no recorded event ${eventId}`);
    await this.deliver(event);
  }

  private async deliver(event: WattEvent): Promise<void> {
    this.delivered.add(event.id);
    for (const handler of this.handlers.get(event.name) ?? []) {
      await handler(event);
    }
  }

  /* ------------------------------------------------------------- assertions */

  all(name: EventName): WattEvent[] {
    return this.recorded.filter((e) => e.name === name);
  }

  /** Throws with the recorded names if nothing matches. */
  expectEvent(name: EventName, match?: (payload: Record<string, unknown>) => boolean): WattEvent {
    const candidates = this.all(name).filter((e) => (match ? match(e.payload) : true));
    if (candidates.length === 0) {
      const seen = this.recorded.map((e) => e.name).join(', ') || '(none)';
      throw new EventContractError(`expected ${name}; recorded: ${seen}`);
    }
    return candidates[candidates.length - 1]!;
  }

  expectNoEvent(name: EventName): void {
    const found = this.all(name);
    if (found.length > 0) {
      throw new EventContractError(`expected no ${name}, found ${found.length}`);
    }
  }

  /** Names in publish order. Useful for asserting a lifecycle. */
  names(): EventName[] {
    return this.recorded.map((e) => e.name);
  }

  clear(): void {
    this.recorded.length = 0;
    this.delivered.clear();
  }
}

/**
 * Every `*_uc` field in every payload must be an integer. The bus refuses a float
 * rather than letting it reach a consumer, because a float in an event payload is how a
 * float gets into a database.
 */
function assertNoFloatMoney(name: string, payload: unknown, path = 'payload'): void {
  if (payload === null || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => assertNoFloatMoney(name, item, `${path}[${i}]`));
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    const here = `${path}.${key}`;
    if (
      (key.endsWith('_uc') || key.endsWith('_seconds') || key.endsWith('_count') || key === 'seconds') &&
      typeof value === 'number' &&
      !Number.isInteger(value)
    ) {
      throw new EventContractError(`${name}: ${here} must be an integer, got ${value}`);
    }
    assertNoFloatMoney(name, value, here);
  }
}
