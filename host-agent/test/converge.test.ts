/**
 * Desired state against actual state (`docs/marketplace.md` §7.8, §8.2, §22): stop and
 * removal, convergence after a restart, and the agent cutting itself off when the platform
 * cannot hear it.
 */

import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { planConvergence } from '../src/jobs.ts';
import type { Container } from '../src/engine.ts';
import type { RunSpec } from '../src/validate.ts';
import { existingContainer, fakeGpu, flagValues, gpuUuid, id, makeRig, online, step, TEST_IMAGE, type Rig } from './harness.ts';

let rig: Rig;

afterEach(async () => {
  await rig.close();
});

function scrubs(): string[][] {
  return rig.fakes
    .docker('run')
    .filter((call) => call.args.includes('--rm') && !flagValues(call.args, '--env').includes('WATT_NONCE=4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f'))
    .map((call) => [...call.args]);
}

describe('stop and removal', () => {
  test('an ordered removal stops, removes, scrubs the GPU, and only then reports removed', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    await step(rig);
    const container = rig.fakes.read().containers[0];
    assert.ok(container !== undefined);

    let scrubbedBeforeReport = -1;
    rig.platform.intercept = (request) => {
      if (request.body?.['event'] === 'removed') scrubbedBeforeReport = scrubs().length;
      return null;
    };
    rig.fakes.clearCalls();
    rig.platform.orderRemoval(jobId);
    await step(rig);

    const docker = rig.fakes.calls('docker').map((call) => call.args.slice(0, 4).join(' '));
    const stop = docker.indexOf(`stop -t 10 ${container.id}`);
    const rm = docker.indexOf(`rm -f -v ${container.id}`);
    assert.ok(stop >= 0 && rm > stop, `stop, then remove with its volumes: ${docker.join(' | ')}`);
    assert.equal(scrubbedBeforeReport, 1, 'the scrub ran before the platform was told the GPU is free');
    assert.deepEqual(flagValues(scrubs()[0] ?? [], '--gpus'), [`device=${gpuUuid(1)}`]);
    assert.deepEqual(rig.platform.eventNames(jobId).slice(-1), ['removed']);
    assert.deepEqual(rig.fakes.read().containers, []);
    assert.equal(rig.agent.local.get(jobId)?.phase, 'removed');
  });

  test('while a container is being scrubbed the heartbeat still says it exists, so the GPU is not handed on', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = id('hjb');
    rig.agent.local.set(jobId, {
      jobId,
      phase: 'scrubbing',
      gpuUuid: gpuUuid(1),
      port: 40_001,
      containerId: null,
      startedConfirmed: true,
      exitedReported: false,
      cancel: false,
    });
    const body = await rig.agent.heartbeatBody();
    assert.deepEqual(body?.['jobs'], [{ job_id: jobId, state: 'exited', exit_code: -1, oom_killed: false }]);
  });

  test('a removal ordered for a job that never had a container here is reported at once', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    rig.platform.orderRemoval(jobId);
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['removed']);
    assert.equal(rig.fakes.docker('run').length, 0, 'nothing started, nothing to scrub');
  });

  test('a container that exits on its own is reported and kept until the platform orders it removed', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    await step(rig);
    rig.fakes.change((state) => {
      const container = state.containers[0];
      if (container !== undefined) {
        container.status = 'exited';
        container.exitCode = 0;
      }
    });
    await step(rig);
    const exited = rig.platform.events(jobId).find((event) => event['event'] === 'exited');
    assert.deepEqual({ exit_code: exited?.['exit_code'], oom_killed: exited?.['oom_killed'] }, { exit_code: 0, oom_killed: false });
    // The platform ends the job on `exited` and orders it removed; the next pass removes it.
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId).slice(-1), ['removed']);
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes('--detach')).length, 1, 'never restarted');
  });
});

