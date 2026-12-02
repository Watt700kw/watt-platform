/**
 * The event contract test.
 *
 * For every one of the 21 names in `spec/events.md` §3, a fixture payload is asserted to
 * carry the fields that document names. Changing a payload breaks this test before a
 * consumer finds the change in production.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EventBus,
  EVENT_NAMES,
  WALLETLESS_EVENTS,
  EVENT_PRODUCERS,
  EventContractError,
  type EventName,
  type PublishInput,
} from './events.ts';
import { testClock } from './clock.ts';
import { idFactory, isId, ID_PATTERN } from './ids.ts';

const WALLET = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const INSTANCE = 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const OUTPUT = 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const RECEIPT = 'rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const ENTRY = 'led_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const KEY = 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const DEPOSIT = 'dep_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const PAYOUT = 'pay_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const PROVIDER = 'prv_01JDPQ7W8Z4X0V9M3K2YT6B5AC';

/** One fixture per name, plus the fields a consumer is entitled to find. */
const FIXTURES: Record<EventName, { event: PublishInput; required: string[] }> = {
  'ledger.charged': {
    event: {
      name: 'ledger.charged',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: {
        entry_id: ENTRY,
        kind: 'machine_meter',
        amount_uc: 525,
        provider_cost_uc: 300,
        provider_id: PROVIDER,
        product_line: 'machine',
        source: 'balance',
        receipt_id: RECEIPT,
        api_key_id: null,
        balance_after_uc: 4_199_475,
        cost_basis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 9 },
      },
    },
    required: ['entry_id', 'kind', 'amount_uc', 'provider_cost_uc', 'product_line', 'source', 'receipt_id', 'balance_after_uc', 'cost_basis'],
  },
  'ledger.refunded': {
    event: {
      name: 'ledger.refunded',
      walletId: WALLET,
      ref: { type: 'output', id: OUTPUT },
      payload: {
        entry_id: ENTRY,
        reverses_entry_id: 'led_01JDPQ7W8Z4X0V9M3K2YT6B5AB',
        kind: 'output_failed',
        amount_uc: 3000,
        provider_cost_reversal_uc: 0,
        product_line: 'output',
        receipt_id: RECEIPT,
        balance_after_uc: 4_202_475,
      },
    },
    required: ['entry_id', 'reverses_entry_id', 'kind', 'amount_uc', 'provider_cost_reversal_uc', 'receipt_id', 'balance_after_uc'],
  },
  'balance.changed': {
    event: {
      name: 'balance.changed',
      walletId: WALLET,
      ref: { type: 'wallet', id: WALLET },
      payload: { balance_uc: 4_199_475, held_uc: 60_000, available_uc: 4_139_475, version: 4812, cause_entry_id: ENTRY },
    },
    required: ['balance_uc', 'held_uc', 'available_uc', 'version'],
  },
  'balance.low': {
    event: {
      name: 'balance.low',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: { available_uc: 34_125, rate_uc_per_hour: 210_000, seconds_remaining: 585, instance_id: INSTANCE, threshold_seconds: 600 },
    },
    required: ['available_uc', 'rate_uc_per_hour', 'seconds_remaining', 'instance_id', 'threshold_seconds'],
  },
  'balance.exhausted': {
    event: {
      name: 'balance.exhausted',
      walletId: WALLET,
      ref: { type: 'wallet', id: WALLET },
      payload: { available_uc: 0, instance_ids: [INSTANCE] },
    },
    required: ['available_uc', 'instance_ids'],
  },
  'receipt.finalized': {
    event: {
      name: 'receipt.finalized',
      walletId: WALLET,
      ref: { type: 'receipt', id: RECEIPT },
      payload: {
        receipt_id: RECEIPT,
        hour: '2026-11-27T14',
        kind: 'machine',
        amount_uc: 525,
        leaf_hash: `0x${'4f'.repeat(32)}`,
        ref: { type: 'instance', id: INSTANCE },
      },
    },
    required: ['receipt_id', 'hour', 'kind', 'amount_uc', 'leaf_hash'],
  },
  'apikey.cap_exceeded': {
    event: {
      name: 'apikey.cap_exceeded',
      walletId: WALLET,
      ref: { type: 'api_key', id: KEY },
      payload: {
        api_key_id: KEY,
        daily_cap_uc: 1_000_000,
        spent_today_uc: 940_000,
        requested_uc: 120_000,
        remaining_uc: 60_000,
        resets_at: '2026-11-28T00:00:00.000Z',
        charged_uc: 0,
      },
    },
    required: ['api_key_id', 'daily_cap_uc', 'spent_today_uc', 'requested_uc', 'remaining_uc', 'resets_at', 'charged_uc'],
  },
  'apikey.disabled': {
    event: {
      name: 'apikey.disabled',
      walletId: WALLET,
      ref: { type: 'api_key', id: KEY },
      payload: { api_key_id: KEY, disabled_by: 'owner', disabled_at: '2026-11-27T14:03:00.000Z' },
    },
    required: ['api_key_id', 'disabled_by', 'disabled_at'],
  },
  'instance.answered': {
    event: {
      name: 'instance.answered',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: {
        instance_id: INSTANCE,
        machine_class_id: 'mcl_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        machine_class_slug: 'rtx4090-24',
        rate_uc_per_hour: 210_000,
        answered_at: '2026-11-27T14:02:11.004Z',
        attempt_count: 1,
      },
    },
    required: ['instance_id', 'machine_class_slug', 'rate_uc_per_hour', 'answered_at', 'attempt_count'],
  },
  'instance.start_failed': {
    event: {
      name: 'instance.start_failed',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: {
        instance_id: INSTANCE,
        attempt_count: 2,
        charged_uc: 0,
        reason: 'no_answer_within_timeout',
        attempts: [
          { machine_class_slug: 'rtx4090-24', failed_at: '2026-11-27T14:01:40.000Z', reason: 'no_answer_within_timeout' },
          { machine_class_slug: 'a6000-48', failed_at: '2026-11-27T14:02:55.000Z', reason: 'no_answer_within_timeout' },
        ],
      },
    },
    required: ['instance_id', 'attempt_count', 'charged_uc', 'reason', 'attempts'],
  },
  'meter.started': {
    event: {
      name: 'meter.started',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: { instance_id: INSTANCE, rate_uc_per_hour: 210_000, started_at: '2026-11-27T14:02:11.004Z' },
    },
    required: ['instance_id', 'rate_uc_per_hour', 'started_at'],
  },
  'meter.stopped': {
    event: {
      name: 'meter.stopped',
      walletId: WALLET,
      ref: { type: 'instance', id: INSTANCE },
      payload: {
        instance_id: INSTANCE,
        stop_reason: 'user',
        started_at: '2026-11-27T14:02:11.004Z',
        stopped_at: '2026-11-27T14:02:20.118Z',
        metered_seconds: 9,
        charged_uc: 525,
        provider_cost_uc: 300,
        tick_count: 2,
        final_tick_seq: 2,
        receipt_ids: [RECEIPT],
      },
    },
    required: ['instance_id', 'stop_reason', 'started_at', 'stopped_at', 'metered_seconds', 'charged_uc', 'provider_cost_uc', 'tick_count', 'final_tick_seq', 'receipt_ids'],
  },
  'catalog.updated': {
    event: {
      name: 'catalog.updated',
      walletId: null,
      ref: { type: 'machine_class', id: 'mcl_01JDPQ7W8Z4X0V9M3K2YT6B5AC' },
      payload: {
        changed: [{ machine_class_slug: 'rtx4090-24', rate_uc_per_hour_before: 215_000, rate_uc_per_hour_after: 210_000 }],
        listed_count: 6,
      },
    },
    required: ['changed', 'listed_count'],
  },
  'output.ready': {
    event: {
      name: 'output.ready',
      walletId: WALLET,
      ref: { type: 'output', id: OUTPUT },
      payload: {
        output_id: OUTPUT,
        model_slug: 'picture-wide',
        kind: 'image',
        unit_count: 1,
        charged_uc: 3000,
        provider_cost_uc: 1100,
        content_type: 'image/png',
        bytes: 1_482_301,
        width: 1344,
        height: 768,
        duration_ms: null,
        expires_at: '2026-11-28T14:02:20.118Z',
        receipt_id: RECEIPT,
      },
    },
    required: ['output_id', 'model_slug', 'kind', 'unit_count', 'charged_uc', 'provider_cost_uc', 'content_type', 'expires_at', 'receipt_id'],
  },
  'output.failed': {
    event: {
      name: 'output.failed',
      walletId: WALLET,
      ref: { type: 'output', id: OUTPUT },
      payload: {
        output_id: OUTPUT,
        model_slug: 'picture-wide',
        failure_code: 'provider_timeout',
        charged_uc: 3000,
        refunded_uc: 3000,
        refund_entry_id: ENTRY,
        provider_cost_uc: 1100,
      },
    },
    required: ['output_id', 'model_slug', 'failure_code', 'charged_uc', 'refunded_uc', 'refund_entry_id', 'provider_cost_uc'],
  },
  'output.blocked': {
    event: {
      name: 'output.blocked',
      walletId: WALLET,
      ref: { type: 'output', id: OUTPUT },
      payload: {
        output_id: OUTPUT,
        model_slug: 'picture-wide',
        category: 'policy',
        charged_uc: 3000,
        refunded_uc: 3000,
        refund_entry_id: ENTRY,
        incident_id: 'inc_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      },
    },
    required: ['output_id', 'model_slug', 'charged_uc', 'refunded_uc', 'refund_entry_id', 'incident_id'],
  },
  'deposit.confirmed': {
    event: {
      name: 'deposit.confirmed',
      walletId: WALLET,
      ref: { type: 'deposit', id: DEPOSIT },
      payload: {
        deposit_id: DEPOSIT,
        asset: 'USDG',
        asset_amount: '25000000',
        asset_decimals: 6,
        credited_uc: 25_000_000,
        rate_uc_per_whole_unit: 1_000_000,
        rate_source: 'fixed:usdg',
        method: 'eip3009',
        tx_hash: `0x${'ab'.repeat(32)}`,
        log_index: 3,
        block_number: 1_842_901,
        entry_id: ENTRY,
        receipt_id: RECEIPT,
      },
    },
    required: ['deposit_id', 'asset', 'asset_amount', 'asset_decimals', 'credited_uc', 'rate_uc_per_whole_unit', 'rate_source', 'method', 'tx_hash', 'log_index', 'block_number', 'entry_id'],
  },
  'deposit.reorged': {
    event: {
      name: 'deposit.reorged',
      walletId: WALLET,
      ref: { type: 'deposit', id: DEPOSIT },
      payload: {
        deposit_id: DEPOSIT,
        credited_uc: 25_000_000,
        reversal_entry_id: ENTRY,
        tx_hash: `0x${'ab'.repeat(32)}`,
        block_number: 1_842_901,
        balance_after_uc: 120_000,
      },
    },
    required: ['deposit_id', 'credited_uc', 'reversal_entry_id', 'tx_hash', 'block_number', 'balance_after_uc'],
  },
  'payout.settled': {
    event: {
      name: 'payout.settled',
      walletId: WALLET,
      ref: { type: 'payout', id: PAYOUT },
      payload: {
        payout_id: PAYOUT,
        outcome: 'confirmed',
        asset: 'USDG',
        amount_uc: 1_500_000,
        network_fee_uc: 41_000,
        net_uc: 1_459_000,
        asset_amount: '1459000',
        asset_decimals: 6,
        destination_address: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
        tx_hash: `0x${'cd'.repeat(32)}`,
        block_number: 1_842_950,
        entry_id: ENTRY,
        reversal_entry_id: null,
      },
    },
    // `network_fee_uc` and `net_uc` are required, not optional: a consumer told only the
    // gross cannot show what arrived, which is the thing errors.md §9.1 promises.
    required: ['payout_id', 'outcome', 'asset', 'amount_uc', 'network_fee_uc', 'net_uc', 'asset_amount', 'asset_decimals', 'destination_address', 'entry_id'],
  },
  'seal.written': {
    event: {
      name: 'seal.written',
      walletId: WALLET,
      ref: { type: 'seal', id: 'sel_01JDPQ7W8Z4X0V9M3K2YT6B5AC' },
      payload: {
        hour: '2026-11-27T14',
        merkle_root: `0x${'4f'.repeat(32)}`,
        leaf_count: 1842,
        payload: `watt:receipts:v1:2026-11-27T14:0x${'4f'.repeat(32)}`,
        tx_hash: `0x${'ef'.repeat(32)}`,
        block_number: 1_842_990,
      },
    },
    required: ['hour', 'merkle_root', 'leaf_count', 'payload', 'tx_hash', 'block_number'],
  },
  'wallet.frozen': {
    event: {
      name: 'wallet.frozen',
      walletId: WALLET,
      ref: { type: 'wallet', id: WALLET },
      payload: {
        frozen: true,
        reason: 'sanctions_hit',
        incident_id: 'inc_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        running_instance_ids: [INSTANCE],
      },
    },
    required: ['frozen', 'reason', 'incident_id', 'running_instance_ids'],
  },
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('the event catalogue', () => {
  test('is exactly 21 names', () => {
    assert.equal(EVENT_NAMES.length, 21);
    assert.equal(new Set(EVENT_NAMES).size, 21, 'no duplicates');
  });

  test('every name is subject.verb_past_tense, lowercase and dotted', () => {
    for (const name of EVENT_NAMES) {
      assert.match(name, /^[a-z]+\.[a-z_]+$/, name);
    }
  });

  test('every name has exactly one producer', () => {
    for (const name of EVENT_NAMES) {
      assert.ok(EVENT_PRODUCERS[name], `${name} has no producer`);
    }
    assert.equal(Object.keys(EVENT_PRODUCERS).length, EVENT_NAMES.length);
  });

  test('every name has a fixture, and every fixture has a name', () => {
    for (const name of EVENT_NAMES) {
      assert.ok(FIXTURES[name], `${name} has no fixture payload`);
    }
    for (const key of Object.keys(FIXTURES)) {
      assert.ok((EVENT_NAMES as readonly string[]).includes(key), `${key} is not an event`);
    }
  });
});

describe('every documented payload validates', () => {
  for (const name of EVENT_NAMES) {
    test(name, async () => {
      const bus = new EventBus({ clock: testClock(), ids: idFactory({ seed: 7 }) });
      const fixture = FIXTURES[name];
      const event = await bus.publish(fixture.event);

      assert.match(event.id, ID_PATTERN);
      assert.ok(isId(event.id, 'event'));
      assert.equal(event.name, name);
      assert.equal(event.version, 1);
      assert.match(event.occurredAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      for (const field of fixture.required) {
        assert.ok(field in event.payload, `${name} payload is missing ${field}`);
      }
    });
  }
});

describe('the envelope rules', () => {
  test('an unknown name is refused', async () => {
    const bus = new EventBus({ clock: testClock() });
    await assert.rejects(
      () => bus.publish({ name: 'meter.paused' as EventName, walletId: WALLET, payload: {} }),
      EventContractError,
    );
    assert.throws(() => bus.on('output.deleted' as EventName, () => {}), EventContractError);
  });

  test('two events may omit the wallet, and only those two', async () => {
    /*
     * Both exceptions are events about something other than a wallet: the price list,
     * and an hour. `seal.written` has no wallet it can truthfully carry, because the root
     * covers every wallet with a receipt in that hour. Everything else names the wallet
     * it concerns, which is what makes per-wallet consumers possible.
     */
    const bus = new EventBus({ clock: testClock() });
    await assert.rejects(
      () => bus.publish({ name: 'meter.stopped', walletId: null, payload: {} }),
      EventContractError,
    );
    const catalog = await bus.publish({ name: 'catalog.updated', walletId: null, payload: { changed: [], listed_count: 6 } });
    assert.equal(catalog.walletId, null);
    const seal = await bus.publish({
      name: 'seal.written',
      walletId: null,
      payload: { hour: '2026-11-27T14', leaf_count: 3 },
    });
    assert.equal(seal.walletId, null);

    assert.deepEqual([...WALLETLESS_EVENTS], ['catalog.updated', 'seal.written']);
  });

  test('the bus and spec/events.md agree about which two they are', () => {
    // The document says it in prose and the bus enforces it in code; this keeps the two
    // from drifting apart.
    const doc = readFileSync(join(repoRoot, 'spec', 'events.md'), 'utf8');
    const rule = /\| `wallet_id` \| ([^|]+)\|/.exec(doc)?.[1] ?? '';
    assert.match(rule, /Null for `catalog\.updated` and `seal\.written`/);
    for (const name of EVENT_NAMES) {
      if (WALLETLESS_EVENTS.includes(name)) continue;
      assert.equal(rule.includes(`\`${name}\``), false, `${name} must not be listed as walletless`);
    }
  });

  test('a float in a money field never reaches a consumer', async () => {
    const bus = new EventBus({ clock: testClock() });
    await assert.rejects(
      () => bus.publish({ name: 'ledger.charged', walletId: WALLET, payload: { amount_uc: 525.5 } }),
      (e: unknown) => {
        assert.ok(e instanceof EventContractError);
        assert.match(e.message, /amount_uc must be an integer/);
        return true;
      },
    );
  });

  test('a float nested inside a payload is caught too', async () => {
    const bus = new EventBus({ clock: testClock() });
    await assert.rejects(
      () =>
        bus.publish({
          name: 'meter.stopped',
          walletId: WALLET,
          payload: { receipts: [{ amount_uc: 1.5 }] },
        }),
      EventContractError,
    );
  });

  test('a fractional metered_seconds is caught — a meter counts whole seconds', async () => {
    const bus = new EventBus({ clock: testClock() });
    await assert.rejects(
      () => bus.publish({ name: 'meter.stopped', walletId: WALLET, payload: { metered_seconds: 9.4 } }),
      EventContractError,
    );
  });
});

describe('delivery', () => {
  test('handlers receive the event, and redelivery happens', async () => {
    const bus = new EventBus({ clock: testClock(), ids: idFactory({ seed: 3 }) });
    const seen: string[] = [];
    bus.on('meter.stopped', (e) => {
      seen.push(e.id);
    });

    const event = await bus.publish(FIXTURES['meter.stopped'].event);
    await bus.redeliver(event.id);

    assert.deepEqual(seen, [event.id, event.id], 'at-least-once means twice is normal');
    // The consumer's job: dedupe on the id. That is why it is the same id both times.
    assert.equal(new Set(seen).size, 1);
  });

  test('a consumer that dedupes on the id applies an event once', async () => {
    const bus = new EventBus({ clock: testClock(), ids: idFactory({ seed: 4 }) });
    const applied = new Set<string>();
    let total = 0;
    bus.on('ledger.charged', (e) => {
      if (applied.has(e.id)) return;
      applied.add(e.id);
      total += e.payload['amount_uc'] as number;
    });

    const event = await bus.publish(FIXTURES['ledger.charged'].event);
    await bus.redeliver(event.id);
    await bus.redeliver(event.id);

    assert.equal(total, 525, 'three deliveries, one effect');
  });

  test('expectEvent and expectNoEvent say what they saw', async () => {
    const bus = new EventBus({ clock: testClock() });
    await bus.publish(FIXTURES['instance.start_failed'].event);

    const found = bus.expectEvent('instance.start_failed', (p) => p['charged_uc'] === 0);
    assert.equal(found.payload['charged_uc'], 0);

    bus.expectNoEvent('ledger.charged');
    assert.throws(() => bus.expectEvent('meter.started'), /recorded: instance.start_failed/);
  });

  test('a machine that never started emits a failure and no charge', async () => {
    const bus = new EventBus({ clock: testClock() });
    await bus.publish(FIXTURES['instance.start_failed'].event);

    // The promise in spec/errors.md §2, as an assertion.
    bus.expectNoEvent('ledger.charged');
    bus.expectNoEvent('meter.started');
    assert.equal(bus.expectEvent('instance.start_failed').payload['charged_uc'], 0);
  });

  test('a failed output refunds exactly what it charged', async () => {
    const bus = new EventBus({ clock: testClock() });
    await bus.publish(FIXTURES['output.failed'].event);
    const e = bus.expectEvent('output.failed');
    assert.equal(e.payload['refunded_uc'], e.payload['charged_uc']);
  });

  test('names() gives the lifecycle in order', async () => {
    const bus = new EventBus({ clock: testClock() });
    await bus.publish(FIXTURES['instance.answered'].event);
    await bus.publish(FIXTURES['meter.started'].event);
    await bus.publish(FIXTURES['ledger.charged'].event);
    await bus.publish(FIXTURES['meter.stopped'].event);

    assert.deepEqual(bus.names(), ['instance.answered', 'meter.started', 'ledger.charged', 'meter.stopped']);
    bus.clear();
    assert.deepEqual(bus.names(), []);
  });
});

describe('ids', () => {
  test('are prefixed ULIDs that match the contract pattern', () => {
    const ids = idFactory({ seed: 11 });
    for (const kind of ['wallet', 'instance', 'output', 'receipt', 'event'] as const) {
      const id = ids.next(kind);
      assert.match(id, ID_PATTERN, id);
      assert.ok(isId(id, kind), id);
    }
  });

  test('the wrong prefix is not the right id', () => {
    const ids = idFactory({ seed: 12 });
    const instance = ids.next('instance');
    assert.equal(isId(instance, 'output'), false);
    assert.equal(isId('not-an-id', 'output'), false);
    assert.equal(isId(42), false);
  });

  test('are deterministic for a given seed, and sort by creation order', () => {
    const a = idFactory({ seed: 5 });
    const b = idFactory({ seed: 5 });
    const first = [a.next('output'), a.next('output'), a.next('output')];
    const second = [b.next('output'), b.next('output'), b.next('output')];
    assert.deepEqual(first, second, 'a failing test prints the same ids every run');
    assert.deepEqual([...first].sort(), first, 'ULIDs sort by creation time');
  });

  test('contain no I, L, O or U, so a transcribed id cannot be misread', () => {
    const ids = idFactory({ seed: 99 });
    for (let i = 0; i < 200; i += 1) {
      assert.doesNotMatch(ids.nextUlid(), /[ILOU]/);
    }
  });
});
