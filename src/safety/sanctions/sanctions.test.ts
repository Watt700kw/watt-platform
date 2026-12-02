/**
 * Tests for sanctions screening.
 *
 * The central assertion concerns ordering: a sanctioned payer's settlement function is
 * never invoked. `policy.md` §5.2 explains why that is the only arrangement that
 * satisfies both the sanctions obligation and the `out_failed_is_free` constraint.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { testClock } from '../../../test/harness/clock.ts';
import { InMemoryIncidentStore } from '../incidents.ts';
import { normaliseAddress } from '../types.ts';
import {
  InMemoryWalletSanctionsStore,
  SANCTIONS_DEFAULTS,
  SanctionsScreener,
  screenThenSettle,
} from './screener.ts';
import { DenylistProvider, ScriptedSanctionsProvider } from './stub-provider.ts';
import type { SanctionsAction, SanctionsStatus } from './types.ts';
import { decide } from './types.ts';

const BAD = '0x' + '1'.repeat(40);
const FLAGGED = '0x' + '2'.repeat(40);
const GOOD = '0x' + '3'.repeat(40);

function build(provider: ScriptedSanctionsProvider | DenylistProvider) {
  const clock = testClock();
  const incidents = new InMemoryIncidentStore(clock);
  const screener = new SanctionsScreener({
    ...SANCTIONS_DEFAULTS,
    provider,
    incidents,
    clock,
    chainId: 4663,
    timeoutMs: 25,
  });
  return { clock, incidents, screener };
}

function scripted() {
  return new ScriptedSanctionsProvider(testClock())
    .set(BAD, 'blocked')
    .set(FLAGGED, 'flagged')
    .set(GOOD, 'clear');
}

describe('the ordering: screen before settle', () => {
  test('a sanctioned payer never reaches settlement', async () => {
    const { screener } = build(scripted());
    let settleCalled = false;
    const result = await screenThenSettle({
      screener,
      payerAddress: BAD,
      walletId: null,
      settle: async () => {
        settleCalled = true;
        return 'dep_1';
      },
    });

    assert.equal(result.settled, false);
    assert.equal(
      settleCalled,
      false,
      'the settlement function ran for a sanctioned payer; there is now money to return',
    );
    if (!result.settled) {
      assert.equal(result.outcome.errorCode, 'wallet_sanctioned');
      assert.equal(result.outcome.httpStatus, 403);
    }
  });

  test('a clear payer settles', async () => {
    const { screener } = build(scripted());
    const result = await screenThenSettle({
      screener,
      payerAddress: GOOD,
      walletId: null,
      settle: async () => 'dep_1',
    });
    assert.equal(result.settled, true);
    if (result.settled) assert.equal(result.value, 'dep_1');
  });

  test('a screening failure does not settle', async () => {
    // Fail-closed: an unscreened address must not move value.
    const { screener } = build(scripted().fail('vendor 503'));
    let settleCalled = false;
    const result = await screenThenSettle({
      screener,
      payerAddress: GOOD,
      walletId: null,
      settle: async () => {
        settleCalled = true;
        return 'dep_1';
      },
    });
    assert.equal(result.settled, false);
    assert.equal(settleCalled, false);
    if (!result.settled) assert.equal(result.finding.status, 'unchecked');
  });

  test('a screening timeout does not settle', async () => {
    const { screener } = build(scripted().hang());
    let settleCalled = false;
    const result = await screenThenSettle({
      screener,
      payerAddress: GOOD,
      walletId: null,
      settle: async () => {
        settleCalled = true;
        return 'x';
      },
    });
    assert.equal(result.settled, false);
    assert.equal(settleCalled, false);
  });

  test('the payer is screened before a wallet row exists', async () => {
    // The address is known before anything else is, so there is a screenable
    // identifier before anything is delivered.
    const { screener, incidents } = build(scripted());
    const result = await screenThenSettle({
      screener,
      payerAddress: BAD,
      walletId: null,
      settle: async () => 'never',
    });
    assert.equal(result.settled, false);
    const row = incidents.all()[0];
    assert.equal(row?.kind, 'sanctions_hit');
    assert.equal(row?.walletId, null);
    assert.equal(row?.detail['address'], normaliseAddress(BAD));
  });
});

describe('the decision matrix', () => {
  const actions: SanctionsAction[] = ['deposit', 'payout', 'x402_settle', 'service'];

  test('blocked refuses every action, including service', async () => {
    for (const action of actions) {
      const outcome = decide('blocked', action);
      assert.equal(outcome.allowed, false, action);
      assert.equal(outcome.freezeWallet, true, action);
      assert.equal(outcome.incidentSeverity, 'critical', action);
    }
  });

  test('unchecked refuses money in both directions and allows service', async () => {
    for (const action of ['deposit', 'payout', 'x402_settle'] as const) {
      assert.equal(decide('unchecked', action).allowed, false, action);
    }
    assert.equal(
      decide('unchecked', 'service').allowed,
      true,
      'a screening outage must not stop delivery for customers whose money already screened',
    );
  });

  test('flagged holds the payout and allows the rest', async () => {
    assert.equal(decide('flagged', 'payout').allowed, false);
    assert.equal(decide('flagged', 'payout').freezeWallet, false, 'a flag is not a determination');
    for (const action of ['deposit', 'x402_settle', 'service'] as const) {
      assert.equal(decide('flagged', action).allowed, true, action);
      assert.equal(decide('flagged', action).incidentSeverity, 'medium', action);
    }
  });

  test('clear allows everything and raises nothing', async () => {
    for (const action of actions) {
      assert.equal(decide('clear', action).allowed, true, action);
      assert.equal(decide('clear', action).incidentSeverity, null, action);
    }
  });

  test('every refusal is 403 wallet_sanctioned and never a 402', async () => {
    // spec/errors.md §11: 402 is money, 403 is "valid credential, not allowed". A
    // sanctions refusal is the latter, and must not look like a balance problem.
    for (const status of ['blocked', 'unchecked', 'flagged'] as const) {
      for (const action of actions) {
        const outcome = decide(status, action);
        if (outcome.allowed) continue;
        assert.equal(outcome.httpStatus, 403, `${status}/${action}`);
        assert.equal(outcome.errorCode, 'wallet_sanctioned', `${status}/${action}`);
      }
    }
  });
});

describe('a blocked payment leaves nothing to return', () => {
  test('the refusal reports no settlement, so no refund is owed or possible', async () => {
    /* policy.md §5.1 and §5.2 together: a blocked output refunds the payer, because
     * refusing to deliver must not be a revenue source. A sanctioned payer is the one
     * exception, and it works only because nothing was ever taken. This test keeps
     * the two rules consistent. */
    const { screener } = build(scripted());
    const result = await screenThenSettle({
      screener,
      payerAddress: BAD,
      walletId: null,
      settle: async () => ({ depositId: 'dep_1', creditedUc: 3000 }),
    });
    assert.equal(result.settled, false);
    // There is no deposit, so there is no balance, so there is no refund to post and no
    // `blocked` output row to satisfy `out_failed_is_free` for.
    assert.ok(!('value' in result));
  });
});

