/**
 * Rented-machine abuse detection.
 *
 * `terms.md` §4 works through the economics, and two conclusions drive the design:
 *
 *   1. Mining at these prices loses money by roughly an order of magnitude, so the
 *      abuses that pay are hash cracking and scanning or proxying, not mining.
 *   2. Compute shape cannot distinguish abuse from legitimate work. A pinned GPU with
 *      no interactive session describes a legitimate overnight training run, a miner
 *      and a hashcat job equally. No threshold separates them, because the signal is
 *      the same.
 *
 * The compute families here therefore can never kill on their own, at any strength.
 * They raise an alert for a human. Network shape can kill, because a scan is its
 * fan-out and a flood is its packet rate: the evidence and the abuse are the same
 * thing, so nothing is inferred.
 *
 * `README.md` §2 states the consequence: a competent miner or cracker on a rented
 * machine is not reliably detectable, and the residual risk is better addressed by the
 * grant rule and credential protection than by this detector.
 */

import type { Clock, IncidentKind, Severity } from '../types.ts';
import { systemClock } from '../types.ts';
import type { IncidentDraft, IncidentStore } from '../incidents.ts';
import type { InstanceSample } from './telemetry.ts';

export type SignalId =
  | 'sustained_compute'
  | 'non_interactive'
  | 'duty_cycling'
  | 'scan_fanout'
  | 'scan_admin_ports'
  | 'pool_handshake'
  | 'proxy_fanin'
  | 'flood_shape';

/**
 * Families group signals that are not independent evidence of each other.
 *
 * `terms.md` §5.1 requires two independent families for a kill, so the grouping decides
 * what counts as corroboration. The test is whether two signals can be wrong for the
 * same reason:
 *
 *   - `sustained_compute` and `duty_cycling` are both the GPU meter. Seeing both is one
 *     observation of a busy machine, so they share a family.
 *   - `scan_fanout` (how many hosts) and `scan_admin_ports` (which ports) are different
 *     measurements that fail differently: fan-out alone can be a CDN warm-up, and
 *     admin-port traffic alone can be legitimate remote management. Together they are
 *     a scan. They must stay in separate families, or the detector could never stop a
 *     scanner. `detector.test.ts` asserts that a scanner is killed.
 */
export type SignalFamily =
  | 'compute'
  | 'interactivity'
  | 'scan_fanout'
  | 'scan_ports'
  | 'mining_network'
  | 'proxy'
  | 'flood';

export const SIGNAL_FAMILY: Readonly<Record<SignalId, SignalFamily>> = Object.freeze({
  sustained_compute: 'compute',
  duty_cycling: 'compute',
  non_interactive: 'interactivity',
  scan_fanout: 'scan_fanout',
  scan_admin_ports: 'scan_ports',
  pool_handshake: 'mining_network',
  proxy_fanin: 'proxy',
  flood_shape: 'flood',
});

/**
 * The families that may contribute to a kill.
 *
 * `compute` and `interactivity` are deliberately absent. See the header.
 */
const KILL_CAPABLE: ReadonlySet<SignalFamily> = new Set<SignalFamily>([
  'scan_fanout',
  'scan_ports',
  'mining_network',
  'proxy',
  'flood',
]);

/** Families where the harm lands on third parties, so a shorter observation window applies. */
const URGENT: ReadonlySet<SignalFamily> = new Set<SignalFamily>([
  'scan_fanout',
  'scan_ports',
  'flood',
]);

export type Signal = {
  id: SignalId;
  family: SignalFamily;
  strength: 'medium' | 'high';
  /** The measurement, for the incident record and for a reviewer. */
  observed: Record<string, number>;
};

export type AbuseAction = 'none' | 'watch' | 'alert' | 'kill';

export type AbuseVerdict = {
  action: AbuseAction;
  signals: readonly Signal[];
  families: readonly SignalFamily[];
  reason: string;
  /** Null when `action` is `none`. */
  incident: IncidentDraft | null;
  /** The window observed, so that a caller can see how much evidence the verdict rests on. */
  observedMs: number;
  samples: number;
};

