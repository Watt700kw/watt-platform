/**
 * The agent's half of the protocol (`docs/marketplace.md` §7): what it sends, in what
 * order, and how it recovers — sequence numbers that only go up and survive a restart, a
 * retry that is a new request, a stale counter resynchronised from the platform's answer,
 * and a heartbeat that says exactly what is on the machine and nothing of the host's.
 */

import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AGENT_VERSION } from '../src/constants.ts';
import { BOOT_ID, existingContainer, fakeGpu, gpuUuid, makeRig, online, PUBLIC_IPV4, step, TEST_IMAGE, TEST_IMAGE_REF, TOKEN, type Rig } from './harness.ts';

let rig: Rig;

afterEach(async () => {
  await rig.close();
});

function seqs(): number[] {
  return rig.platform.received.filter((request) => request.method === 'POST').map((request) => Number(request.body?.['seq']));
}

describe('registration', () => {
  test('reports the machine as the platform reads it, and the token only as a bearer credential', async () => {
    rig = await makeRig();
    await online(rig);
    const request = rig.platform.received.find((candidate) => candidate.path === '/v1/host/agent/register');
    assert.ok(request !== undefined);
    assert.equal(request.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.userAgent, `watt-agent/${AGENT_VERSION}`);
    assert.deepEqual(request.body, {
      seq: 1,
      boot_id: BOOT_ID,
      agent_version: AGENT_VERSION,
      label: 'rig in the garage',
      public_ipv4: PUBLIC_IPV4,
      ssh_port_first: 40_000,
      ssh_port_last: 40_099,
      os: { arch: 'x86_64', kernel: '6.8.0-49-generic', cgroup_version: 2 },
      engine: {
        version: '27.3.1',
        gpu_runtime: true,
        gpu_toolkit_version: '1.17.8',
        storage_quota: true,
        live_restore: true,
        userns_remap: false,
      },
      driver: { version: '550.120', cuda_version: '12.4' },
      vcpus: 32,
      ram_gb: 128,
      disk_free_gb: 1_700,
      reserve_vcpus: 2,
      reserve_ram_gb: 8,
      gpus: [
        {
          index: 0,
          gpu_uuid: gpuUuid(1),
          model_name: 'Example GPU 24GB',
          memory_bytes: 25_757_220_864,
          pci_bus_id: '00000000:01:00.0',
          mig_enabled: false,
          processes_count: 0,
        },
      ],
    });
    assert.equal(rig.agent.store.state.machineId, rig.platform.machineId);
  });

  test('is not repeated by a restart with the same inventory, and is by one with a new token', async () => {
    rig = await makeRig();
    await online(rig);
    rig.restart();
    await rig.agent.prepare({ isolation: false });
    assert.equal((await rig.agent.register()).kind, 'unchanged');
    assert.equal(rig.platform.received.filter((request) => request.path === '/v1/host/agent/register').length, 1);
    rig.agent.store.update({ registeredHash: 'f'.repeat(64) });
    assert.equal((await rig.agent.register()).kind, 'registered');
  });

  test('lists only the GPUs the configuration selects; the host’s other cards are never reported', async () => {
    rig = await makeRig({ fakes: { gpus: [fakeGpu(0), fakeGpu(1)] }, config: { gpus: [gpuUuid(2)] } });
    await online(rig);
    const body = rig.platform.received.find((request) => request.path === '/v1/host/agent/register')?.body;
    assert.deepEqual((body?.['gpus'] as Record<string, unknown>[]).map((gpu) => gpu['gpu_uuid']), [gpuUuid(2)]);
    const beat = rig.platform.heartbeats()[0];
    assert.deepEqual((beat?.['gpus'] as Record<string, unknown>[]).map((gpu) => gpu['gpu_uuid']), [gpuUuid(2)]);
  });

  test('a refusal names every unmet requirement in the journal', async () => {
    rig = await makeRig();
    rig.platform.intercept = (request) =>
      request.path === '/v1/host/agent/register'
        ? {
            status: 422,
            body: {
              error: {
                code: 'host_requirements_unmet',
                message: 'This machine does not meet the host requirements.',
                details: { unmet: [{ requirement: 'cuda_version', found: '12.2', required: '>=12.4' }] },
              },
            },
          }
        : null;
    await rig.agent.prepare({ isolation: false });
    const outcome = await rig.agent.register();
    assert.equal(outcome.kind, 'refused');
    assert.ok(rig.log.lines.some((line) => line.includes('requirement=cuda_version') && line.includes('found=12.2')));
    assert.equal(rig.agent.store.state.machineId, null);
  });
});

