/**
 * The platform's own look at a host's machine (`docs/marketplace.md` §10.3): a TCP connect
 * and an SSH banner on the address and port a customer is given, from outside.
 *
 * It is the one check a host cannot fake, so billing rests on it: a heartbeat is good for
 * a rental only while its port answers here, and a rental's meter starts only once this
 * has reached it (§7.7, §11.1). Three failures in a row end the rental.
 *
 * ## Whether the prober itself can be trusted
 *
 * Health is judged only from what WATT controls: the canary targets WATT runs, probed
 * every pass, and whether passes complete at all. It is never judged from the share of
 * host probes that fail, because one host holding most of the network's jobs could block
 * the prober on its own machines and so switch every other host to heartbeat-only billing.
 * While the prober is unhealthy its failures are not counted, no heartbeat is good, and
 * nothing new is billed (`proberHealthy` in `context.ts`); the gap is never billed later.
 *
 * A host must not control how long a pass takes either. A port that swallows the
 * connection costs its probe the whole `PROBE_TIMEOUT_MS`, and a host can own many such
 * ports. The pass is therefore a pool of `PROBE_CONCURRENCY` probes; no probe starts after
 * `PROBE_PASS_BUDGET_MS`; every rental is dialled before any verification, one host at a
 * time in turn; and one host gets at most `VERIFICATION_PROBES_PER_HOST_PER_PASS`
 * verification probes a pass. What a pass does not reach is first in line for the next.
 *
 * ## What it will connect to
 *
 * Only a public address that passes `hm_ipv4_public`, and only a port in the machine's
 * declared range, one connection per job per interval — otherwise a host could aim the
 * prober at somebody else's network.
 */

import { connect } from 'node:net';

import { transaction } from '../ledger/db.ts';
import { int, str } from '../ledger/rows.ts';
import {
  FIRST_PROBE_GRACE_MS,
  FIRST_PROBE_INTERVAL_MS,
  PROBE_CONCURRENCY,
  PROBE_FAILURES_TO_END,
  PROBE_INTERVAL_MS,
  PROBE_PASS_BUDGET_MS,
  PROBE_TIMEOUT_MS,
  PROBER_STALE_MS,
  VERIFICATION_PROBES_PER_HOST_PER_PASS,
} from './constants.ts';
import { proberHealthy, type Dialer, type MarketplaceContext, type ProbeOutcome } from './context.ts';
import {
  bumpJobsVersion,
  endJob,
  isoOf,
  jobRow,
  JOB_COLUMNS,
  lockJob,
  lockMachine,
  msOf,
  recordEvent,
  type JobRow,
} from './store.ts';
import { isPublicIpv4 } from './validate.ts';

/** The most bytes read while waiting for a banner. A banner is one short line. */
const BANNER_LIMIT = 255;

/**
 * Connects and reads the server's identification line, which an SSH server sends first
 * (RFC 4253 §4.2): `SSH-2.0-…`. Nothing is sent, nothing is logged in to, and the socket
 * is destroyed as soon as the line is read or the time is up.
 */
export const sshBannerDialer: Dialer = (host, port, timeoutMs) =>
  new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    let seen = '';
    const socket = connect({ host, port });
    const finish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: 'timeout' }), timeoutMs);
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      seen += chunk;
      const line = seen.split('\n')[0] ?? '';
      if (seen.includes('\n') || seen.length >= BANNER_LIMIT) {
        finish(/^SSH-2\.0-/.test(line) ? { ok: true } : { ok: false, detail: 'not an ssh banner' });
      }
    });
    socket.on('error', (error: Error) => finish({ ok: false, detail: error.message }));
    socket.on('close', () => finish({ ok: false, detail: 'closed before a banner' }));
  });

export type ProberReport = {
  readonly healthy: boolean;
  /** Probes this pass made. */
  readonly probed: number;
  /** Jobs that were due and wait for the next pass: the budget ran out, or a host's share did. */
  readonly deferred: number;
  readonly answered: number;
  /** Jobs the probes ended: rentals with `probe_failed`, checks that failed or passed. */
  readonly ended: readonly string[];
  readonly verified: readonly string[];
  /** How long the pass took, on the deployment's clock. */
  readonly tookMs: number;
};

type Due = { readonly job: JobRow; readonly ip: string; readonly first: number; readonly last: number };

/**
 * The order a pass dials in. Every rental before any verification: a rental is a
 * customer's machine and its probe decides its billing, while a verification only decides
 * when a GPU is listed. Within each, one job per host in turn, so one host with many jobs
 * cannot take the pass from the others; and a host's own jobs longest-waiting first, as
 * `due` is ordered. One host's verifications are cut at
 * `VERIFICATION_PROBES_PER_HOST_PER_PASS`; the rest stay due for the next pass.
 */