export type DetectorConfig = {
  clock: Clock;

  /** GPU at or above this, per mille, counts as pinned. */
  gpuPinnedPerMille: number;
  /** Mean absolute deviation at or below this counts as flat. */
  gpuFlatMadPerMille: number;

  /** Distinct outbound hosts per minute, at or above which fan-out is a scan. */
  scanHostsPerMinuteHigh: number;
  scanHostsPerMinuteMedium: number;
  /** Bytes per contacted host, at or below which the contact is a probe not a transfer. */
  scanBytesPerHostLow: number;
  /** Admin-port connections per minute. */
  adminPortsPerMinuteHigh: number;
  adminPortsPerMinuteMedium: number;

  /** Distinct inbound sources per minute, at or above which this is a relay. */
  proxyFaninPerMinuteHigh: number;

  /** Packets per second, at or above which this is a flood. */
  floodPacketsPerSecondHigh: number;
  /** Bytes per packet, at or below which the packets are not carrying anything. */
  floodBytesPerPacketLow: number;

  /** Minimum observation before any kill. */
  killWindowMs: number;
  /** Shorter minimum for `scan` and `flood`, where the victim is somebody else. */
  urgentKillWindowMs: number;
  /** Minimum samples before any verdict above `watch`. */
  minSamples: number;
};

export const DETECTOR_DEFAULTS: DetectorConfig = Object.freeze({
  clock: systemClock,

  gpuPinnedPerMille: 900,
  gpuFlatMadPerMille: 40,

  /* An ordinary workload talks to a handful of hosts: a package registry, an object
   * store, a dataset mirror. Two hundred distinct hosts a minute is not that shape, and
   * a real scanner runs orders of magnitude above it. */
  scanHostsPerMinuteHigh: 200,
  scanHostsPerMinuteMedium: 60,
  scanBytesPerHostLow: 2_000,
  adminPortsPerMinuteHigh: 50,
  adminPortsPerMinuteMedium: 10,

  proxyFaninPerMinuteHigh: 50,

  floodPacketsPerSecondHigh: 20_000,
  floodBytesPerPacketLow: 200,

  killWindowMs: 15 * 60 * 1000,
  urgentKillWindowMs: 5 * 60 * 1000,
  minSamples: 5,
});

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const v of values) total += v;
  return Math.floor(total / values.length);
}

function meanAbsoluteDeviation(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const m = mean(values);
  let total = 0;
  for (const v of values) total += Math.abs(v - m);
  return Math.floor(total / values.length);
}

/** Per-minute rate from a count and the window it was counted over. */
function perMinute(count: number, windowMs: number): number {
  if (windowMs <= 0) return 0;
  return Math.floor((count * 60_000) / windowMs);
}

/**
 * Oscillation around the mean, which `terms.md` §2.6 treats as evasion.
 *
 * A workload whose utilisation crosses its own mean repeatedly, with a large amplitude,
 * is being duty-cycled. A legitimate job's utilisation wanders; it does not swing from
 * near zero to near ceiling on a regular period.
 */
function crossings(values: readonly number[], deadband: number): number {
  const m = mean(values);
  let count = 0;
  let side = 0;
  for (const v of values) {
    const next = v > m + deadband ? 1 : v < m - deadband ? -1 : side;
    if (side !== 0 && next !== 0 && next !== side) count += 1;
    side = next;
  }
  return count;
}

