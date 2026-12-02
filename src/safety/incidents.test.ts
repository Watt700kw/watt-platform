/**
 * Tests for the incident record.
 *
 * `spec/data-model.md` §9.3 declares the table. The assertions here cover the two
 * properties the record depends on: ids do not collide, and a control that cannot
 * write its evidence fails loudly rather than proceeding.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { testClock } from '../../test/harness/clock.ts';
import {
  InMemoryIncidentStore,
  NullIncidentStore,
  digestIp,
  incidentId,
} from './incidents.ts';
import type { IncidentDraft } from './incidents.ts';
import { isAddress, normaliseAddress } from './types.ts';

function draft(over: Partial<IncidentDraft> = {}): IncidentDraft {
  return {
    kind: 'content_rejected',
    severity: 'high',
    walletId: 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    refType: 'output',
    refId: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    detail: { why: 'test' },
    ...over,
  };
}

describe('incident ids', () => {
  test('carry the inc_ prefix the data model assigns', () => {
    const id = incidentId(Date.parse('2026-11-27T14:02:11.004Z'));
    assert.match(id, /^inc_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  test('use Crockford base32 with no I, L, O or U', () => {
    // spec/data-model.md §1.1: so that a transcribed id cannot be misread. An incident
    // id is often read aloud and typed into a query.
    for (let i = 0; i < 200; i += 1) {
      const body = incidentId(Date.now() + i).slice(4);
      assert.equal(/[ILOU]/.test(body), false, `id contains an ambiguous character: ${body}`);
    }
  });

  test('sort by creation time, so cursor pagination needs no secondary sort', () => {
    const early = incidentId(Date.parse('2026-11-27T14:00:00.000Z'));
    const later = incidentId(Date.parse('2026-11-27T15:00:00.000Z'));
    assert.ok(early < later, `${early} should sort before ${later}`);
  });

  test('do not collide within one millisecond', () => {
    // Two refusals in the same millisecond is an ordinary event under load, which is
    // when refusals cluster.
    const at = Date.parse('2026-11-27T14:02:11.004Z');
    const ids = new Set<string>();
    for (let i = 0; i < 20_000; i += 1) ids.add(incidentId(at));
    assert.equal(ids.size, 20_000, 'incident ids collided within a millisecond');
  });
});

describe('the in-memory store', () => {
  test('opens, acknowledges and closes', async () => {
    const clock = testClock();
    const store = new InMemoryIncidentStore(clock);
    const opened = await store.open(draft(), clock.nowMs());
    assert.equal(opened.state, 'open');
    assert.equal(opened.closedAt, null);

    await store.acknowledge(opened.id, clock.nowMs());
    assert.equal((await store.get(opened.id))?.state, 'acknowledged');

    clock.advance(60_000);
    await store.close(opened.id, clock.nowMs());
    const closed = await store.get(opened.id);
    assert.equal(closed?.state, 'closed');
    assert.equal(closed?.closedAt, clock.nowMs());
  });

  test('acknowledging a closed incident does not reopen it', async () => {
    const clock = testClock();
    const store = new InMemoryIncidentStore(clock);
    const opened = await store.open(draft(), clock.nowMs());
    await store.close(opened.id, clock.nowMs());
    await store.acknowledge(opened.id, clock.nowMs());
    assert.equal((await store.get(opened.id))?.state, 'closed');
  });

  test('listOpen is oldest first, so the queue cannot starve its own backlog', async () => {
    const clock = testClock();
    const store = new InMemoryIncidentStore(clock);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push((await store.open(draft(), clock.nowMs())).id);
      clock.advance(1000);
    }
    const open = await store.listOpen(10);
    assert.deepEqual(
      open.map((r) => r.id),
      ids,
      'newest-first would leave the oldest report unread forever',
    );
  });

  test('listOpen excludes closed and includes acknowledged', async () => {
    const clock = testClock();
    const store = new InMemoryIncidentStore(clock);
    const a = await store.open(draft(), clock.nowMs());
    const b = await store.open(draft(), clock.nowMs());
    await store.close(a.id, clock.nowMs());
    await store.acknowledge(b.id, clock.nowMs());
    const open = await store.listOpen(10);
    assert.deepEqual(open.map((r) => r.id), [b.id]);
  });

  test('an unknown id is an error, not a silent no-op', async () => {
    const store = new InMemoryIncidentStore(testClock());
    await assert.rejects(() => store.acknowledge('inc_nope', 0), /no such incident/);
    await assert.rejects(() => store.close('inc_nope', 0), /no such incident/);
    assert.equal(await store.get('inc_nope'), null);
  });
});

describe('the null store throws on every use', () => {
  test('every method throws with an actionable message', async () => {
    const store = new NullIncidentStore();
    for (const call of [
      () => store.open(),
      () => store.acknowledge(),
      () => store.close(),
      () => store.get(),
      () => store.listOpen(),
    ]) {
      await assert.rejects(call, /no incident store configured/);
    }
  });

  test('the open() message says how to fix the configuration', async () => {
    // A control whose evidence goes nowhere should surface on the first refusal, not at
    // the first audit.
    const store = new NullIncidentStore();
    await assert.rejects(() => store.open(), /GATES\.md G-10/);
  });
});

describe('ip digests', () => {
  test('a short salt is refused, because a short salt is reversible', async () => {
    // An IPv4 digest with a guessable salt is reversible by enumerating four billion
    // addresses, which takes minutes.
    await assert.rejects(() => digestIp('203.0.113.9', 'short'), /at least 16 characters/);
  });

  test('the same address and salt give the same digest, so counting works', async () => {
    const salt = 'a'.repeat(32);
    assert.equal(await digestIp('203.0.113.9', salt), await digestIp('203.0.113.9', salt));
  });

  test('different addresses give different digests', async () => {
    const salt = 'a'.repeat(32);
    assert.notEqual(await digestIp('203.0.113.9', salt), await digestIp('203.0.113.10', salt));
  });

  test('a different salt gives a different digest, so one deployment cannot link another', async () => {
    assert.notEqual(
      await digestIp('203.0.113.9', 'a'.repeat(32)),
      await digestIp('203.0.113.9', 'b'.repeat(32)),
    );
  });

  test('whitespace does not create a second bucket', async () => {
    const salt = 'a'.repeat(32);
    assert.equal(await digestIp(' 203.0.113.9 ', salt), await digestIp('203.0.113.9', salt));
  });

  test('a digest is 64 hex characters, matching audit_log.ip_digest', async () => {
    // spec/data-model.md §9.2 declares char(64).
    assert.match(await digestIp('203.0.113.9', 'a'.repeat(32)), /^[0-9a-f]{64}$/);
  });
});

describe('address normalisation', () => {
  test('case and whitespace collapse to one key', () => {
    // Two buckets for one address means two rate limits and two sanctions screens, one
    // of which is a miss.
    const mixed = '  0xAbCdEf0123456789aBcDeF0123456789AbCdEf01  ';
    assert.equal(normaliseAddress(mixed), '0xabcdef0123456789abcdef0123456789abcdef01');
  });

  test('the schema format is recognised, and near-misses are not', () => {
    assert.equal(isAddress('0x' + 'a'.repeat(40)), true);
    assert.equal(isAddress('0x' + 'A'.repeat(40)), true, 'checksummed input is still an address');
    assert.equal(isAddress('0x' + 'a'.repeat(39)), false);
    assert.equal(isAddress('0x' + 'a'.repeat(41)), false);
    assert.equal(isAddress('a'.repeat(40)), false, 'no 0x prefix');
    assert.equal(isAddress('0x' + 'g'.repeat(40)), false, 'not hex');
    assert.equal(isAddress(''), false);
  });
});