describe('sequence numbers', () => {
  test('rise by one on every POST, are saved before they are sent, and survive a restart', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);
    const before = seqs();
    assert.deepEqual(before, before.map((_, i) => i + 1));
    const saved = JSON.parse(readFileSync(join(rig.stateDir, 'state.json'), 'utf8')) as { seq: number };
    assert.equal(saved.seq, before.length);

    rig.restart();
    await rig.agent.prepare({ isolation: false });
    await rig.agent.heartbeat();
    assert.equal(seqs().pop(), before.length + 1);
  });

  test('a retry is a new request with a fresh seq', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    let failures = 1;
    rig.platform.intercept = (request) => {
      if (request.body?.['event'] === 'accepted' && failures > 0) {
        failures -= 1;
        return { status: 503, body: { error: { code: 'service_unavailable', message: 'busy' } } };
      }
      return null;
    };
    await step(rig);
    const accepted = rig.platform.received.filter((request) => request.body?.['event'] === 'accepted');
    assert.equal(accepted.length, 2);
    assert.equal(Number(accepted[1]?.body?.['seq']), Number(accepted[0]?.body?.['seq']) + 1);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'accepted', 'check_passed', 'started']);
  });

  test('a lost state file is resynchronised from the platform’s host_seq_stale, not refused for ever', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.lastSeq = 5_000;
    rig.agent.store.update({ seq: 3 });
    const beat = await rig.agent.heartbeat();
    assert.equal(beat.kind, 'ok');
    assert.equal(seqs().pop(), 5_001);
    assert.equal(rig.agent.store.state.seq, 5_001);
    assert.ok(rig.log.lines.some((line) => line.includes('resynchronising') && line.includes('last_seq=5000')));
  });

  test('the token is never written to the journal or the state file', async () => {
    rig = await makeRig();
    await online(rig);
    rig.platform.addJob();
    await step(rig);
    rig.platform.intercept = () => ({ status: 401, body: { error: { code: 'host_token_invalid', message: `bad token ${TOKEN}` } } });
    await rig.agent.heartbeat();
    assert.ok(rig.log.lines.length > 0);
    for (const line of rig.log.lines) assert.ok(!line.includes(TOKEN.slice(3)), line);
    assert.ok(!readFileSync(join(rig.stateDir, 'state.json'), 'utf8').includes(TOKEN.slice(3)));
  });
});

describe('the heartbeat', () => {
  test('states the machine whole: GPUs with their faults, the allowlisted digests present, and every job', async () => {
    rig = await makeRig();
    await online(rig);
    const jobId = rig.platform.addJob();
    await step(rig);
    rig.fakes.change((state) => {
      state.images.push(`someone/else@sha256:${'99'.repeat(32)}`);
      const gpu = state.gpus[0];
      if (gpu !== undefined) {
        gpu.ecc = 2;
        gpu.remapFailed = true;
      }
    });
    await rig.agent.heartbeat();
    const beat = rig.platform.heartbeats().pop() ?? {};
    const container = rig.fakes.read().containers[0];
    assert.deepEqual(beat['images_present'], [TEST_IMAGE.digest], 'never the host’s other images');
    assert.deepEqual(beat['gpus'], [
      {
        gpu_uuid: gpuUuid(1),
        present: true,
        processes_count: 0,
        hardware_faults_count: 3,
        temperature_celsius: 41,
        utilization_per_mille: 0,
        memory_used_bytes: 1_048_576,
      },
    ]);
    assert.deepEqual(beat['jobs'], [{ job_id: jobId, container_id: container?.id, state: 'running' }]);
    assert.equal(beat['driver_version'], '550.120');
    assert.equal(beat['cuda_version'], '12.4');
  });

  test('a card the driver no longer sees is reported absent; a driver that does not answer, all of them', async () => {
    rig = await makeRig({ fakes: { gpus: [fakeGpu(0), fakeGpu(1)] } });
    await online(rig);
    rig.fakes.change((state) => {
      state.gpus = state.gpus.slice(1);
    });
    await rig.agent.heartbeat();
    assert.deepEqual(
      (rig.platform.heartbeats().pop()?.['gpus'] as Record<string, unknown>[]).map((gpu) => [gpu['gpu_uuid'], gpu['present']]),
      [[gpuUuid(1), false], [gpuUuid(2), true]],
    );
    rig.fakes.change((state) => {
      state.smiFails = true;
    });
    await rig.agent.heartbeat();
    assert.deepEqual(
      (rig.platform.heartbeats().pop()?.['gpus'] as Record<string, unknown>[]).map((gpu) => gpu['present']),
      [false, false],
    );
  });

  test('a check of the agent’s own on a GPU is not counted as another process on the card', async () => {
    rig = await makeRig();
    await online(rig);
    const check = existingContainer({ name: 'watt-check-aaaaaaaaaaaa', labels: { 'watt.machine': rig.platform.machineId, 'watt.role': 'check' } });
    rig.fakes.change((state) => {
      state.containers.push(check);
      state.apps = [
        { uuid: gpuUuid(1), pid: check.pid },
        { uuid: gpuUuid(1), pid: 7_777 },
      ];
    });
    await rig.agent.heartbeat();
    const gpus = rig.platform.heartbeats().pop()?.['gpus'] as Record<string, unknown>[];
    assert.equal(gpus[0]?.['processes_count'], 1, 'the stranger counts; the agent’s own check does not');
  });

  test('is skipped rather than sent false when the engine cannot be read', async () => {
    rig = await makeRig();
    await online(rig);
    const before = rig.platform.heartbeats().length;
    rig.fakes.change((state) => {
      (state as { containers: unknown }).containers = 'broken';
    });
    const outcome = await rig.agent.heartbeat();
    assert.equal(outcome.kind, 'skipped');
    assert.equal(rig.platform.heartbeats().length, before);
  });

  test('the image the platform names is pulled once, if the release allows it, and then reported present', async () => {
    rig = await makeRig({ fakes: { images: [], pullable: [TEST_IMAGE_REF] } });
    await online(rig);
    await rig.agent.idle();
    assert.equal(rig.fakes.docker('pull').length, 1);
    assert.deepEqual(rig.fakes.docker('pull')[0]?.args, ['pull', '--quiet', TEST_IMAGE_REF]);
    await rig.agent.heartbeat();
    assert.deepEqual(rig.platform.heartbeats().pop()?.['images_present'], [TEST_IMAGE.digest]);
  });
});
