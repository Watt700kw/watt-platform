/**
 * The pieces of the community-hosts module that need no database: the host's share, the
 * confirmed-seconds cap, and the checks on what a host sends.
 *
 * The share is fuzzed for one property: a host never earns more than its share of what
 * was charged, over any cadence of charges. Rounding each charge's share up separately
 * would overpay a host a micro-credit a tick; rounding the cumulative share and taking the
 * difference rounds once.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { hostShareDeltaUc, hostShareUc } from '../ledger/money.ts';
import { confirmedSeconds } from '../compute/metering.ts';
import { HOST_SHARE_BPS } from './constants.ts';
import { bareKeyLines } from './jobs.ts';
import { machineStateOf } from './provider.ts';
import { jobRow } from './store.ts';
import { agentVersionAtLeast, compareVersions, isPublicIpv4 } from './validate.ts';
import { sshKeyLine } from './testing.ts';

/** A deterministic generator, so a failure is reproducible from its seed. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
}

describe('the host’s share', () => {
  test('is three quarters, rounded up once, and never more than the charge', () => {
    assert.equal(hostShareUc(525, HOST_SHARE_BPS), 394);
    assert.equal(hostShareUc(0, HOST_SHARE_BPS), 0);
    assert.equal(hostShareUc(1, HOST_SHARE_BPS), 1);
    assert.equal(hostShareUc(40_000_000, HOST_SHARE_BPS), 30_000_000);
    for (let base = 0; base < 2_000; base += 1) assert.ok(hostShareUc(base, HOST_SHARE_BPS) <= base);
  });

  test('over any cadence of charges, the shares sum to the share of the total, never more', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = generator(seed);
      let base = 0;
      let paid = 0;
      let perChargeCeil = 0;
      const charges = 1 + (next() % 400);
      for (let i = 0; i < charges; i += 1) {
        const charge = next() % 5_000;
        paid += hostShareDeltaUc(HOST_SHARE_BPS, base, base + charge);
        perChargeCeil += hostShareUc(charge, HOST_SHARE_BPS);
        base += charge;
        assert.ok(paid <= base, `seed ${String(seed)}: the host earned more than was charged`);
      }
      assert.equal(paid, hostShareUc(base, HOST_SHARE_BPS), `seed ${String(seed)}: the shares did not telescope`);
      assert.ok(paid * 10_000 < base * HOST_SHARE_BPS + 10_000, `seed ${String(seed)}: more than a micro-credit over the exact share`);
      assert.ok(paid <= perChargeCeil, 'rounding once never pays more than rounding every charge');
    }
  });

  test('an earning base never runs backwards', () => {
    assert.throws(() => hostShareDeltaUc(HOST_SHARE_BPS, 10, 9));
    assert.throws(() => hostShareUc(10, 10_001));
  });
});

describe('confirmed seconds', () => {
  const answered = '2026-12-01T10:00:00.000Z';

  test('are zero before the first good heartbeat, and capped at the last good one', () => {
    assert.equal(confirmedSeconds(answered, '2026-12-01T10:05:00.000Z', { lastGoodAt: null, unconfirmedMs: 0 }), 0);
    assert.equal(
      confirmedSeconds(answered, '2026-12-01T10:05:00.000Z', { lastGoodAt: '2026-12-01T10:00:45.000Z', unconfirmedMs: 0 }),
      45,
    );
    // The meter's own instant still caps it: a heartbeat stamped after the read bills nothing extra.
    assert.equal(
      confirmedSeconds(answered, '2026-12-01T10:00:30.000Z', { lastGoodAt: '2026-12-01T10:00:45.000Z', unconfirmedMs: 0 }),
      30,
    );
  });

  test('never decrease when a gap is recorded: the gap moves the last good heartbeat and the unconfirmed time together', () => {
    const before = confirmedSeconds(answered, '2026-12-01T10:02:00.000Z', {
      lastGoodAt: '2026-12-01T10:00:30.000Z',
      unconfirmedMs: 0,
    });
    // A 45-second gap, then good again at 10:01:15.
    const after = confirmedSeconds(answered, '2026-12-01T10:02:00.000Z', {
      lastGoodAt: '2026-12-01T10:01:15.000Z',
      unconfirmedMs: 45_000,
    });
    assert.equal(before, 30);
    assert.equal(after, 30);
  });
});

describe('what a host sends', () => {
  test('only a public unicast address is one a customer can reach', () => {
    for (const address of ['45.10.1.2', '8.8.4.4', '100.63.0.1', '172.32.0.1', '198.20.0.1']) {
      assert.equal(isPublicIpv4(address), true, address);
    }
    for (const address of [
      '10.0.0.1',
      '127.0.0.1',
      '0.1.2.3',
      '100.64.0.1',
      '169.254.1.1',
      '172.16.0.1',
      '192.168.1.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.9',
      '224.0.0.1',
      '255.255.255.255',
      '1.2.3.256',
      '01.2.3.4',
      '1.2.3',
    ]) {
      assert.equal(isPublicIpv4(address), false, address);
    }
  });

  test('versions compare part by part, and a pre-release suffix is not compared', () => {
    assert.equal(compareVersions('1.17.8', '1.17.10'), -1);
    assert.equal(compareVersions('12.4', '12.4.0'), 0);
    assert.equal(compareVersions('2', '1.99'), 1);
    assert.equal(agentVersionAtLeast('0.1.0-rc.1', '0.1.0'), true);
    assert.equal(agentVersionAtLeast('0.0.9', '0.1.0'), false);
  });

  test('a customer key reaches a host bare: no comment, and a line with options is refused', () => {
    const [bare] = bareKeyLines([sshKeyLine(3)]);
    assert.match(bare ?? '', /^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    assert.throws(() => bareKeyLines([`command="/bin/sh" ${sshKeyLine(3)}`]));
    assert.throws(() => bareKeyLines(['ssh-dss AAAAB3NzaC1kc3MAAACBAP']));
  });
});

describe('where a job is, in the lifecycle’s words', () => {
  const base = {
    id: 'hjb_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    kind: 'rental',
    instance_id: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    host_id: 'hst_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    machine_id: 'hmc_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    gpu_id: 'hgp_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    state: 'running',
    desired_state: 'running',
    share_bps: HOST_SHARE_BPS,
    ssh_port: 40001,
    image_ref: 'registry.example/watt-rental@sha256:ab',
    public_keys: '',
    vcpus: 8,
    ram_gb: 48,
    disk_gb: 200,
    check_nonce: 'a'.repeat(32),
    container_id: 'c-1',
    earning_base_uc: 0,
    probe_failures_count: 0,
    unconfirmed_ms: 0,
    assigned_at: '2026-12-01T10:00:00.000Z',
    accept_by: '2026-12-01T10:01:00.000Z',
    running_by: '2026-12-01T10:10:00.000Z',
    accepted_at: null,
    started_at: '2026-12-01T10:00:20.000Z',
    probe_ok_at: null,
    last_probe_at: null,
    last_bad_at: null,
    last_good_at: null,
    stop_ordered_at: null,
    ended_at: null,
    end_reason: null,
    removed_at: null,
  };
  const at = Date.parse('2026-12-01T10:00:30.000Z');

  test('running only once the platform’s own probe reached it, whatever the agent said', () => {
    assert.equal(machineStateOf(jobRow(base), at), 'provisioning', 'the agent says running; nobody has seen it');
    assert.equal(machineStateOf(jobRow({ ...base, probe_ok_at: '2026-12-01T10:00:25.000Z' }), at), 'running');
  });

  test('gone once ended, ordered removed, or past a deadline', () => {
    assert.equal(machineStateOf(jobRow({ ...base, ended_at: base.started_at, end_reason: 'host_lost' }), at), 'gone');
    assert.equal(machineStateOf(jobRow({ ...base, state: 'assigned' }), Date.parse('2026-12-01T10:02:00.000Z')), 'gone');
    assert.equal(machineStateOf(jobRow({ ...base, state: 'starting' }), Date.parse('2026-12-01T10:11:00.000Z')), 'gone');
  });
});
