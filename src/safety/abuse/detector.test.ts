/**
 * Tests for rented-machine abuse detection.
 *
 * The two central claims are about what the detector will not do:
 *
 *   1. `terms.md` §5.1: no single signal, at any strength, kills a machine.
 *   2. `detector.ts`: compute shape alone never kills, however strong, because a pinned
 *      GPU with no interactive session is also what a legitimate overnight training
 *      run looks like. A detector that killed on that signal would kill paying
 *      customers.
 *
 * `terms.md` §3.1 says metered time up to a kill is charged, which gives the operator
 * a financial interest in detecting violations. These tests make the false-positive
 * bound a property of the code.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { testClock } from '../../../test/harness/clock.ts';
import { InMemoryIncidentStore } from '../incidents.ts';
import { DETECTOR_DEFAULTS, SIGNAL_FAMILY, createDetector } from './detector.ts';
import type { SignalId } from './detector.ts';
import { idleSample } from './telemetry.ts';
import type { InstanceSample } from './telemetry.ts';

function build() {
  const clock = testClock();
  const incidents = new InMemoryIncidentStore(clock);
  const detector = createDetector({ config: DETECTOR_DEFAULTS, incidents });
  return { clock, incidents, detector };
}

/** `count` one-minute samples, each built from `shape`. */
function series(count: number, shape: Partial<InstanceSample>): InstanceSample[] {
  const out: InstanceSample[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(idleSample({ ...shape, atMs: (i + 1) * 60_000, windowMs: 60_000 }));
  }
  return out;
}

/** A legitimate overnight training run: GPU pinned, nobody logged in, modest network. */
const TRAINING_RUN: Partial<InstanceSample> = {
  gpuUtilPerMille: 980,
  gpuMemUsedPerMille: 900,
  cpuUtilPerMille: 300,
  sshSessions: 0,
  notebookKernelsBusy: 0,
  egressBytes: 50_000_000,
  egressPackets: 40_000,
  distinctEgressHosts: 3,
};

const SCANNING: Partial<InstanceSample> = {
  gpuUtilPerMille: 20,
  distinctEgressHosts: 9_000,
  adminPortConnections: 4_000,
  egressBytes: 900_000,
  egressPackets: 20_000,
};