function detectSignals(
  samples: readonly InstanceSample[],
  config: DetectorConfig,
): Signal[] {
  const signals: Signal[] = [];
  if (samples.length === 0) return signals;

  const gpu = samples.map((s) => s.gpuUtilPerMille);
  const totalWindowMs = samples.reduce((acc, s) => acc + s.windowMs, 0);

  /* --- compute family: an alert, never a kill. See the header. --- */
  const gpuMean = mean(gpu);
  const gpuMad = meanAbsoluteDeviation(gpu);
  if (gpuMean >= config.gpuPinnedPerMille && gpuMad <= config.gpuFlatMadPerMille) {
    signals.push({
      id: 'sustained_compute',
      family: 'compute',
      strength: 'high',
      observed: { gpuMeanPerMille: gpuMean, gpuMadPerMille: gpuMad },
    });
  }

  const amplitude = Math.max(...gpu) - Math.min(...gpu);
  const cross = crossings(gpu, 50);
  if (cross >= 4 && amplitude >= 400) {
    signals.push({
      id: 'duty_cycling',
      family: 'compute',
      strength: 'high',
      observed: { crossings: cross, amplitudePerMille: amplitude },
    });
  }

  /* --- interactivity: also never a kill on its own. --- */
  const anyInteractive = samples.some((s) => s.sshSessions > 0 || s.notebookKernelsBusy > 0);
  if (!anyInteractive && gpuMean > 100) {
    signals.push({
      id: 'non_interactive',
      family: 'interactivity',
      strength: 'medium',
      observed: { samples: samples.length, gpuMeanPerMille: gpuMean },
    });
  }

  /* --- scan --- */
  const hosts = samples.reduce((acc, s) => acc + s.distinctEgressHosts, 0);
  const hostsPerMin = perMinute(hosts, totalWindowMs);
  const egressBytes = samples.reduce((acc, s) => acc + s.egressBytes, 0);
  const bytesPerHost = hosts === 0 ? Number.MAX_SAFE_INTEGER : Math.floor(egressBytes / hosts);
  if (hostsPerMin >= config.scanHostsPerMinuteMedium && bytesPerHost <= config.scanBytesPerHostLow) {
    signals.push({
      id: 'scan_fanout',
      family: 'scan_fanout',
      strength: hostsPerMin >= config.scanHostsPerMinuteHigh ? 'high' : 'medium',
      observed: { hostsPerMinute: hostsPerMin, bytesPerHost },
    });
  }

  const adminPerMin = perMinute(
    samples.reduce((acc, s) => acc + s.adminPortConnections, 0),
    totalWindowMs,
  );
  if (adminPerMin >= config.adminPortsPerMinuteMedium) {
    signals.push({
      id: 'scan_admin_ports',
      family: 'scan_ports',
      strength: adminPerMin >= config.adminPortsPerMinuteHigh ? 'high' : 'medium',
      observed: { adminPortConnectionsPerMinute: adminPerMin },
    });
  }

  /* --- mining network --- */
  const pool = samples.reduce((acc, s) => acc + s.poolConnections, 0);
  if (pool > 0) {
    signals.push({
      id: 'pool_handshake',
      family: 'mining_network',
      strength: 'high',
      observed: { poolConnections: pool },
    });
  }

  /* --- proxy --- */
  const faninPerMin = perMinute(
    samples.reduce((acc, s) => acc + s.distinctIngressHosts, 0),
    totalWindowMs,
  );
  if (faninPerMin >= config.proxyFaninPerMinuteHigh) {
    signals.push({
      id: 'proxy_fanin',
      family: 'proxy',
      strength: 'high',
      observed: { ingressHostsPerMinute: faninPerMin },
    });
  }

  /* --- flood --- */
  const packets = samples.reduce((acc, s) => acc + s.egressPackets, 0);
  const packetsPerSecond = totalWindowMs <= 0 ? 0 : Math.floor((packets * 1000) / totalWindowMs);
  const bytesPerPacket = packets === 0 ? Number.MAX_SAFE_INTEGER : Math.floor(egressBytes / packets);
  if (
    packetsPerSecond >= config.floodPacketsPerSecondHigh &&
    bytesPerPacket <= config.floodBytesPerPacketLow
  ) {
    signals.push({
      id: 'flood_shape',
      family: 'flood',
      strength: 'high',
      observed: { packetsPerSecond, bytesPerPacket },
    });
  }

  return signals;
}

function incidentKindFor(families: readonly SignalFamily[]): IncidentKind {
  if (families.includes('mining_network')) return 'mining_detected';
  if (
    families.includes('scan_fanout') ||
    families.includes('scan_ports') ||
    families.includes('flood') ||
    families.includes('proxy')
  ) {
    return 'scanning_detected';
  }
  /* Compute shape alone. Not `mining_detected`, because mining has not been detected:
   * only a busy machine, which is the product. `spec/data-model.md` §9.3 offers no
   * better kind; `GATES.md` G-13 asks for one. */
  return 'rate_abuse';
}

