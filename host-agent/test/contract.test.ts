/**
 * The container the agent starts is the contract of `docs/marketplace.md` §8, whatever the
 * platform asks: one GPU, the allowlisted digest, the customer's keys and only those, one
 * published port, no mount, no privilege, no host namespace, IPv6 off — and the isolation
 * rules in place before it starts.
 *
 * Every assertion is on the argument array the fake engine was actually run with.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES } from '../src/engine.ts';
import { BLOCKED_DESTINATIONS, forwardRules, inputRules } from '../src/firewall.ts';
import { START_SCRIPT } from '../src/image.ts';
import { CHECK_SCRIPT } from '../src/checks.ts';
import { flagValues, gpuUuid, keyLine, makeRig, online, PUBLIC_IPV4, runOf, step, TEST_IMAGE_REF, type Rig } from './harness.ts';

let rig: Rig;

afterEach(async () => {
  await rig.close();
});

describe('a rental container', () => {
  beforeEach(async () => {
    rig = await makeRig();
    await online(rig);
  });

  test('is started from the allowlisted digest, on one GPU, with the customer’s keys and nothing else', async () => {
    const keys = [keyLine(7), keyLine(9)];
    const jobId = rig.platform.addJob({ public_keys: keys });
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_passed', 'started']);

    const args = runOf(rig.fakes, jobId);
    assert.equal(args[0], 'run');
    assert.deepEqual(flagValues(args, '--gpus'), [`device=${gpuUuid(1)}`], 'one GPU, by its UUID');
    assert.deepEqual(flagValues(args, '--publish'), ['0.0.0.0:40001:22/tcp'], 'one published port, the one the platform chose');
    assert.deepEqual(flagValues(args, '--env'), [`PUBLIC_KEY=${keys.join('\n')}`], 'the customer’s keys, and no other variable');
    assert.deepEqual(flagValues(args, '--network'), ['watt']);
    assert.deepEqual(flagValues(args, '--sysctl'), ['net.ipv6.conf.all.disable_ipv6=1']);
    assert.deepEqual(flagValues(args, '--cap-drop'), ['ALL']);
    assert.deepEqual(flagValues(args, '--cap-add'), [...CAPABILITIES]);
    assert.deepEqual(flagValues(args, '--security-opt'), ['no-new-privileges']);
    assert.deepEqual(flagValues(args, '--restart'), ['no']);
    assert.deepEqual(flagValues(args, '--log-driver'), ['none']);
    assert.deepEqual(flagValues(args, '--pull'), ['never']);
    assert.deepEqual(flagValues(args, '--hostname'), ['watt']);
    assert.deepEqual(flagValues(args, '--cpus'), ['8']);
    assert.deepEqual(flagValues(args, '--memory'), ['48g']);
    assert.deepEqual(flagValues(args, '--memory-swap'), ['48g'], 'no swap');
    assert.deepEqual(flagValues(args, '--pids-limit'), ['8192']);
    assert.deepEqual(flagValues(args, '--shm-size'), ['16g']);
    assert.deepEqual(flagValues(args, '--storage-opt'), ['size=200G']);
    assert.equal(flagValues(args, '--dns').length, 2, 'the release’s resolvers, not the host’s');

    // The image by digest, then the start script, which is a constant.
    assert.deepEqual(args.slice(-4), [TEST_IMAGE_REF, 'bash', '-c', START_SCRIPT]);

    for (const forbidden of ['--privileged', '--mount', '-v', '--volume', '--volumes-from', '--device', '--pid', '--ipc', '--uts', '--userns', '--cgroupns', '--group-add', '--env-file', '--add-host', '--entrypoint', '--tmpfs']) {
      assert.ok(!args.includes(forbidden), `no ${forbidden}`);
    }
    assert.ok(!args.some((arg) => /docker\.sock/.test(arg)), 'no engine socket');
    assert.ok(!args.includes('host'), 'no host network or namespace');
  });

  test('is checked first: the pre-rental check runs the image on that GPU with no network and nothing else', async () => {
    const jobId = rig.platform.addJob();
    await step(rig);
    const checks = rig.fakes.docker('run').filter((call) => call.args.includes('--rm'));
    assert.equal(checks.length, 1);
    const check = checks[0];
    assert.ok(check !== undefined);
    assert.deepEqual(flagValues(check.args, '--gpus'), [`device=${gpuUuid(1)}`]);
    assert.deepEqual(flagValues(check.args, '--network'), ['none']);
    assert.deepEqual(flagValues(check.args, '--cap-drop'), ['ALL']);
    assert.deepEqual(flagValues(check.args, '--cap-add'), []);
    assert.deepEqual(flagValues(check.args, '--publish'), []);
    assert.ok(flagValues(check.args, '--env').includes('WATT_NONCE=4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f'), 'the job’s own nonce');
    assert.deepEqual(check.args.slice(-2), [TEST_IMAGE_REF, '-']);
    assert.equal(check.stdin, CHECK_SCRIPT, 'the script is the constant, nothing spliced in');

    const passed = rig.platform.events(jobId).find((event) => event['event'] === 'check_passed');
    assert.deepEqual(passed?.['check'], {
      nonce: '4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f',
      gpu_uuid: gpuUuid(1),
      memory_bytes: 25_757_220_864,
      scrubbed_bytes: 24_696_061_952,
      elapsed_ms: 812,
    });
  });

  test('is reported started with the container the engine made and the platform’s port', async () => {
    const jobId = rig.platform.addJob({ ssh_port: 40_007 });
    await step(rig);
    const started = rig.platform.events(jobId).find((event) => event['event'] === 'started');
    const container = rig.fakes.read().containers.find((candidate) => candidate.name === `watt-${jobId}`);
    assert.ok(container !== undefined);
    assert.deepEqual({ container_id: started?.['container_id'], ssh_port: started?.['ssh_port'] }, { container_id: container.id, ssh_port: 40_007 });
    assert.deepEqual(container.labels, {
      'watt.job': jobId,
      'watt.machine': rig.platform.machineId,
      'watt.role': 'rental',
      'watt.gpu': gpuUuid(1),
      'watt.port': '40007',
    });
  });

  test('a failed pre-rental check starts nothing and says so', async () => {
    rig.fakes.change((state) => {
      state.check.mode = 'fail';
    });
    const jobId = rig.platform.addJob();
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_failed']);
    assert.equal(rig.platform.events(jobId)[1]?.['detail'], 'device_not_visible');
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes('--detach')).length, 0);
  });

  test('a check that does not echo the job’s nonce is a failed check', async () => {
    rig.fakes.change((state) => {
      state.check.mode = 'wrong_nonce';
    });
    const jobId = rig.platform.addJob();
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_failed']);
    assert.equal(rig.platform.events(jobId)[1]?.['detail'], 'bad_output');
  });

  test('an engine that cannot bind the port fails the job port_in_use and leaves no container', async () => {
    rig.fakes.change((state) => {
      state.runFailure = { code: 125, stderr: 'docker: Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:40001 failed: port is already allocated.\n' };
    });
    const jobId = rig.platform.addJob();
    await step(rig);
    const failed = rig.platform.events(jobId).find((event) => event['event'] === 'failed');
    assert.equal(failed?.['failure'], 'port_in_use');
    assert.deepEqual(rig.fakes.read().containers, [], 'the half-made container is removed');
  });

  test('egress is rate-limited per container on the WATT bridge', async () => {
    rig.platform.addJob();
    await step(rig);
    const filters = rig.fakes.calls('tc').filter((call) => call.args[0] === 'filter');
    assert.equal(filters.length, 1);
    const args = filters[0]?.args ?? [];
    assert.deepEqual(args.slice(0, 4), ['filter', 'add', 'dev', 'br-watt']);
    const container = rig.fakes.read().containers[0];
    assert.ok(args.includes(`${String(container?.ip)}/32`));
    // 500 Mbit/s, 20% kept for the host, one GPU: 400,000 kbit for the container.
    assert.equal(args[args.indexOf('rate') + 1], '400000kbit');
  });
});

describe('the isolation rules', () => {
  beforeEach(async () => {
    rig = await makeRig();
    await online(rig, { isolation: true });
  });

  test('are installed at start: the bridge, the forward and input chains, and their jumps', () => {
    const state = rig.fakes.read();
    assert.deepEqual(state.networks, [
      {
        name: 'watt',
        driver: 'bridge',
        options: { 'com.docker.network.bridge.name': 'br-watt', 'com.docker.network.bridge.enable_icc': 'false' },
        enableIPv6: false,
      },
    ]);
    const forward = state.iptables['WATT-ISOLATION'] ?? [];
    assert.deepEqual(forward[0], ['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN']);
    for (const destination of BLOCKED_DESTINATIONS) {
      assert.ok(forward.some((rule) => rule.join(' ') === `-d ${destination} -j DROP`), `drops ${destination}`);
    }
    assert.ok(forward.some((rule) => rule.join(' ') === `-d ${PUBLIC_IPV4}/32 -j DROP`), 'drops the host’s own public address');
    assert.ok(forward.some((rule) => rule.join(' ') === '-p tcp --dport 25 -j DROP'), 'no outbound mail');
    assert.deepEqual(forward[forward.length - 1], ['-j', 'RETURN']);
    assert.deepEqual(state.iptables['WATT-INPUT'], [
      ['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'],
      ['-j', 'DROP'],
    ]);
    assert.deepEqual(state.iptables['DOCKER-USER']?.[0], ['-i', 'br-watt', '-j', 'WATT-ISOLATION']);
    assert.deepEqual(state.iptables['INPUT']?.[0], ['-i', 'br-watt', '-j', 'WATT-INPUT']);
  });

  test('switch IPv6 off on the bridge and drop it in INPUT and FORWARD', () => {
    const state = rig.fakes.read();
    assert.deepEqual(state.ip6tables['INPUT']?.[0], ['-i', 'br-watt', '-j', 'DROP']);
    assert.deepEqual(state.ip6tables['FORWARD']?.[0], ['-i', 'br-watt', '-j', 'DROP']);
    assert.equal(rig.system.sysctls.get('net/ipv6/conf/br-watt/disable_ipv6'), '1');
  });

  test('are installed once: a restart does not stack a second jump', async () => {
    rig.restart();
    await rig.agent.prepare({ isolation: true });
    const state = rig.fakes.read();
    assert.equal(state.iptables['DOCKER-USER']?.filter((rule) => rule.includes('WATT-ISOLATION')).length, 1);
    assert.equal(state.iptables['INPUT']?.filter((rule) => rule.includes('WATT-INPUT')).length, 1);
    assert.equal(state.ip6tables['FORWARD']?.length, 1);
  });

  test('a restart with the rules in place takes nothing down, not even for a moment', async () => {
    rig.platform.addJob();
    await step(rig);
    const before = rig.fakes.calls('iptables').length;
    rig.restart();
    await rig.agent.prepare({ isolation: true });
    const changes = rig.fakes
      .calls('iptables')
      .slice(before)
      .filter((call) => ['-F', '-A', '-I', '-D', '-N'].some((op) => call.args.includes(op)));
    assert.deepEqual(changes, [], 'a running container is never left behind an empty chain');
    assert.equal(rig.fakes.read().containers[0]?.status, 'running');
  });

  test('a chain changed while the agent was down is rebuilt whole at its start', async () => {
    rig.fakes.change((state) => {
      state.iptables['WATT-ISOLATION'] = (state.iptables['WATT-ISOLATION'] ?? []).filter((rule) => !rule.includes('169.254.0.0/16'));
      state.iptables['WATT-INPUT'] = [...(state.iptables['WATT-INPUT'] ?? []), ['-p', 'tcp', '--dport', '22', '-j', 'ACCEPT']];
    });
    rig.restart();
    await rig.agent.prepare({ isolation: true });
    const state = rig.fakes.read();
    assert.deepEqual(state.iptables['WATT-ISOLATION'], forwardRules(PUBLIC_IPV4), 'the metadata address is dropped again');
    assert.deepEqual(state.iptables['WATT-INPUT'], inputRules(), 'and the rule slipped in is gone');
  });

  test('a rule taken away is put back before the next container starts', async () => {
    rig.fakes.change((state) => {
      state.iptables['DOCKER-USER'] = [];
    });
    const jobId = rig.platform.addJob();
    await step(rig);
    assert.deepEqual(rig.platform.eventNames(jobId), ['accepted', 'check_passed', 'started']);
    assert.deepEqual(rig.fakes.read().iptables['DOCKER-USER']?.[0], ['-i', 'br-watt', '-j', 'WATT-ISOLATION']);
  });

  test('a rule that cannot be put back starts nothing', async () => {
    rig.fakes.change((state) => {
      state.iptables['DOCKER-USER'] = [];
      state.iptablesFails = true;
    });
    const jobId = rig.platform.addJob();
    await step(rig);
    const failed = rig.platform.events(jobId).find((event) => event['event'] === 'failed');
    assert.equal(failed?.['failure'], 'start_error');
    assert.equal(rig.fakes.docker('run').filter((call) => call.args.includes('--detach')).length, 0);
  });

  test('a network called watt that is not the agent’s is refused rather than used', async () => {
    rig.fakes.change((state) => {
      state.networks = [{ name: 'watt', driver: 'bridge', options: {}, enableIPv6: false }];
    });
    rig.restart();
    await assert.rejects(rig.agent.prepare({ isolation: true }), /exists and is not the agent's/);
  });
});