describe('a determination is persisted, so the cached column has a writer', () => {
  /**
   * Guards across the product read `wallets.sanctions_status`. Without a writer it
   * would stay `'unchecked'` for the life of a wallet. These tests cover the port that
   * writes it.
   */
  function withStore(provider: ScriptedSanctionsProvider) {
    const clock = testClock();
    const wallets = new InMemoryWalletSanctionsStore();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider,
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
      wallets,
    });
    return { screener, wallets, clock };
  }

  test('a determination is written for a known wallet', async () => {
    const { screener, wallets, clock } = withStore(scripted());
    await screener.check(BAD, 'x402_settle', 'wal_1');
    assert.deepEqual(wallets.rows.get('wal_1'), { status: 'blocked', checkedAtMs: clock.nowMs() });
  });

  test('clear and flagged are both written, not only blocked', async () => {
    const { screener, wallets } = withStore(scripted());
    await screener.check(GOOD, 'deposit', 'wal_good');
    await screener.check(FLAGGED, 'deposit', 'wal_flagged');
    assert.equal(wallets.rows.get('wal_good')?.status, 'clear');
    assert.equal(wallets.rows.get('wal_flagged')?.status, 'flagged');
  });

  test('unchecked is never written, so an outage cannot overwrite a good determination', async () => {
    // `unchecked` records a failure to screen, not a finding about the address.
    const provider = scripted();
    const { screener, wallets } = withStore(provider);
    await screener.check(GOOD, 'deposit', 'wal_1');
    assert.equal(wallets.rows.get('wal_1')?.status, 'clear');

    provider.fail('vendor down');
    screener.invalidate(GOOD);
    const outcome = await screener.check(GOOD, 'deposit', 'wal_1');
    assert.equal(outcome.finding.status, 'unchecked');
    assert.equal(
      wallets.rows.get('wal_1')?.status,
      'clear',
      'a vendor outage overwrote a good determination with the record of the outage',
    );
  });

  test('an x402 payer with no wallet row yet is still screened', async () => {
    // The port is nullable so that a live screen is never skipped for want of somewhere
    // to cache it.
    const { screener, wallets } = withStore(scripted());
    const outcome = await screener.check(BAD, 'x402_settle', null);
    assert.equal(outcome.allowed, false);
    assert.equal(wallets.rows.size, 0);
  });

  test('a failed write does not refuse the request', async () => {
    // The live screen has already happened, and the decision does not depend on the
    // cache. Failing here would turn a cache problem into a refused payment.
    const clock = testClock();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider: scripted(),
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
      wallets: {
        record: async () => {
          throw new Error('wallets table unavailable');
        },
      },
    });
    const outcome = await screener.check(GOOD, 'deposit', 'wal_1');
    assert.equal(outcome.allowed, true, 'a cache write failure refused a clear address');
  });

  test('with no store configured nothing is written and nothing breaks', async () => {
    const { screener } = build(scripted());
    assert.equal(SANCTIONS_DEFAULTS.wallets, null);
    const outcome = await screener.check(GOOD, 'deposit', 'wal_1');
    assert.equal(outcome.allowed, true);
  });
});