describe('compute shape alone never kills', () => {
  test('a legitimate training run is not killed, however long it runs', () => {
    const { detector } = build();
    for (const hours of [1, 4, 12, 48]) {
      const verdict = detector.evaluate(series(hours * 60, TRAINING_RUN));
      assert.notEqual(
        verdict.action,
        'kill',
        `a ${hours}h training run was killed on compute shape alone`,
      );
    }
  });

  test('the training run raises an alert and explains why it is not a kill', () => {
    // A human should see it. The machine must not be stopped.
    const { detector } = build();
    const verdict = detector.evaluate(series(120, TRAINING_RUN));
    assert.equal(verdict.action, 'alert');
    assert.match(verdict.reason, /indistinguishable from a legitimate training run/);
    assert.ok(verdict.signals.some((s) => s.id === 'sustained_compute'));
    assert.ok(verdict.signals.some((s) => s.id === 'non_interactive'));
  });

  test('a duty-cycled miner with no network evidence is not killed', () => {
    // Duty-cycling is evasion per terms.md §2.6, but it is still the GPU meter: one
    // observation of a busy machine, not two independent ones.
    const { detector } = build();
    const samples: InstanceSample[] = [];
    for (let i = 0; i < 120; i += 1) {
      samples.push(
        idleSample({
          atMs: (i + 1) * 60_000,
          windowMs: 60_000,
          gpuUtilPerMille: i % 2 === 0 ? 980 : 40,
          sshSessions: 0,
        }),
      );
    }
    const verdict = detector.evaluate(samples);
    assert.ok(verdict.signals.some((s) => s.id === 'duty_cycling'));
    assert.notEqual(verdict.action, 'kill');
    assert.equal(verdict.action, 'alert');
  });

  test('no single signal family kills, for any signal in the table', () => {
    // terms.md §5.1, asserted across every signal in the table.
    const isolated: Record<SignalId, Partial<InstanceSample>> = {
      sustained_compute: { gpuUtilPerMille: 990, sshSessions: 1 },
      duty_cycling: { gpuUtilPerMille: 0, sshSessions: 1 },
      non_interactive: { gpuUtilPerMille: 500, sshSessions: 0 },
      scan_fanout: { distinctEgressHosts: 9_000, egressBytes: 100, sshSessions: 1 },
      scan_admin_ports: { adminPortConnections: 4_000, sshSessions: 1 },
      pool_handshake: { poolConnections: 50, sshSessions: 1 },
      proxy_fanin: { distinctIngressHosts: 9_000, sshSessions: 1 },
      flood_shape: { egressPackets: 200_000_000, egressBytes: 100, sshSessions: 1 },
    };

    for (const [signalId, shape] of Object.entries(isolated) as Array<
      [SignalId, Partial<InstanceSample>]
    >) {
      const { detector } = build();
      const verdict = detector.evaluate(series(120, shape));
      const families = new Set(verdict.signals.map((s) => s.family));
      if (families.size > 1) continue; // not an isolated signal; covered elsewhere
      assert.notEqual(
        verdict.action,
        'kill',
        `${signalId} alone (family ${SIGNAL_FAMILY[signalId]}) killed a machine`,
      );
    }
  });

  test('an idle machine produces nothing', () => {
    const { detector } = build();
    const verdict = detector.evaluate(series(120, {}));
    assert.equal(verdict.action, 'none');
    assert.deepEqual(verdict.signals, []);
    assert.equal(verdict.incident, null);
  });

  test('a busy interactive notebook produces nothing', () => {
    const { detector } = build();
    const verdict = detector.evaluate(
      series(120, { gpuUtilPerMille: 970, notebookKernelsBusy: 1, distinctEgressHosts: 5 }),
    );
    // Pinned GPU, but somebody is driving it. sustained_compute fires; non_interactive
    // does not. One family, so no kill and no escalation.
    assert.notEqual(verdict.action, 'kill');
    assert.ok(!verdict.signals.some((s) => s.id === 'non_interactive'));
  });
});

describe('network shape can kill, because the evidence is the abuse', () => {
  test('a scanner is killed', () => {
    const { detector } = build();
    const verdict = detector.evaluate(series(30, SCANNING));
    assert.equal(verdict.action, 'kill', verdict.reason);
    const families = new Set(verdict.signals.filter((s) => s.strength === 'high').map((s) => s.family));
    assert.ok(families.size >= 2, `only ${[...families].join(',')} at high`);
  });

  test('a miner talking to a pool while pinning the GPU is killed', () => {
    const { detector } = build();
    const verdict = detector.evaluate(
      series(30, { ...TRAINING_RUN, poolConnections: 20 }),
    );
    assert.equal(verdict.action, 'kill', verdict.reason);
    assert.ok(verdict.signals.some((s) => s.id === 'pool_handshake'));
  });

  test('the incident kind distinguishes mining from scanning', async () => {
    const mining = build();
    const miningVerdict = await mining.detector.assess(
      series(30, { ...TRAINING_RUN, poolConnections: 20 }),
    );
    assert.equal(mining.incidents.all()[0]?.kind, 'mining_detected');
    assert.notEqual(miningVerdict.incidentId, null);

    const scanning = build();
    await scanning.detector.assess(series(30, SCANNING));
    assert.equal(scanning.incidents.all()[0]?.kind, 'scanning_detected');
  });

  test('compute shape alone is not recorded as mining', async () => {
    // Only a busy machine was detected, which is the product. Recording that as
    // `mining_detected` would put a false determination in the record.
    const { detector, incidents } = build();
    await detector.assess(series(120, TRAINING_RUN));
    assert.equal(incidents.all()[0]?.kind, 'rate_abuse');
  });
});