describe('after a restart', () => {
  test('a kept container stays, a dead one is reported, everything else WATT made is removed, and nothing is restarted', async () => {
    rig = await makeRig({ fakes: { gpus: [fakeGpu(0), fakeGpu(1)] } });
    await online(rig);
    const machineId = rig.platform.machineId;
    const kept = rig.platform.addJob({ ssh_port: 40_001, gpu_uuid: gpuUuid(1) });
    const dead = rig.platform.addJob({ ssh_port: 40_002, gpu_uuid: gpuUuid(2) });
    const stale = id('hjb');
    for (const jobId of [kept, dead]) {
      const job = rig.platform.jobs.get(jobId);
      if (job !== undefined) job.state = 'running';
    }
    const labels = (jobId: string, gpu: string, port: number, machine = machineId): Record<string, string> => ({
      'watt.job': jobId,
      'watt.machine': machine,
      'watt.role': 'rental',
      'watt.gpu': gpu,
      'watt.port': String(port),
    });
    const keptContainer = existingContainer({ labels: labels(kept, gpuUuid(1), 40_001) });
    const deadContainer = existingContainer({ labels: labels(dead, gpuUuid(2), 40_002), status: 'exited', exitCode: 137 });
    const unknown = existingContainer({ labels: labels(id('hjb'), gpuUuid(2), 40_003) });
    const foreign = existingContainer({ labels: labels(id('hjb'), gpuUuid(2), 40_004, id('hmc')) });
    const strayCheck = existingContainer({ name: 'watt-check-0a1b2c3d4e5f', labels: { 'watt.machine': machineId, 'watt.role': 'check' } });
    const created = existingContainer({ labels: labels(stale, gpuUuid(2), 40_005), status: 'created' });
    rig.fakes.change((state) => {
      state.containers.push(keptContainer, deadContainer, unknown, foreign, strayCheck, created);
    });

    rig.restart();
    rig.fakes.clearCalls();
    await online(rig);
    await step(rig);

    const removed = rig.fakes.docker('rm').map((call) => call.args[call.args.length - 1]);
    assert.deepEqual(new Set(removed), new Set([unknown.id, foreign.id, strayCheck.id, created.id]));
    assert.ok(!removed.includes(keptContainer.id) && !removed.includes(deadContainer.id));
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes('--detach')).length, 0, 'nothing is ever restarted');
    assert.equal(rig.fakes.docker('stop').filter((call) => call.args.includes(keptContainer.id)).length, 0);

    // The kept one is confirmed to the platform, which already had it running: an answer, not an error.
    assert.deepEqual(rig.platform.eventNames(kept), ['started']);
    assert.equal(rig.agent.local.get(kept)?.startedConfirmed, true);
    assert.deepEqual(rig.platform.eventNames(dead), ['exited']);
    assert.equal(rig.platform.events(dead)[0]?.['exit_code'], 137);

    const left = rig.fakes.read().containers.map((container) => container.id);
    assert.deepEqual(new Set(left), new Set([keptContainer.id, deadContainer.id]));
  });

  test('a rental whose container vanished is told to the platform as gone, never restarted', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    const job = rig.platform.jobs.get(jobId);
    if (job !== undefined) job.state = 'running';
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'removed']);
    assert.equal(rig.fakes.docker('run').length, 0);
  });

  test('a job accepted before the restart carries on from its check', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    const job = rig.platform.jobs.get(jobId);
    if (job !== undefined) job.state = 'accepted';
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_passed', 'started']);
  });

  test('a job that had passed its check but never started is given up, not started on a stale check', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    const job = rig.platform.jobs.get(jobId);
    if (job !== undefined) job.state = 'starting';
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'failed']);
    assert.equal(rig.fakes.docker('run').length, 0);
  });

  test('a job past its running deadline is not started', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob({ running_by: '2026-12-01T09:59:59.000Z' });
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), []);
    assert.equal(rig.fakes.docker('run').length, 0);
  });
});