describe('the outbound direction is never answered from cache', () => {
  /**
   * A determination cached for the TTL means a sanctions-list update is not instant, so
   * an address listed after it was last screened could still take value off the
   * platform until the entry expired.
   *
   * `payout` therefore reads no cache. The asymmetry is reversibility: accepting funds
   * from a newly listed address is recoverable because the operator holds the money;
   * sending funds to one is not.
   */
  function counting() {
    let calls = 0;
    const inner = scripted();
    const clock = testClock();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider: {
        name: 'counting',
        screen: async (a: string, c: number, sig: AbortSignal) => {
          calls += 1;
          return inner.screen(a, c, sig);
        },
      },
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
    });
    return { screener, clock, inner, calls: () => calls };
  }

  test('a payout re-screens every time, inside the TTL', async () => {
    const { screener, calls } = counting();
    for (let i = 0; i < 5; i += 1) await screener.check(GOOD, 'payout', 'wal_1');
    assert.equal(calls(), 5, 'a payout was answered from cache');
  });

  test('the inbound paths still cache, so the x402 hot path keeps one call', async () => {
    for (const action of ['deposit', 'x402_settle', 'service'] as const) {
      const { screener, calls } = counting();
      for (let i = 0; i < 5; i += 1) await screener.check(GOOD, action, 'wal_1');
      assert.equal(calls(), 1, `${action} stopped caching`);
    }
  });

  test('an address listed after the last screen is refused on the next payout', async () => {
    // The full scenario.
    const { screener, inner, calls } = counting();

    // Screened clean on the way in, and cached.
    assert.equal((await screener.check(GOOD, 'deposit', 'wal_1')).allowed, true);
    assert.equal(calls(), 1);

    // The list updates. Nothing in this test invalidates the cache (see G-17).
    inner.set(GOOD, 'blocked');

    // Inbound still sees the stale answer. That is the accepted exposure window.
    assert.equal((await screener.check(GOOD, 'deposit', 'wal_1')).allowed, true);

    // Outbound does not. The money does not leave.
    const payout = await screener.check(GOOD, 'payout', 'wal_1');
    assert.equal(payout.allowed, false, 'a newly listed address was paid out from a stale cache');
    assert.equal(payout.errorCode, 'wallet_sanctioned');
  });

  test('a payout screen refreshes the cache for the inbound paths', async () => {
    // It does not read the cache; it still writes it.
    const { screener, inner } = counting();
    await screener.check(GOOD, 'deposit', 'wal_1');
    inner.set(GOOD, 'blocked');
    await screener.check(GOOD, 'payout', 'wal_1');
    assert.equal(
      (await screener.check(GOOD, 'deposit', 'wal_1')).allowed,
      false,
      'the payout screen did not refresh the cache it bypassed',
    );
  });

  test('a screening outage refuses a payout rather than allowing one', async () => {
    // decide('unchecked','payout') already refuses; this makes the cache agree with the
    // matrix instead of overriding it with a stale clear.
    const { screener, inner } = counting();
    await screener.check(GOOD, 'deposit', 'wal_1');
    inner.fail('vendor down');
    const payout = await screener.check(GOOD, 'payout', 'wal_1');
    assert.equal(payout.allowed, false);
    assert.equal(payout.finding.status, 'unchecked');
  });
});