describe('a verdict needs enough observation', () => {
  test('a scanner seen for one minute is alerted, not killed', () => {
    const { detector } = build();
    const verdict = detector.evaluate(series(1, SCANNING));
    assert.equal(verdict.action, 'alert');
    assert.match(verdict.reason, /only \d+s of observation/);
  });

  test('too few samples cannot kill even over a long window', () => {
    const { detector } = build();
    // Two samples, each half an hour: plenty of elapsed time, almost no observation.
    const sparse: InstanceSample[] = [
      idleSample({ ...SCANNING, atMs: 1_800_000, windowMs: 1_800_000 }),
      idleSample({ ...SCANNING, atMs: 3_600_000, windowMs: 1_800_000 }),
    ];
    const verdict = detector.evaluate(sparse);
    assert.equal(verdict.action, 'alert');
    assert.ok(verdict.samples < DETECTOR_DEFAULTS.minSamples);
  });

  test('scanning kills sooner than mining, because the victim is somebody else', () => {
    const { detector } = build();
    // Eight minutes: past the urgent window, short of the ordinary one.
    const scan = detector.evaluate(series(8, SCANNING));
    assert.equal(scan.action, 'kill', scan.reason);

    const pool = detector.evaluate(series(8, { ...TRAINING_RUN, poolConnections: 20 }));
    assert.equal(pool.action, 'alert', pool.reason);

    // At twenty minutes the miner is killed too.
    assert.equal(detector.evaluate(series(20, { ...TRAINING_RUN, poolConnections: 20 })).action, 'kill');
  });

  test('an empty sample set is not a verdict', () => {
    const { detector } = build();
    const verdict = detector.evaluate([]);
    assert.equal(verdict.action, 'none');
    assert.equal(verdict.observedMs, 0);
  });
});

describe('a false positive is bounded by what the thresholds mean', () => {
  test('an ordinary workload pulling from a package registry is not a scan', () => {
    const { detector } = build();
    const verdict = detector.evaluate(
      series(120, {
        gpuUtilPerMille: 400,
        sshSessions: 1,
        distinctEgressHosts: 20,
        egressBytes: 2_000_000_000,
        egressPackets: 1_500_000,
      }),
    );
    assert.equal(verdict.action, 'none', verdict.reason);
  });

  test('a large data transfer to few hosts is not a flood', () => {
    // High packet rate, but the packets are carrying something.
    const { detector } = build();
    const verdict = detector.evaluate(
      series(60, {
        sshSessions: 1,
        distinctEgressHosts: 2,
        egressPackets: 90_000_000,
        egressBytes: 120_000_000_000,
      }),
    );
    assert.ok(!verdict.signals.some((s) => s.id === 'flood_shape'), verdict.reason);
  });

  test('contacting many hosts with real payloads is not a scan', () => {
    // A distributed training job or a CDN warm-up: fan-out with bytes behind it.
    const { detector } = build();
    const verdict = detector.evaluate(
      series(60, {
        sshSessions: 1,
        distinctEgressHosts: 500,
        egressBytes: 5_000_000_000,
        egressPackets: 4_000_000,
      }),
    );
    assert.ok(!verdict.signals.some((s) => s.id === 'scan_fanout'), verdict.reason);
  });
});

describe('the record a reviewer gets', () => {
  test('every signal carries the measurement that fired it', async () => {
    const { detector, incidents } = build();
    await detector.assess(series(30, SCANNING));
    const detail = incidents.all()[0]?.detail ?? {};
    const signals = detail['signals'] as Array<{ id: string; observed: Record<string, number> }>;
    assert.ok(signals.length > 0);
    for (const signal of signals) {
      assert.ok(
        Object.keys(signal.observed).length > 0,
        `${signal.id} recorded no measurement, so the decision cannot be reviewed`,
      );
    }
    assert.equal(detail['action'], 'kill');
    assert.equal(incidents.all()[0]?.refType, 'instance');
  });

  test('a watch verdict opens no incident', () => {
    const { detector } = build();
    const verdict = detector.evaluate(
      series(120, { distinctEgressHosts: 100, egressBytes: 1_000, sshSessions: 1 }),
    );
    assert.equal(verdict.action, 'watch');
    assert.equal(verdict.incident, null);
  });
});