describe('cut off from the platform', () => {
  test('after 60 s without an accepted heartbeat every WATT container is paused, and resumed when the platform still wants it', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    await step(rig);

    rig.clock += 59_000;
    await rig.agent.watchdog();
    assert.equal(rig.fakes.docker('pause').length, 0, 'not before the minute is up');
    rig.clock += 2_000;
    await rig.agent.watchdog();
    assert.equal(rig.fakes.read().containers[0]?.status, 'paused');
    assert.equal(rig.agent.cutOff, 'paused');

    // A feed read while cut off resumes nothing.
    await step(rig);
    assert.equal(rig.fakes.read().containers[0]?.status, 'paused');

    // Back in contact, with the job still wanted: resumed, not restarted.
    const beat = await rig.agent.heartbeat();
    assert.equal(beat.kind, 'ok');
    /* That heartbeat went out with the container still paused, and said so: a paused
     * container serves nobody, so it is never reported running. */
    const reported = rig.platform.heartbeats().pop()?.['jobs'] as Record<string, unknown>[];
    assert.deepEqual(reported.map((job) => [job['job_id'], job['state']]), [[jobId, 'starting']]);
    assert.equal(rig.agent.cutOff, null);
    await step(rig);
    assert.equal(rig.fakes.read().containers[0]?.status, 'running');
    assert.equal(rig.fakes.docker('unpause').length, 1);
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes('--detach')).length, 1);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_passed', 'started']);
  });

  test('a paused container whose rental the platform ended is removed when contact returns, not resumed', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    await step(rig);
    rig.clock += 61_000;
    await rig.agent.watchdog();
    rig.platform.orderRemoval(jobId);
    await rig.agent.heartbeat();
    await step(rig);
    assert.equal(rig.fakes.docker('unpause').length, 0);
    assert.deepEqual(rig.fakes.read().containers, []);
  });

  test('after 30 minutes every WATT container is removed, whatever the platform last said', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);
    rig.clock += 61_000;
    await rig.agent.watchdog();
    rig.clock += 30 * 60_000;
    await rig.agent.watchdog();
    await rig.agent.idle();
    assert.equal(rig.agent.cutOff, 'removed');
    assert.deepEqual(rig.fakes.read().containers, []);
    assert.equal(scrubs().length, 1, 'and the GPU is scrubbed');
  });

  test('a cut-off that began before a restart is still counted after it', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);
    rig.clock += 61_000;
    rig.restart();
    await rig.agent.prepare({ isolation: false });
    await rig.agent.watchdog();
    assert.equal(rig.fakes.read().containers[0]?.status, 'paused');
  });
});

describe('refused for good', () => {
  const refusal = (code: string) => ({ status: 403, body: { error: { code, message: 'no', details: null } } });

  test('a heartbeat answered host_token_revoked pauses every WATT container at once, and one accepted later resumes what the platform still wants', async () => {
    rig = await makeRig({ fakes: { gpus: [fakeGpu(0), fakeGpu(1)] } });
    await online(rig);
    const first = rig.platform.addJob();
    await step(rig);
    assert.equal(rig.fakes.read().containers[0]?.status, 'running');

    rig.platform.intercept = (request) => (request.path === '/v1/host/agent/heartbeat' ? refusal('host_token_revoked') : null);
    assert.deepEqual(await rig.agent.heartbeat(), { kind: 'refused', status: 403, code: 'host_token_revoked' });
    assert.equal(rig.fakes.read().containers[0]?.status, 'paused', 'at once, not a minute after the last accepted heartbeat');
    assert.equal(rig.agent.cutOff, 'paused');
    assert.ok(rig.log.lines.some((line) => line.includes('the platform no longer accepts this machine')));

    // Nothing resumes or starts while it is refused, however many feeds it reads.
    const second = rig.platform.addJob({ gpu_uuid: gpuUuid(2), ssh_port: 40_002 });
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(second), []);
    assert.deepEqual(rig.fakes.read().containers.map((container) => container.status), ['paused']);

    // Taken back — a suspension lifted, say: resumed, not restarted, because its job is still wanted.
    rig.platform.intercept = null;
    assert.equal((await rig.agent.heartbeat()).kind, 'ok');
    assert.equal(rig.agent.cutOff, null);
    await step(rig);
    assert.equal(rig.fakes.read().containers.find((container) => container.labels['watt.job'] === first)?.status, 'running');
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes(`watt-${first}`)).length, 1, 'never restarted');
    assert.deepEqual(rig.platform.eventNames(second), ['accepted', 'check_passed', 'started'], 'and work held back starts');
  });

  test('a job feed answered host_suspended pauses too; a refusal that is not for good waits out the minute', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);

    rig.platform.intercept = (request) => (request.path.startsWith('/v1/host/agent/heartbeat') ? { status: 503, body: {} } : null);
    assert.equal((await rig.agent.heartbeat()).kind, 'refused');
    assert.equal(rig.fakes.read().containers[0]?.status, 'running', 'a failing platform is not a refusal: the watchdog’s minute applies');
    assert.equal(rig.agent.cutOff, null);

    rig.platform.intercept = (request) => (request.path.startsWith('/v1/host/agent/jobs') ? refusal('host_suspended') : null);
    assert.equal(await rig.agent.pollJobs(0), null);
    assert.equal(rig.fakes.read().containers[0]?.status, 'paused');
    assert.equal(rig.agent.cutOff, 'paused');
  });
});