export function dispatchOrder<T extends { readonly job: Pick<JobRow, 'kind' | 'hostId'> }>(due: readonly T[]): T[] {
  const out: T[] = [];
  for (const kind of ['rental', 'verification'] as const) {
    const byHost = new Map<string, T[]>();
    for (const item of due) {
      if (item.job.kind !== kind) continue;
      const queue = byHost.get(item.job.hostId) ?? [];
      byHost.set(item.job.hostId, queue);
      if (kind === 'rental' || queue.length < VERIFICATION_PROBES_PER_HOST_PER_PASS) queue.push(item);
    }
    const queues = [...byHost.values()];
    const rounds = Math.max(0, ...queues.map((queue) => queue.length));
    for (let round = 0; round < rounds; round += 1) {
      for (const queue of queues) {
        const item = queue[round];
        if (item !== undefined) out.push(item);
      }
    }
  }
  return out;
}

/**
 * One pass: the canaries, then the jobs due a probe, in `dispatchOrder`, through a pool of
 * `PROBE_CONCURRENCY`, until they are done or `PROBE_PASS_BUDGET_MS` has gone. Records each
 * result in its own transaction as it comes in, machine then GPU then job (§10.5), and only
 * records.
 */
export async function runProberPass(ctx: MarketplaceContext): Promise<ProberReport> {
  const startedMs = ctx.clock.nowMs();
  const previousPassAtMs = ctx.prober.lastPassAtMs;
  const wasHealthy = proberHealthy(ctx, startedMs, PROBER_STALE_MS);
  const canaryOutcomes = await Promise.all(
    ctx.canaries.map((canary) => ctx.dialer(canary.host, canary.port, PROBE_TIMEOUT_MS)),
  );
  const canariesOk =
    ctx.canaries.length === 0 || canaryOutcomes.filter((outcome) => outcome.ok).length * 2 > ctx.canaries.length;
  ctx.prober.canariesOk = canariesOk;

  const nowMs = ctx.clock.nowMs();
  const due = await ctx.pool.query(
    `SELECT ${JOB_COLUMNS.split(',').map((column) => `j.${column.trim()}`).join(', ')},
            host(m.public_ipv4) AS ip, m.ssh_port_first, m.ssh_port_last
       FROM host_jobs j
       JOIN host_machines m ON m.id = j.machine_id
      WHERE j.state = 'running' AND j.desired_state = 'running' AND j.ended_at IS NULL
        AND j.removed_at IS NULL AND m.state <> 'retired'
        AND (j.last_probe_at IS NULL
             OR (j.probe_ok_at IS NULL AND j.last_probe_at <= $1)
             OR j.last_probe_at <= $2)
      ORDER BY (j.kind = 'rental') DESC, j.last_probe_at NULLS FIRST, j.id
      LIMIT 500`,
    [isoOf(nowMs - FIRST_PROBE_INTERVAL_MS), isoOf(nowMs - PROBE_INTERVAL_MS)],
  );

  const ended: string[] = [];
  const verified: string[] = [];
  let answered = 0;
  const work = dispatchOrder<Due>(
    due.rows.map((row) => ({
      job: jobRow(row),
      ip: str(row, 'ip'),
      first: int(row, 'ssh_port_first'),
      last: int(row, 'ssh_port_last'),
    })),
  );

  /* A pool, not batches: each worker takes the next job as soon as its own probe is
   * recorded, so a port that holds its connection to the timeout holds one slot, not
   * fifteen others waiting on it. No probe starts once the budget has gone. */
  const deadlineMs = startedMs + PROBE_PASS_BUDGET_MS;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < work.length && ctx.clock.nowMs() < deadlineMs) {
      const item = work[next] as Due;
      next += 1;
      const outcome: ProbeOutcome =
        !isPublicIpv4(item.ip) || item.job.sshPort < item.first || item.job.sshPort > item.last
          ? { ok: false, detail: 'refused: not a public address in the declared range' }
          : await ctx.dialer(item.ip, item.job.sshPort, PROBE_TIMEOUT_MS);
      if (outcome.ok) answered += 1;
      const result = await recordProbe(ctx, item.job, outcome, canariesOk, isoOf(ctx.clock.nowMs()));
      if (result === 'ended') ended.push(item.job.id);
      if (result === 'verified') verified.push(item.job.id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, work.length) }, () => worker()));

  const passedAtMs = ctx.clock.nowMs();
  ctx.prober.lastPassAtMs = passedAtMs;
  /* Healthy again from this instant if it was not healthy at the start, or if the prober
   * went stale at any moment since the last pass ended — a stalled process, a slow
   * database: no heartbeat in that stretch could be good, and the per-job rule must give
   * every rental its full minute from here rather than end them all at once. */
  const wentStale = previousPassAtMs === null || passedAtMs - previousPassAtMs > PROBER_STALE_MS;
  if (!canariesOk) ctx.prober.healthySinceMs = null;
  else if (!wasHealthy || wentStale || ctx.prober.healthySinceMs === null) ctx.prober.healthySinceMs = passedAtMs;
  return {
    healthy: canariesOk,
    probed: next,
    deferred: due.rows.length - next,
    answered,
    ended,
    verified,
    tookMs: passedAtMs - startedMs,
  };
}