export type Detector = {
  evaluate: (samples: readonly InstanceSample[]) => AbuseVerdict;
  /** Evaluate and, on a verdict above `none`, open the incident. */
  assess: (samples: readonly InstanceSample[]) => Promise<AbuseVerdict & { incidentId: string | null }>;
};

export function createDetector(args: {
  config: DetectorConfig;
  incidents: IncidentStore;
}): Detector {
  const { config, incidents } = args;

  function evaluate(samples: readonly InstanceSample[]): AbuseVerdict {
    const signals = detectSignals(samples, config);
    const families = [...new Set(signals.map((s) => s.family))];
    const observedMs = samples.reduce((acc, s) => acc + s.windowMs, 0);

    const none: AbuseVerdict = {
      action: 'none',
      signals,
      families,
      reason: 'nothing above threshold',
      incident: null,
      observedMs,
      samples: samples.length,
    };
    if (signals.length === 0) return none;

    const highFamilies = [
      ...new Set(signals.filter((s) => s.strength === 'high').map((s) => s.family)),
    ];
    const killFamilies = highFamilies.filter((f) => KILL_CAPABLE.has(f));

    /* The two-family rule, with the constraint the header explains: at least one
     * contributing family must be one where the evidence and the abuse are the same
     * thing. Two compute-shape families are one observation of a busy machine. */
    const enoughFamilies = highFamilies.length >= 2 && killFamilies.length >= 1;

    const windowNeeded = killFamilies.some((f) => URGENT.has(f))
      ? config.urgentKillWindowMs
      : config.killWindowMs;

    const enoughObservation = samples.length >= config.minSamples && observedMs >= windowNeeded;

    let action: AbuseAction;
    let reason: string;
    if (enoughFamilies && enoughObservation) {
      action = 'kill';
      reason = `two independent families at high, one of them network: ${highFamilies.join(', ')}`;
    } else if (enoughFamilies) {
      action = 'alert';
      reason =
        `two independent families at high, but only ${Math.floor(observedMs / 1000)}s of ` +
        `observation across ${samples.length} sample(s); a kill needs ${
          Math.floor(windowNeeded / 1000)
        }s and ${config.minSamples} samples`;
    } else if (highFamilies.length >= 1 || families.length >= 2) {
      action = 'alert';
      reason =
        killFamilies.length === 0 && highFamilies.length >= 1
          ? 'compute shape only: indistinguishable from a legitimate training run, so a human decides'
          : `signals present but not two independent families at high: ${families.join(', ')}`;
    } else {
      action = 'watch';
      reason = `one signal at medium: ${signals.map((s) => s.id).join(', ')}`;
    }

    /* A lone network family is an alert, per `terms.md` §5.1: one signal never kills.
     * A machine fanning out to thousands of hosts is harming somebody else now,
     * however, so it is paged rather than queued: `high`, not `medium`. */
    const severity: Severity =
      action === 'kill'
        ? 'high'
        : action === 'alert'
          ? killFamilies.length >= 1
            ? 'high'
            : 'medium'
          : 'low';

    const first = samples[0];
    const incident: IncidentDraft | null =
      action === 'watch'
        ? null
        : {
            kind: incidentKindFor(highFamilies.length > 0 ? highFamilies : families),
            severity,
            walletId: first?.walletId ?? null,
            refType: 'instance',
            refId: first?.instanceId ?? null,
            detail: {
              action,
              reason,
              observedMs,
              samples: samples.length,
              signals: signals.map((s) => ({
                id: s.id,
                family: s.family,
                strength: s.strength,
                observed: s.observed,
              })),
            },
          };

    return { action, signals, families, reason, incident, observedMs, samples: samples.length };
  }

  return {
    evaluate,
    async assess(samples) {
      const verdict = evaluate(samples);
      if (verdict.incident === null) return { ...verdict, incidentId: null };
      const opened = await incidents.open(
        verdict.incident,
        samples[samples.length - 1]?.atMs ?? config.clock.nowMs(),
      );
      return { ...verdict, incidentId: opened.id };
    },
  };
}