describe('holding', () => {
  test('a start interrupted by a cut-off is taken up again from the platform’s state once contact returns', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    rig.platform.intercept = (request) => {
      if (request.body?.['event'] === 'accepted') rig.agent.cutOff = 'paused';
      return null;
    };
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted']);
    assert.equal(rig.agent.local.has(jobId), false, 'held, not given up');
    rig.platform.intercept = null;
    rig.agent.cutOff = null;
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'accepted', 'check_passed', 'started']);
  });

  test('a GPU is never scrubbed while another container is on it', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);
    const stray = existingContainer({
      labels: { 'watt.job': id('hjb'), 'watt.machine': id('hmc'), 'watt.role': 'rental', 'watt.gpu': gpuUuid(1), 'watt.port': '40009' },
    });
    rig.fakes.change((state) => {
      state.containers.push(stray);
    });
    const before = scrubs().length;
    await step(rig);
    assert.ok(!rig.fakes.read().containers.some((container) => container.id === stray.id), 'the stray is removed');
    assert.equal(scrubs().length, before, 'but the rental’s GPU is not scrubbed under it');
    assert.ok(rig.log.lines.some((line) => line.includes('GPU not scrubbed')));
  });
});

describe('the plan itself', () => {
  const machineId = id('hmc');
  const spec = (jobId: string, gpu: string, port: number): RunSpec => ({
    jobId,
    kind: 'rental',
    desired: 'running',
    gpuUuid: gpu,
    sshPort: port,
    image: TEST_IMAGE,
    publicKeys: [],
    limits: { vcpus: 8, ramGb: 48, diskGb: 200, shmGb: 16, pidsCount: 8192 },
    checkNonce: '0'.repeat(32),
    acceptByMs: 0,
    runningByMs: 0,
  });
  const container = (jobId: string, overrides: Partial<Container> = {}): Container => ({
    id: jobId.slice(-12).toLowerCase().padStart(64, 'a'),
    name: `watt-${jobId}`,
    jobId,
    machineId,
    role: 'rental',
    gpuUuid: gpuUuid(1),
    port: 40_001,
    status: 'running',
    exitCode: null,
    oomKilled: false,
    pid: 1,
    ip: '172.30.0.2',
    ...overrides,
  });

  test('a container on another GPU or port than its order says is removed, not adopted', () => {
    const jobId = id('hjb');
    const plan = planConvergence({
      feed: { serverTimeMs: 0, jobsVersion: 1, jobs: [spec(jobId, gpuUuid(2), 40_001)], unreadable: 0 },
      containers: [container(jobId)],
      local: new Map(),
      busy: new Set(),
      machineId,
      cutOff: false,
    });
    assert.deepEqual(plan.remove.map((entry) => entry.reason), ['mismatch']);
  });

  test('nothing starts and nothing is resumed while the agent is holding', () => {
    const running = id('hjb');
    const fresh = id('hjb');
    const plan = planConvergence({
      feed: { serverTimeMs: 0, jobsVersion: 1, jobs: [spec(running, gpuUuid(1), 40_001), spec(fresh, gpuUuid(2), 40_002)], unreadable: 0 },
      containers: [container(running, { status: 'paused' })],
      local: new Map(),
      busy: new Set(),
      machineId,
      cutOff: true,
    });
    assert.deepEqual(plan.start, []);
    assert.deepEqual(plan.unpause, []);
  });

  test('work in flight is left alone', () => {
    const jobId = id('hjb');
    const plan = planConvergence({
      feed: { serverTimeMs: 0, jobsVersion: 1, jobs: [], unreadable: 0 },
      containers: [container(jobId)],
      local: new Map(),
      busy: new Set([jobId]),
      machineId,
      cutOff: false,
    });
    assert.deepEqual(plan.remove, []);
  });
});
