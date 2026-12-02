/**
 * The telemetry the abuse detector needs from compute, as an interface.
 *
 * `src/compute/**` does not emit these samples yet. The shape is declared here, the
 * detector is built and tested against it, and the wiring is `GATES.md` G-4. Until
 * compute emits samples, the kill path has no input and rented-machine abuse is
 * undetected.
 *
 * ## What this does not contain
 *
 * No filesystem contents, no process command lines, no packet payloads, no destination
 * addresses, no DNS queries. `terms.md` §1 promises not to inspect what a customer
 * runs, and a detector that needed to read their work would break that promise.
 * Everything here is a count or a rate that a hypervisor or a cloud provider's own
 * metrics already expose.
 *
 * Destination addresses would make scan detection much easier. They are left out on
 * purpose: a list of every host a customer connected to is a profile of their work.
 * Counts of distinct destinations give the fan-out shape without the profile.
 */

/** One observation window for one instance. */
export type InstanceSample = {
  instanceId: string;
  walletId: string;
  /** End of the window, epoch milliseconds. */
  atMs: number;
  /** Length of the window this sample summarises. */
  windowMs: number;

  /** Per mille (0–1000), not a float. Same reasoning as screening scores. */
  gpuUtilPerMille: number;
  /** Per mille of total GPU memory. */
  gpuMemUsedPerMille: number;
  cpuUtilPerMille: number;

  /* Interactivity. A human-driven job has sessions; a planted workload does not. */
  sshSessions: number;
  notebookKernelsBusy: number;

  /* Network shape. Counts within the window, never addresses. */
  egressBytes: number;
  ingressBytes: number;
  egressPackets: number;
  /** How many different hosts were contacted. The scanning signal. */
  distinctEgressHosts: number;
  /** How many different inbound sources connected. The proxy/relay signal. */
  distinctIngressHosts: number;
  /**
   * Outbound connections to ports associated with remote administration and
   * file sharing: 22, 23, 445, 3389, 1433, 5900 and similar.
   *
   * A count, resolved by compute against a port list, so the detector never sees the
   * destinations.
   */
  adminPortConnections: number;
  /**
   * Outbound connections whose destination matches a known mining-pool endpoint or a
   * stratum port (3333, 4444, 5555, 7777, 14444).
   *
   * Near-dispositive when present and trivial to evade. See `README.md` §2.
   */
  poolConnections: number;
};

/** The source compute implements. Pull-based, so the detector controls the cadence. */
export type TelemetrySource = {
  /** Samples for one instance, oldest first, covering at least `sinceMs`. */
  samplesFor: (instanceId: string, sinceMs: number) => Promise<readonly InstanceSample[]>;
  /** Instances currently running, so the sweep has something to iterate. */
  runningInstances: () => Promise<readonly { instanceId: string; walletId: string }[]>;
};

/**
 * The kill path the detector needs from compute.
 *
 * `spec/errors.md` §10 declares `terms_violation` with
 * `details: { incident_id, instance_id }`, so the contract anticipates this call.
 * Compute owns the instance lifecycle: the detector decides and compute acts.
 */
export type InstanceKiller = {
  /**
   * Stop an instance for a terms violation.
   *
   * Metered time up to the stop is charged and not refunded (`terms.md` §3.1), so this
   * is an ordinary stop with a reason attached, not a special money path. A kill that
   * took its own route through the ledger would be a second way for money to move,
   * which `spec/ledger.md` §1 rule 6 forbids.
   */
  killForTerms: (args: {
    instanceId: string;
    incidentId: string;
    reason: string;
    occurredAt: number;
  }) => Promise<void>;
};

/** A source that returns nothing, for a deployment where compute has not wired G-4. */
export class NoTelemetry implements TelemetrySource {
  async samplesFor(): Promise<readonly InstanceSample[]> {
    return [];
  }
  async runningInstances(): Promise<readonly { instanceId: string; walletId: string }[]> {
    return [];
  }
}

/**
 * Build a sample with idle defaults.
 *
 * Exported so that detector tests need not spell out every field per sample. It also
 * documents what a quiet instance looks like.
 */
export function idleSample(over: Partial<InstanceSample> = {}): InstanceSample {
  return {
    instanceId: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    walletId: 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    atMs: 0,
    windowMs: 60_000,
    gpuUtilPerMille: 0,
    gpuMemUsedPerMille: 0,
    cpuUtilPerMille: 0,
    sshSessions: 0,
    notebookKernelsBusy: 0,
    egressBytes: 0,
    ingressBytes: 0,
    egressPackets: 0,
    distinctEgressHosts: 0,
    distinctIngressHosts: 0,
    adminPortConnections: 0,
    poolConnections: 0,
    ...over,
  };
}
