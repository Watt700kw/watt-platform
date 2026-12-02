/**
 * The background loops of `docs/marketplace.md` §10.3, other than the prober: the lost
 * detector, the deadlines, the stopper and the check scheduler.
 *
 * Every loop but the stopper only records that a job ended, in a transaction that
 * locks machine, GPU and job in §10.5's order and never an instance or a balance. The
 * stopper is the one that stops instances, after those transactions committed, through the
 * lifecycle's own `stopInstance` — so a detector can never wait on a lock its own caller
 * holds, and a stop that fails is simply retried on the next pass.
 */

import { stopInstance, type ComputeDeps } from '../compute/instances.ts';
import { transaction } from '../ledger/db.ts';
import { int, str } from '../ledger/rows.ts';
import {
  CHECK_VALID_MS,
  GLOBAL_SILENCE_MIN_ONLINE,
  GLOBAL_SILENCE_MS,
  HOST_LOST_AFTER_MS,
  LOST_DETECTOR_BOOT_GRACE_MS,
  MACHINE_VERIFY_WITHIN_MS,
  PROBER_STALE_MS,
} from './constants.ts';
import { proberHealthy, type MarketplaceContext } from './context.ts';
import { queueVerifications } from './agent.ts';
import {
  bumpJobsVersion,
  endJob,
  isoOf,
  lockGpus,
  lockJob,
  lockMachine,
  lockOpenJobs,
  recordEvent,
  type JobEndReason,
} from './store.ts';

export type LostReport = {
  /** Why the detector did nothing, when it did nothing. */
  readonly skipped: 'boot_grace' | 'global_silence' | 'after_global_silence' | null;
  readonly machinesOffline: readonly string[];
  readonly jobsEnded: readonly string[];
};

/**
 * Machines silent for 60 s go offline and their rentals end `host_lost`; and, per job, a
 * running rental with no good heartbeat for 60 s ends `unconfirmed` even while its machine
 * heartbeats (D-12) — the end that a GPU fault or a swapped container would otherwise
 * never get, leaving a customer a working machine nobody was billing.
 *
 * Inactive for two minutes after the API starts, while no machine at all has been heard
 * from for 30 s with three or more online (a silence everywhere at once is the platform's
 * own), and for a minute after such a silence ends: the first machine heard from again
 * ends it, and every other one gets the same minute to be heard from before it is taken
 * offline. The per-job rule is also inactive while the prober is unhealthy, when no
 * heartbeat can be good, and for the minute after it recovers.
 */
