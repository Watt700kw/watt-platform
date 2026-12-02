/**
 * The agent's pure parts: the configuration it refuses to start without, the token file's
 * permissions, what it reads from the driver and the engine, the state file, the log lines,
 * and the start script it shares with the product.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkResultOf } from '../src/checks.ts';
import { DEFAULT_DOCKER_CONFIG, DEFAULT_STATE_DIR } from '../src/constants.ts';
import { COMMANDS } from '../src/exec.ts';
import { apiUrlOf, ConfigError, isPublicIpv4, loadToken, parseConfig } from '../src/config.ts';
import { runFailureOf } from '../src/engine.ts';
import { egressKbit } from '../src/firewall.ts';
import { ALLOWED_IMAGES, START_SCRIPT } from '../src/image.ts';
import { engineFacts, leadingVersion, mountOf, parseGpuLine, queryHardwareFaults, selectGpus } from '../src/inventory.ts';
import { clean, format, redact } from '../src/log.ts';
import { parseState, StateStore } from '../src/state.ts';
import { fakeGpu, fakeSystem, gpuUuid, makeFakes, TOKEN, type Fakes } from './harness.ts';

const EXAMPLE = {
  api_url: 'https://api.watt.locker',
  public_ipv4: '45.10.20.30',
  ssh_port_first: 40_000,
  ssh_port_last: 40_099,
  gpus: 'all',
  reserve_vcpus: 2,
  reserve_ram_gb: 8,
  uplink_mbps: 500,
  label: 'rig in the garage',
};

describe('the configuration', () => {
  test('reads the documented file', () => {
    assert.deepEqual(parseConfig(JSON.stringify(EXAMPLE)), {
      apiUrl: 'https://api.watt.locker',
      publicIpv4: '45.10.20.30',
      sshPortFirst: 40_000,
      sshPortLast: 40_099,
      gpus: 'all',
      reserveVcpus: 2,
      reserveRamGb: 8,
      uplinkMbps: 500,
      label: 'rig in the garage',
    });
  });

  test('refuses plain http except to a loopback address, and URLs that carry more than a place', () => {
    assert.equal(apiUrlOf('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    assert.equal(apiUrlOf('https://api.watt.locker/'), 'https://api.watt.locker');
    for (const url of ['http://api.watt.locker', 'ftp://api.watt.locker', 'https://user:pw@api.watt.locker', 'https://api.watt.locker/?x=1', 'not a url']) {
      assert.throws(() => apiUrlOf(url), ConfigError, url);
    }
  });

  test('refuses an address customers could not reach', () => {
    for (const address of ['10.0.0.5', '192.168.1.20', '172.20.0.1', '100.64.1.1', '127.0.0.1', '169.254.169.254', '203.0.113.7', '224.0.0.1', '45.010.20.30', '256.1.1.1']) {
      assert.equal(isPublicIpv4(address), false, address);
      assert.throws(() => parseConfig(JSON.stringify({ ...EXAMPLE, public_ipv4: address })), /public_ipv4/);
    }
    assert.equal(isPublicIpv4('45.10.20.30'), true);
  });

  test('refuses an unknown setting rather than ignoring a typo', () => {
    assert.throws(() => parseConfig(JSON.stringify({ ...EXAMPLE, ssh_port_frist: 40_000 })), /unknown setting "ssh_port_frist"/);
  });

  test('needs the uplink, which the egress limits are split from, and a range of at least two ports', () => {
    const { uplink_mbps: _omitted, ...withoutUplink } = EXAMPLE;
    assert.throws(() => parseConfig(JSON.stringify(withoutUplink)), /uplink_mbps/);
    assert.throws(() => parseConfig(JSON.stringify({ ...EXAMPLE, ssh_port_last: 40_000 })), /ssh_port_last/);
    assert.throws(() => parseConfig(JSON.stringify({ ...EXAMPLE, gpus: ['all; rm -rf /'] })), /gpus/);
  });
});

describe('the token file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'watt-token-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('is read only when its owner alone can read it, and the token never appears in a refusal', () => {
    const path = join(dir, 'token');
    writeFileSync(path, `${TOKEN}\n`, { mode: 0o600 });
    assert.equal(loadToken(path), TOKEN);
    chmodSync(path, 0o640);
    assert.throws(
      () => loadToken(path),
      (error: unknown) => error instanceof ConfigError && /readable by its owner only/.test(error.message) && !error.message.includes(TOKEN),
    );
    chmodSync(path, 0o600);
    assert.throws(() => loadToken(path, 12_345), /must be owned by/);
    writeFileSync(path, 'wh_short\n', { mode: 0o600 });
    assert.throws(() => loadToken(path), /does not hold a host token/);
  });
});

describe('what the driver says', () => {
  test('a line of the GPU query, with the fields a consumer card does not have', () => {
    assert.deepEqual(parseGpuLine(`0, ${gpuUuid(1)}, Example GPU 24GB, 24564, 00000000:01:00.0, 550.120, [N/A], 35, 97, 20480`), {
      index: 0,
      uuid: gpuUuid(1),
      name: 'Example GPU 24GB',
      memoryBytes: 25_757_220_864,
      pciBusId: '00000000:01:00.0',
      driverVersion: '550.120',
      migEnabled: false,
      temperatureCelsius: 35,
      utilizationPerMille: 970,
      memoryUsedBytes: 21_474_836_480,
    });
    assert.equal(parseGpuLine(`1, ${gpuUuid(2)}, Example GPU 80GB, 81559, 00000000:41:00.0, 550.54.15, Enabled, [N/A], [N/A], [N/A]`)?.migEnabled, true);
    assert.equal(parseGpuLine('Unable to determine the device handle for GPU0000:01:00.0: GPU is lost.'), null);
    assert.equal(parseGpuLine(`0, ${gpuUuid(1)}, Example\u0007GPU, 24564, 00000000:01:00.0, 550.120, [N/A], 35, 97, 20480`), null, 'no control characters in a model name');
  });

  test('selects the configured GPUs by UUID or index, in index order', () => {
    const gpus = [fakeGpu(1), fakeGpu(0)].map((gpu) =>
      parseGpuLine([gpu.index, gpu.uuid, gpu.name, gpu.memoryMib, gpu.pci, gpu.driver, gpu.mig, gpu.temperature, gpu.utilization, gpu.memoryUsedMib].join(', ')),
    ).filter((gpu) => gpu !== null);
    assert.deepEqual(selectGpus(gpus, 'all').map((gpu) => gpu.index), [0, 1]);
    assert.deepEqual(selectGpus(gpus, [1]).map((gpu) => gpu.index), [1]);
    assert.deepEqual(selectGpus(gpus, [gpuUuid(1)]).map((gpu) => gpu.index), [0]);
  });

  describe('against the fake driver', () => {
    let fakes: Fakes;
    beforeEach(() => {
      fakes = makeFakes({ gpus: [fakeGpu(0, { ecc: 4 }), fakeGpu(1, { remapFailed: true }), fakeGpu(2)] });
    });
    afterEach(() => fakes.close());

    test('hardware faults are uncorrectable ECC errors and a failed row remap, and nothing a customer’s program can raise', async () => {
      const faults = await queryHardwareFaults(fakes.run);
      assert.deepEqual([...faults.entries()], [
        [gpuUuid(1), 4],
        [gpuUuid(2), 1],
        [gpuUuid(3), 0],
      ]);
      // Error classes 13, 31 and 43 (a customer's illegal access, faulting kernel) live in the
      // kernel log, which the agent never reads.
      assert.ok(!fakes.calls().some((call) => call.args.some((arg) => /xid|dmesg|journal/i.test(arg))));
    });

    test('the engine’s facts: version, live-restore, quota from an XFS project-quota mount, user namespaces', async () => {
      const system = fakeSystem(fakes.dir);
      assert.deepEqual(await engineFacts(fakes.run, system), {
        version: '27.3.1',
        gpuRuntime: true,
        gpuToolkitVersion: '1.17.8',
        storageQuota: true,
        liveRestore: true,
        usernsRemap: false,
        rootDir: fakes.dir,
      });
      fakes.change((state) => {
        state.info['ServerVersion'] = '24.0.7+dfsg1';
        state.info['LiveRestoreEnabled'] = false;
        state.info['SecurityOptions'] = ['name=seccomp,profile=builtin', 'name=userns'];
        state.toolkit = null;
      });
      const noQuota = fakeSystem(fakes.dir, { mounts: () => [{ point: '/', type: 'ext4', options: ['rw'] }] });
      assert.deepEqual(await engineFacts(fakes.run, noQuota), {
        version: '24.0.7',
        gpuRuntime: false,
        gpuToolkitVersion: '0',
        storageQuota: false,
        liveRestore: false,
        usernsRemap: true,
        rootDir: fakes.dir,
      });
    });
  });

  test('versions and mounts', () => {
    assert.equal(leadingVersion('27.3.1'), '27.3.1');
    assert.equal(leadingVersion('v1.17.8-rc1'), '1.17.8');
    assert.equal(leadingVersion('garbage'), null);
    const mounts = [
      { point: '/', type: 'ext4', options: ['rw'] },
      { point: '/data', type: 'xfs', options: ['prjquota'] },
      { point: '/data/docker-other', type: 'ext4', options: ['rw'] },
    ];
    assert.equal(mountOf('/data/docker', mounts)?.type, 'xfs');
    assert.equal(mountOf('/var/lib/docker', mounts)?.type, 'ext4');
  });
});

describe('the engine’s failures and the check’s output', () => {
  test('a failed run is classified from the engine’s message into the platform’s codes', () => {
    assert.equal(runFailureOf('Bind for 0.0.0.0:40001 failed: port is already allocated'), 'port_in_use');
    assert.equal(runFailureOf('Error response from daemon: No such image: x@sha256:ab'), 'image_missing');
    assert.equal(runFailureOf('nvidia-container-cli: device error: unknown device'), 'gpu_unavailable');
    assert.equal(runFailureOf("--storage-opt is supported only for overlay over xfs with 'pquota' mount option"), 'start_error');
  });

  test('the check’s output is one JSON line of figures, held to the nonce', () => {
    const nonce = 'a'.repeat(32);
    const line = (fields: Record<string, unknown>): string => `noise\n${JSON.stringify({ nonce, ok: true, visible: 1, memory_bytes: 100, scrubbed_bytes: 90, elapsed_ms: 5, ...fields })}\n`;
    assert.deepEqual(checkResultOf(line({}), nonce), { ok: true, memoryBytes: 100, scrubbedBytes: 90, elapsedMs: 5 });
    assert.deepEqual(checkResultOf(line({ nonce: 'b'.repeat(32) }), nonce), { ok: false, reason: 'bad_output' });
    assert.deepEqual(checkResultOf(line({ scrubbed_bytes: 101 }), nonce), { ok: false, reason: 'bad_output' });
    assert.deepEqual(checkResultOf(line({ visible: 2 }), nonce), { ok: false, reason: 'bad_output' });
    assert.deepEqual(checkResultOf(line({ memory_bytes: 1.5 }), nonce), { ok: false, reason: 'bad_output' });
    assert.deepEqual(checkResultOf(line({ ok: false, error: 'device_not_visible' }), nonce), { ok: false, reason: 'device_not_visible' });
    assert.deepEqual(checkResultOf('Traceback (most recent call last):\n', nonce), { ok: false, reason: 'bad_output' });
  });

  test('egress is split evenly after the host’s share, and never to nothing', () => {
    assert.equal(egressKbit(500, 1), 400_000);
    assert.equal(egressKbit(1_000, 8), 100_000);
    assert.equal(egressKbit(1, 8), 1_000);
  });
});

describe('the state file', () => {
  test('keeps only well-formed fields, and a broken file starts afresh rather than stopping the agent', () => {
    assert.equal(parseState('{').seq, 0);
    assert.deepEqual(parseState(JSON.stringify({ seq: -1, machine_id: 'hmc_x', accepted_gpus: [gpuUuid(1), 'GPU-bad'] })), {
      machineId: null,
      seq: 0,
      lastHeartbeatOkAtMs: null,
      registeredHash: null,
      acceptedGpus: [gpuUuid(1)],
      machineState: null,
      lastError: null,
    });
  });

  test('is written whole, owner-only, and a sequence number never goes back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'watt-state-'));
    try {
      const store = new StateStore(dir);
      assert.equal(store.nextSeq(), 1);
      store.resync(40);
      store.resync(7);
      assert.equal(store.nextSeq(), 41);
      assert.equal(new StateStore(dir).state.seq, 41);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the journal', () => {
  test('a line cannot be forged and never carries a token', () => {
    assert.equal(redact(`token ${TOKEN} and wh_ABC`), 'token wh_… and wh_…');
    assert.equal(clean('a\nb\u001b[31m'), 'a?b?[31m');
    const line = format('warn', 'refused', { reason: 'x\n<3>forged line', token: TOKEN });
    assert.ok(!line.includes('\n'));
    assert.ok(line.startsWith('<4>refused '));
    assert.ok(!line.includes(TOKEN));
  });
});

describe('the image and the start script', () => {
  test('the start script sets the banner, turns passwords off and hands over to the image', () => {
    assert.match(START_SCRIPT, /PasswordAuthentication no/);
    assert.match(START_SCRIPT, /exec \/start\.sh$/);
  });

  test('one image is allowed, pinned by a digest', () => {
    assert.equal(ALLOWED_IMAGES.length, 1);
    const [image] = ALLOWED_IMAGES;
    assert.match(`${String(image?.repository)}:${String(image?.tag)}`, /^[a-z0-9./-]+:[\w.-]+$/);
    assert.match(image?.digest ?? '', /^sha256:[0-9a-f]{64}$/);
  });
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('the unit and the guide', () => {
  test('the systemd unit runs the agent as the design says', () => {
    const unit = readFileSync(join(ROOT, 'host-agent', 'systemd', 'watt-agent.service'), 'utf8');
    const settings = new Map(
      unit
        .split('\n')
        .filter((line) => /^[A-Za-z]+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    assert.equal(settings.get('ExecStart'), '/usr/bin/node /opt/watt-agent/src/main.ts run');
    assert.equal(settings.get('Restart'), 'always');
    assert.equal(settings.get('User'), 'root');
    assert.equal(settings.get('Requires'), 'docker.service');
    assert.equal(settings.get('NoNewPrivileges'), 'yes');
    assert.equal(settings.get('ProtectSystem'), 'full');
    assert.equal(settings.get('ProtectHome'), 'yes');
    assert.equal(settings.get('PrivateTmp'), 'yes');
    assert.equal(`/var/lib/${String(settings.get('StateDirectory'))}`, DEFAULT_STATE_DIR);
    assert.equal(settings.get('Environment'), `DOCKER_CONFIG=${DEFAULT_DOCKER_CONFIG}`);
  });

  test('the guide’s example configuration is one the agent reads', () => {
    const guide = readFileSync(join(ROOT, 'docs', 'host-agent.md'), 'utf8');
    const example = /## 4\. Configuration[\s\S]*?```json\n([\s\S]*?)```/.exec(guide)?.[1];
    assert.ok(example !== undefined, 'the guide has its example');
    const config = parseConfig(example);
    assert.equal(config.uplinkMbps, 500);
    const table = guide.slice(guide.indexOf('| Setting | Meaning |'), guide.indexOf('## 5.'));
    for (const key of Object.keys(JSON.parse(example) as Record<string, unknown>)) {
      assert.ok(table.includes(`\`${key}\``), `the guide explains ${key}`);
    }
  });

  test('the guide names every program the agent runs', () => {
    const guide = readFileSync(join(ROOT, 'docs', 'host-agent.md'), 'utf8');
    for (const command of COMMANDS) assert.ok(guide.includes(`\`${command}\``), `the guide names ${command}`);
  });
});