describe('caching', () => {
  test('a determination is reused within the TTL', async () => {
    let calls = 0;
    const provider = new ScriptedSanctionsProvider(testClock());
    const wrapped = {
      name: 'counting',
      screen: async (a: string, c: number, s: AbortSignal) => {
        calls += 1;
        return provider.screen(a, c, s);
      },
    };
    const clock = testClock();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider: wrapped,
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
    });
    for (let i = 0; i < 10; i += 1) await screener.statusOf(GOOD);
    assert.equal(calls, 1, 'a vendor call on the hot path of every x402 request');

    clock.advance(SANCTIONS_DEFAULTS.cacheTtlMs + 1);
    await screener.statusOf(GOOD);
    assert.equal(calls, 2, 'the TTL did not expire');
  });

  test('a failure is not cached, so one vendor fault does not cause six hours of refusals', async () => {
    let calls = 0;
    const clock = testClock();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider: {
        name: 'flaky',
        screen: async () => {
          calls += 1;
          throw new Error('down');
        },
      },
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
    });
    await screener.statusOf(GOOD);
    await screener.statusOf(GOOD);
    assert.equal(calls, 2);
  });

  test('invalidate drops a determination so a list update takes effect', async () => {
    const provider = scripted();
    const { screener } = build(provider);
    assert.equal((await screener.statusOf(GOOD)).status, 'clear');
    provider.set(GOOD, 'blocked'); // the list updated
    assert.equal((await screener.statusOf(GOOD)).status, 'clear', 'cached, as designed');
    screener.invalidate(GOOD);
    assert.equal((await screener.statusOf(GOOD)).status, 'blocked');
  });

  test('address case cannot produce two determinations', async () => {
    // Two buckets, one of which is a miss. `normaliseAddress` is the only way in.
    const provider = scripted();
    const { screener } = build(provider);
    const upper = BAD.toUpperCase().replace('0X', '0x');
    assert.equal((await screener.statusOf(upper)).status, 'blocked');
    assert.equal((await screener.statusOf(BAD)).status, 'blocked');
  });
});

describe('the shipped denylist reports what it covers', () => {
  test('an empty list is reported as empty rather than as clear', async () => {
    const provider = new DenylistProvider({ clock: testClock() });
    assert.equal(provider.isEmpty(), true, 'GATES.md G-18 depends on this being detectable');
    // It still answers, so nothing breaks before a list is loaded.
    assert.equal((await provider.screen(BAD, 4663, new AbortController().signal)).status, 'clear');
  });

  test('a loaded list matches, case-insensitively, and records its version', async () => {
    const provider = new DenylistProvider({
      blocked: [BAD.toUpperCase().replace('0X', '0x')],
      flagged: [FLAGGED],
      listVersion: 'ofac-sdn-2026-11-27',
      clock: testClock(),
    });
    assert.equal(provider.isEmpty(), false);
    const signal = new AbortController().signal;
    const hit = await provider.screen(BAD, 4663, signal);
    assert.equal(hit.status, 'blocked');
    assert.deepEqual(hit.matched, ['watt-denylist:ofac-sdn-2026-11-27']);
    assert.equal((await provider.screen(FLAGGED, 4663, signal)).status, 'flagged');
    assert.equal((await provider.screen(GOOD, 4663, signal)).status, 'clear');
  });
});

describe('a provider returning nonsense is treated as a failure', () => {
  test('an unknown status becomes unchecked rather than being trusted', async () => {
    const clock = testClock();
    const screener = new SanctionsScreener({
      ...SANCTIONS_DEFAULTS,
      provider: {
        name: 'broken',
        screen: async () => ({
          status: 'probably_fine' as unknown as SanctionsStatus,
          matched: [],
          providerRef: null,
          checkedAtMs: clock.nowMs(),
        }),
      },
      incidents: new InMemoryIncidentStore(clock),
      clock,
      chainId: 4663,
      timeoutMs: 25,
    });
    const finding = await screener.statusOf(GOOD);
    assert.equal(finding.status, 'unchecked');
    assert.equal(decide(finding.status, 'x402_settle').allowed, false);
  });
});
