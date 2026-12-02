/**
 * Desired state against actual state (`docs/marketplace.md` §7.5, §7.8).
 *
 * The platform's feed says which jobs should run and which should not; the engine says which
 * containers exist. `planConvergence` is the whole rule for closing the gap, as a pure
 * function so a test can hold it to §7.8 without a container in sight:
 *
 *   - a container whose job is desired running and is running is kept (and unpaused,
 *     once the agent is back in contact);
 *   - every other WATT container is stopped and removed: a job desired removed, a job
 *     the platform does not list, a container of another machine id, a leftover check;
 *   - a desired job with no container is started only through the start pipeline, which
 *     asks the platform first whether the job is still `assigned` or `accepted`;
 *   - a rental container is never restarted. One that exited is reported `exited` and
 *     left for the platform's order; one that vanished is reported gone. The platform has
 *     already stopped billing it, and a restarted container would be a machine nobody is
 *     billed for, with whatever the customer left in it.
 */

import type { Container } from './engine.ts';
import type { Feed, RefusedSpec, RunSpec } from './validate.ts';

/** Where the agent is with one job, as only the agent knows it. */
export type Phase =
  | 'accepting'
  | 'checking'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'scrubbing'
  | 'removed'
  | 'failed'
  | 'skipped';

export type LocalJob = {
  readonly jobId: string;
  phase: Phase;
  gpuUuid: string | null;
  port: number | null;
  containerId: string | null;
  /** The platform has acknowledged this agent's `started` for the container. */
  startedConfirmed: boolean;
  exitedReported: boolean;
  /** Set when the platform stops wanting a job whose pipeline is still in flight. */
  cancel: boolean;
};

export function newLocalJob(jobId: string): LocalJob {
  return {
    jobId,
    phase: 'accepting',
    gpuUuid: null,
    port: null,
    containerId: null,
    startedConfirmed: false,
    exitedReported: false,
    cancel: false,
  };
}

export type RemovalReason = 'ordered' | 'unknown' | 'foreign' | 'stale' | 'mismatch' | 'stray_check';

export type Plan = {
  readonly remove: readonly { readonly container: Container; readonly reason: RemovalReason }[];
  readonly unpause: readonly Container[];
  readonly confirmStarted: readonly { readonly spec: RunSpec; readonly container: Container }[];
  readonly reportExited: readonly { readonly jobId: string; readonly container: Container }[];
  readonly start: readonly RunSpec[];
  /** Ordered removed with no container here: say so, so the GPU and port are freed. */
  readonly reportRemoved: readonly string[];
  /** Desired running, its container ran here and is gone without an order. */
  readonly reportGone: readonly string[];
  readonly refuse: readonly RefusedSpec[];
};

const JOB_ROLES = new Set(['rental', 'verification']);

export function planConvergence(args: {
  readonly feed: Feed;
  readonly containers: readonly Container[];
  readonly local: ReadonlyMap<string, LocalJob>;
  /** Jobs (by id) and containers (by id or name) a pipeline is working on right now: left alone. */
  readonly busy: ReadonlySet<string>;
  readonly machineId: string;
  /** Cut off from the platform: nothing is started or unpaused. */
  readonly cutOff: boolean;
}): Plan {
  const plan = {
    remove: [] as { container: Container; reason: RemovalReason }[],
    unpause: [] as Container[],
    confirmStarted: [] as { spec: RunSpec; container: Container }[],
    reportExited: [] as { jobId: string; container: Container }[],
    start: [] as RunSpec[],
    reportRemoved: [] as string[],
    reportGone: [] as string[],
    refuse: [] as RefusedSpec[],
  };
  const byId = new Map(args.feed.jobs.map((job) => [job.jobId, job]));
  const withContainer = new Set<string>();

  for (const container of args.containers) {
    if (
      args.busy.has(container.id) ||
      args.busy.has(container.name) ||
      (container.jobId !== null && args.busy.has(container.jobId))
    ) {
      if (container.jobId !== null) withContainer.add(container.jobId);
      continue;
    }
    if (container.role === 'check') {
      plan.remove.push({ container, reason: 'stray_check' });
      continue;
    }
    if (container.jobId === null || container.role === null || !JOB_ROLES.has(container.role)) {
      plan.remove.push({ container, reason: 'unknown' });
      continue;
    }
    withContainer.add(container.jobId);
    if (container.machineId !== args.machineId) {
      plan.remove.push({ container, reason: 'foreign' });
      continue;
    }
    const job = byId.get(container.jobId);
    if (job === undefined) {
      plan.remove.push({ container, reason: 'unknown' });
      continue;
    }
    if (job.desired !== 'running') {
      plan.remove.push({ container, reason: 'ordered' });
      continue;
    }
    if (container.gpuUuid !== job.gpuUuid || container.port !== job.sshPort) {
      // Not the container this order describes: it is not kept on the platform's say-so.
      plan.remove.push({ container, reason: 'mismatch' });
      continue;
    }
    const local = args.local.get(job.jobId);
    switch (container.status) {
      case 'running':
      case 'paused':
        if (container.status === 'paused' && !args.cutOff) plan.unpause.push(container);
        if (local?.startedConfirmed !== true) plan.confirmStarted.push({ spec: job, container });
        break;
      case 'exited':
      case 'dead':
        if (local?.exitedReported !== true) plan.reportExited.push({ jobId: job.jobId, container });
        break;
      case 'created':
      case 'restarting':
      case 'removing':
        // Never ran, or is going: not a container anybody is using.
        plan.remove.push({ container, reason: 'stale' });
        break;
    }
  }

  for (const job of args.feed.jobs) {
    if (withContainer.has(job.jobId) || args.busy.has(job.jobId)) continue;
    const local = args.local.get(job.jobId);
    if (job.desired === 'removed') {
      if (local?.phase !== 'removed') plan.reportRemoved.push(job.jobId);
      continue;
    }
    if (local !== undefined && (local.phase === 'failed' || local.phase === 'skipped' || local.phase === 'removed')) continue;
    if (job.desired === 'refused') {
      plan.refuse.push(job);
      continue;
    }
    if (local?.startedConfirmed === true) {
      plan.reportGone.push(job.jobId);
      continue;
    }
    if (!args.cutOff) plan.start.push(job);
  }
  return plan;
}