export async function runLostDetector(ctx: MarketplaceContext): Promise<LostReport> {
  const nowMs = ctx.clock.nowMs();
  const nowIso = isoOf(nowMs);
  if (nowMs - ctx.startedAtMs < LOST_DETECTOR_BOOT_GRACE_MS) {
    return { skipped: 'boot_grace', machinesOffline: [], jobsEnded: [] };
  }
  const online = await ctx.pool.one(`SELECT count(*)::int AS n FROM host_machines WHERE state = 'online'`);
  const onlineCount = online === null ? 0 : int(online, 'n');
  const last = ctx.heartbeats.lastAcceptedAtMs;
  if (onlineCount >= GLOBAL_SILENCE_MIN_ONLINE && (last === null || nowMs - last >= GLOBAL_SILENCE_MS)) {
    /* The silence is ours, so it ends nobody's rental — and nothing in it was seen served
     * either, so it is never billed: every running rental is marked bad now, and the next
     * good heartbeat adds the stretch to what is unconfirmed (§11.1). */
    await markRentalsUnconfirmed(ctx, nowIso);
    ctx.heartbeats.lastGlobalSilenceAtMs = nowMs;
    return { skipped: 'global_silence', machinesOffline: [], jobsEnded: [] };
  }
  const silenceAt = ctx.heartbeats.lastGlobalSilenceAtMs;
  if (silenceAt !== null && nowMs - silenceAt < HOST_LOST_AFTER_MS) {
    return { skipped: 'after_global_silence', machinesOffline: [], jobsEnded: [] };
  }

  const machinesOffline: string[] = [];
  const jobsEnded: string[] = [];
  const silent = await ctx.pool.query(
    `SELECT id FROM host_machines
      WHERE state IN ('online','verifying') AND last_heartbeat_at IS NOT NULL AND last_heartbeat_at < $1`,
    [isoOf(nowMs - HOST_LOST_AFTER_MS)],
  );
  for (const row of silent.rows) {
    const machineId = str(row, 'id');
    const ended = await transaction(ctx.pool, async (tx) => {
      const machine = await lockMachine(tx, machineId);
      if (machine === null || (machine.state !== 'online' && machine.state !== 'verifying')) return null;
      if (machine.lastHeartbeatAt === null || nowMs - Date.parse(machine.lastHeartbeatAt) < HOST_LOST_AFTER_MS) return null;
      await tx.query(
        `UPDATE host_machines SET state = 'offline', offline_at = $2, updated_at = now() WHERE id = $1`,
        [machine.id, nowIso],
      );
      await lockGpus(tx, machine.id);
      const endedHere: string[] = [];
      for (const job of await lockOpenJobs(tx, machine.id)) {
        if (job.endedAt !== null) continue;
        const wasRunning = job.state === 'running';
        if (await endJob(tx, job, { reason: 'host_lost', atIso: nowIso, ...(wasRunning ? { state: 'lost' as const } : {}) })) {
          endedHere.push(job.id);
          if (job.kind === 'rental' && wasRunning) {
            await recordEvent(tx, {
              hostId: machine.hostId,
              machineId: machine.id,
              jobId: job.id,
              kind: 'rental_dropped',
              occurredAt: nowIso,
              detail: { end_reason: 'host_lost', corroboration: 'machine_silent' },
            });
          }
        }
      }
      await bumpJobsVersion(tx, machine.id);
      await recordEvent(tx, { hostId: machine.hostId, machineId: machine.id, kind: 'machine_offline', occurredAt: nowIso });
      return endedHere;
    });
    if (ended !== null) {
      machinesOffline.push(machineId);
      jobsEnded.push(...ended);
    }
  }

  /* Only once the prober has been healthy for a full minute: while it was not, no
   * heartbeat could be good, and holding that against a rental would end every rental on
   * the network the moment an outage of ours ended. */
  const healthySince = ctx.prober.healthySinceMs;
  if (proberHealthy(ctx, nowMs, PROBER_STALE_MS) && healthySince !== null && nowMs - healthySince >= HOST_LOST_AFTER_MS) {
    const unconfirmed = await ctx.pool.query(
      `SELECT id, machine_id FROM host_jobs
        WHERE kind = 'rental' AND state = 'running' AND ended_at IS NULL AND probe_ok_at IS NOT NULL
          AND COALESCE(last_good_at, probe_ok_at) < $1`,
      [isoOf(nowMs - HOST_LOST_AFTER_MS)],
    );
    for (const row of unconfirmed.rows) {
      const jobId = str(row, 'id');
      if (await endOne(ctx, str(row, 'machine_id'), jobId, 'unconfirmed', nowIso, (job) =>
        job.state === 'running' &&
        job.probeOkAt !== null &&
        nowMs - Date.parse(job.lastGoodAt ?? job.probeOkAt) >= HOST_LOST_AFTER_MS,
      )) {
        jobsEnded.push(jobId);
      }
    }
  }
  return { skipped: null, machinesOffline, jobsEnded };
}

/**
 * Every running rental marked bad at this instant, machine by machine under §10.5's
 * locks: what the lost detector does while it stands down for a silence of ours.
 */
async function markRentalsUnconfirmed(ctx: MarketplaceContext, nowIso: string): Promise<void> {
  const machines = await ctx.pool.query(
    `SELECT DISTINCT machine_id FROM host_jobs
      WHERE kind = 'rental' AND state = 'running' AND ended_at IS NULL
      ORDER BY machine_id`,
  );
  for (const row of machines.rows) {
    const machineId = str(row, 'machine_id');
    await transaction(ctx.pool, async (tx) => {
      if ((await lockMachine(tx, machineId)) === null) return;
      await lockOpenJobs(tx, machineId);
      await tx.query(
        `UPDATE host_jobs SET last_bad_at = $2, updated_at = now()
          WHERE machine_id = $1 AND kind = 'rental' AND state = 'running' AND ended_at IS NULL`,
        [machineId, nowIso],
      );
    });
  }
}