/** One probe's result, recorded. */
async function recordProbe(
  ctx: MarketplaceContext,
  seen: JobRow,
  outcome: ProbeOutcome,
  healthy: boolean,
  nowIso: string,
): Promise<'recorded' | 'ended' | 'verified' | 'skipped'> {
  const result = await transaction(ctx.pool, async (tx) => {
    const machine = await lockMachine(tx, seen.machineId);
    if (machine === null) return 'skipped' as const;
    if (seen.kind === 'verification') {
      await tx.query('SELECT id FROM host_gpus WHERE id = $1 FOR UPDATE', [seen.gpuId]);
    }
    const job = await lockJob(tx, seen.id);
    if (job === null || job.state !== 'running' || job.endedAt !== null || job.removedAt !== null) {
      return 'skipped' as const;
    }

    if (outcome.ok) {
      await tx.query(
        `UPDATE host_jobs
            SET probe_ok_at = COALESCE(probe_ok_at, $2), probe_failures_count = 0, last_probe_at = $2,
                updated_at = now()
          WHERE id = $1`,
        [job.id, nowIso],
      );
      if (job.kind === 'verification') {
        await passVerification(tx, machine.id, machine.hostId, job, nowIso);
        return 'verified' as const;
      }
      return 'recorded' as const;
    }

    /* A failure counts only while the prober is healthy, and before a job's first success
     * only after `sshd` has had its grace to start listening. */
    const inGrace =
      job.probeOkAt === null && job.startedAt !== null && msOf(nowIso) - msOf(job.startedAt) < FIRST_PROBE_GRACE_MS;
    if (!healthy || inGrace) {
      await tx.query('UPDATE host_jobs SET last_probe_at = $2, updated_at = now() WHERE id = $1', [job.id, nowIso]);
      return 'recorded' as const;
    }
    const failures = job.probeFailuresCount + 1;
    await tx.query(
      `UPDATE host_jobs
          SET probe_failures_count = $3, last_probe_at = $2, last_bad_at = $2, updated_at = now()
        WHERE id = $1`,
      [job.id, nowIso, failures],
    );
    if (failures < PROBE_FAILURES_TO_END) return 'recorded' as const;

    await endJob(tx, job, { reason: job.kind === 'verification' ? 'check_failed' : 'probe_failed', atIso: nowIso });
    await bumpJobsVersion(tx, machine.id);
    if (job.kind === 'verification') {
      await tx.query(
        `UPDATE host_gpus SET state = 'unhealthy', unhealthy_reason = 'unreachable', updated_at = now()
          WHERE id = $1 AND state <> 'retired'`,
        [job.gpuId],
      );
      await tx.query(
        `UPDATE host_checks SET state = 'failed', failure_code = 'unreachable', completed_at = $2, updated_at = now()
          WHERE job_id = $1 AND kind = 'full' AND state = 'pending'`,
        [job.id, nowIso],
      );
    }
    await recordEvent(tx, {
      hostId: machine.hostId,
      machineId: machine.id,
      gpuId: job.gpuId,
      jobId: job.id,
      kind: job.kind === 'verification' ? 'check_failed' : 'rental_dropped',
      occurredAt: nowIso,
      detail: { end_reason: job.kind === 'verification' ? 'check_failed' : 'probe_failed', probe: outcome.detail },
    });
    return 'ended' as const;
  });
  if (result === 'ended' || result === 'verified') ctx.jobs.notify(seen.machineId);
  return result;
}

/**
 * A verification container answered from outside on the port we chose: the GPU passes its
 * check, the job is done and removed, and the machine is online (§9.2). The check reads
 * a banner only; the login of §9.2 step 3 is not part of it.
 */
async function passVerification(
  tx: Parameters<Parameters<typeof transaction>[1]>[0],
  machineId: string,
  hostId: string,
  job: JobRow,
  nowIso: string,
): Promise<void> {
  await tx.query(
    `UPDATE host_gpus SET state = 'ready', verified_at = $2, unhealthy_reason = NULL, updated_at = now()
      WHERE id = $1 AND state IN ('unverified','ready')`,
    [job.gpuId, nowIso],
  );
  await tx.query(
    `UPDATE host_checks
        SET state = 'passed', completed_at = $2, updated_at = now(),
            results = jsonb_build_object('reachable', true, 'checked_by', 'prober')
      WHERE job_id = $1 AND kind = 'full' AND state = 'pending'`,
    [job.id, nowIso],
  );
  await endJob(tx, job, { reason: 'verification_done', atIso: nowIso });
  const became = await tx.one(
    `UPDATE host_machines
        SET state = CASE WHEN state IN ('verifying','offline') THEN 'online' ELSE state END,
            online_at = CASE WHEN state IN ('verifying','offline') THEN $2 ELSE online_at END,
            verified_at = $2, updated_at = now()
      WHERE id = $1
      RETURNING state`,
    [machineId, nowIso],
  );
  await bumpJobsVersion(tx, machineId);
  await recordEvent(tx, {
    hostId,
    machineId,
    gpuId: job.gpuId,
    jobId: job.id,
    kind: 'check_passed',
    occurredAt: nowIso,
    detail: { check: 'reachability', machine_state: became === null ? null : str(became, 'state') },
  });
}