/** Ends one job under §10.5's locks if `still` holds when it is locked, and records why. */
async function endOne(
  ctx: MarketplaceContext,
  machineId: string,
  jobId: string,
  reason: JobEndReason,
  nowIso: string,
  still: (job: NonNullable<Awaited<ReturnType<typeof lockJob>>>) => boolean,
  after?: (tx: Parameters<Parameters<typeof transaction>[1]>[0], job: NonNullable<Awaited<ReturnType<typeof lockJob>>>) => Promise<void>,
): Promise<boolean> {
  const ended = await transaction(ctx.pool, async (tx) => {
    const machine = await lockMachine(tx, machineId);
    if (machine === null) return false;
    const peek = await tx.one('SELECT gpu_id FROM host_jobs WHERE id = $1', [jobId]);
    if (peek !== null) await tx.query('SELECT id FROM host_gpus WHERE id = $1 FOR UPDATE', [str(peek, 'gpu_id')]);
    const job = await lockJob(tx, jobId);
    if (job === null || job.endedAt !== null || !still(job)) return false;
    if (!(await endJob(tx, job, { reason, atIso: nowIso }))) return false;
    await bumpJobsVersion(tx, machine.id);
    if (after !== undefined) await after(tx, job);
    if (job.kind === 'rental') {
      await recordEvent(tx, {
        hostId: machine.hostId,
        machineId: machine.id,
        jobId: job.id,
        kind: job.state === 'running' ? 'rental_dropped' : 'rental_start_failed',
        occurredAt: nowIso,
        detail: { end_reason: reason },
      });
    }
    return true;
  });
  if (ended) ctx.jobs.notify(machineId);
  return ended;
}

export type DeadlineReport = {
  readonly jobsEnded: readonly string[];
  readonly checksExpired: readonly string[];
  readonly machinesRetired: readonly string[];
};

/**
 * §7.2's deadlines: a job not accepted in time, a job not running and reachable in time,
 * a verification past its check deadline, and a machine that never verified.
 */
export async function runDeadlines(ctx: MarketplaceContext): Promise<DeadlineReport> {
  const nowMs = ctx.clock.nowMs();
  const nowIso = isoOf(nowMs);
  const jobsEnded: string[] = [];
  const checksExpired: string[] = [];

  const late = await ctx.pool.query(
    `SELECT id, machine_id, kind, state FROM host_jobs
      WHERE ended_at IS NULL AND removed_at IS NULL AND desired_state = 'running'
        AND ((state = 'assigned' AND accept_by < $1)
          OR (state IN ('accepted','starting') AND running_by < $1)
          OR (state = 'running' AND probe_ok_at IS NULL AND running_by < $1)
          OR (kind = 'verification' AND running_by < $1))`,
    [nowIso],
  );
  for (const row of late.rows) {
    const jobId = str(row, 'id');
    const kind = str(row, 'kind');
    const reason: JobEndReason =
      kind === 'verification' ? 'check_failed' : str(row, 'state') === 'assigned' ? 'accept_timeout' : 'start_timeout';
    const ended = await endOne(
      ctx,
      str(row, 'machine_id'),
      jobId,
      reason,
      nowIso,
      (job) => job.desiredState === 'running' && Date.parse(job.state === 'assigned' ? job.acceptBy : job.runningBy) < nowMs,
      kind === 'verification'
        ? async (tx, job) => {
            await tx.query(
              `UPDATE host_checks SET state = 'expired', completed_at = $2, updated_at = now()
                WHERE job_id = $1 AND kind = 'full' AND state = 'pending'`,
              [job.id, nowIso],
            );
          }
        : undefined,
    );
    if (ended) {
      jobsEnded.push(jobId);
      if (kind === 'verification') checksExpired.push(jobId);
    }
  }

  /* A machine that never passed a check within three hours releases its address. */
  const machinesRetired: string[] = [];
  const stale = await ctx.pool.query(
    `SELECT id FROM host_machines
      WHERE state IN ('verifying','offline') AND verified_at IS NULL AND registered_at < $1
        AND NOT EXISTS (SELECT 1 FROM host_jobs j WHERE j.machine_id = host_machines.id
                         AND j.kind = 'rental' AND j.removed_at IS NULL)`,
    [isoOf(nowMs - MACHINE_VERIFY_WITHIN_MS)],
  );
  for (const row of stale.rows) {
    const machineId = str(row, 'id');
    const retired = await transaction(ctx.pool, async (tx) => {
      const machine = await lockMachine(tx, machineId);
      if (machine === null || machine.verifiedAt !== null || machine.state === 'retired' || machine.state === 'suspended') {
        return false;
      }
      await tx.query(
        `UPDATE host_machines SET state = 'retired', retired_at = $2, updated_at = now() WHERE id = $1`,
        [machine.id, nowIso],
      );
      await lockGpus(tx, machine.id);
      for (const job of await lockOpenJobs(tx, machine.id)) {
        await endJob(tx, job, { reason: 'check_failed', atIso: nowIso });
      }
      await tx.query(`UPDATE host_gpus SET state = 'retired', updated_at = now() WHERE machine_id = $1`, [machine.id]);
      await tx.query(
        `UPDATE host_tokens SET revoked_at = $2, revoked_reason = 'machine_retired', updated_at = now()
          WHERE machine_id = $1 AND revoked_at IS NULL`,
        [machine.id, nowIso],
      );
      await recordEvent(tx, {
        hostId: machine.hostId,
        machineId: machine.id,
        kind: 'machine_retired',
        occurredAt: nowIso,
        detail: { reason: 'never_verified' },
      });
      return true;
    });
    if (retired) machinesRetired.push(machineId);
  }
  return { jobsEnded, checksExpired, machinesRetired };
}

export type StopperReport = {
  readonly stopped: readonly string[];
  readonly failures: readonly { readonly instanceId: string; readonly error: string }[];
};

/**
 * Stops the instance of every rental the platform has marked ended for a reason of its
 * own — `host_lost`, `unconfirmed`, `probe_failed`, `gpu_fault`, `container_exited` —
 * whose instance has answered and is still live. At this pass's own instant: the cap of
 * §11.1 is what limits the billing, and an instant moved back to the last good heartbeat
 * could land on an hour whose receipt is already final.
 */
export async function runStopper(ctx: MarketplaceContext, compute: ComputeDeps): Promise<StopperReport> {
  const pending = await ctx.pool.query(
    `SELECT j.instance_id
       FROM host_jobs j JOIN instances i ON i.id = j.instance_id
      WHERE j.kind = 'rental' AND j.ended_at IS NOT NULL AND j.end_reason <> 'instance_stopped'
        AND i.state IN ('running','stopping') AND i.answered_at IS NOT NULL
      ORDER BY j.ended_at
      LIMIT 50`,
  );
  const stopped: string[] = [];
  const failures: { instanceId: string; error: string }[] = [];
  for (const row of pending.rows) {
    const instanceId = str(row, 'instance_id');
    try {
      const result = await stopInstance(compute, {
        instanceId,
        reason: 'provider_dropped',
        nowIso: ctx.clock.nowIso(),
      });
      if (result.instance.state === 'stopped') stopped.push(instanceId);
    } catch (error: unknown) {
      failures.push({ instanceId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { stopped, failures };
}

/**
 * Queues a fresh check for every idle GPU whose last one is older than a day (D-14), so a
 * GPU unchecked for 36 hours, which allocation will not use, never happens to an idle one.
 */
export async function runCheckScheduler(ctx: MarketplaceContext): Promise<number> {
  const nowMs = ctx.clock.nowMs();
  const nowIso = isoOf(nowMs);
  const due = await ctx.pool.query(
    `SELECT DISTINCT g.machine_id FROM host_gpus g JOIN host_machines m ON m.id = g.machine_id
      WHERE g.state = 'ready' AND g.verified_at < $1 AND m.state = 'online'
        AND NOT EXISTS (SELECT 1 FROM host_jobs j WHERE j.gpu_id = g.id AND j.removed_at IS NULL)`,
    [isoOf(nowMs - CHECK_VALID_MS)],
  );
  let queued = 0;
  for (const row of due.rows) {
    const machineId = str(row, 'machine_id');
    queued += await transaction(ctx.pool, async (tx) => {
      const machine = await lockMachine(tx, machineId);
      if (machine === null) return 0;
      const gpus = await lockGpus(tx, machine.id);
      const open = new Set((await lockOpenJobs(tx, machine.id)).map((job) => job.gpuId));
      const stale = gpus.filter(
        (gpu) => gpu.state === 'ready' && gpu.verifiedAt !== null && nowMs - Date.parse(gpu.verifiedAt) > CHECK_VALID_MS && !open.has(gpu.id),
      );
      const created = await queueVerifications(tx, ctx, machine.id, stale, nowIso);
      if (created > 0) await bumpJobsVersion(tx, machine.id);
      return created;
    });
    ctx.jobs.notify(machineId);
  }
  return queued;
}
