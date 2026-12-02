/**
 * `watt-agent` as a host runs it: the real entry point in its own process, with the fake
 * engine and driver as the only programs on its `PATH` and a fake platform at `api_url`.
 * `run` is started, serves, and is stopped with SIGTERM, as systemd stops it.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FakePlatform, makeFakes, PUBLIC_IPV4, TOKEN, type Fakes } from './harness.ts';

const MAIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts');

type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string };

let fakes: Fakes;
let platform: FakePlatform;
let paths: { config: string; token: string; state: string };

function agent(args: readonly string[], options: { readonly until?: () => boolean } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', MAIN, ...args, '--config', paths.config, '--token', paths.token, '--state', paths.state], {
      env: { PATH: fakes.bin, DOCKER_CONFIG: join(fakes.dir, 'engine') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const until = options.until;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (until !== undefined) {
      timer = setInterval(() => {
        if (until()) {
          clearInterval(timer);
          child.kill('SIGTERM');
        }
      }, 50);
    }
    child.on('close', (code) => {
      clearInterval(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

beforeEach(async () => {
  fakes = makeFakes();
  platform = await new FakePlatform().start();
  paths = { config: join(fakes.dir, 'agent.json'), token: join(fakes.dir, 'token'), state: join(fakes.dir, 'state') };
  writeFileSync(
    paths.config,
    JSON.stringify({
      api_url: platform.url,
      public_ipv4: PUBLIC_IPV4,
      ssh_port_first: 40_000,
      ssh_port_last: 40_099,
      gpus: 'all',
      reserve_vcpus: 2,
      reserve_ram_gb: 8,
      uplink_mbps: 500,
      label: 'rig in the garage',
    }),
  );
  writeFileSync(paths.token, `${TOKEN}\n`, { mode: 0o600 });
});

afterEach(async () => {
  await platform.close();
  fakes.close();
});

describe('watt-agent', () => {
  test('without a command prints its usage and exits 2', async () => {
    const ran = await agent([]);
    assert.equal(ran.code, 2);
    assert.match(ran.stderr, /usage: watt-agent <register\|run\|status>/);
  });

  test('register registers once and writes the machine id, and never prints the token', async () => {
    const ran = await agent(['register']);
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /machine registered/);
    assert.ok(!(ran.stdout + ran.stderr).includes(TOKEN.slice(3)));
    const state = JSON.parse(readFileSync(join(paths.state, 'state.json'), 'utf8')) as { machine_id: string };
    assert.equal(state.machine_id, platform.machineId);
  });

  test('refuses a token file others can read, naming the fix', async () => {
    chmodSync(paths.token, 0o644);
    const ran = await agent(['register']);
    assert.equal(ran.code, 1);
    assert.match(ran.stdout, /readable by its owner only: chmod 600/);
    assert.equal(platform.received.length, 0, 'nothing was sent');
  });

  test('status reports what this machine knows without contacting the platform or printing the token', async () => {
    await agent(['register']);
    const before = platform.received.length;
    const ran = await agent(['status', '--json']);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(platform.received.length, before, 'status sends nothing');
    assert.ok(!ran.stdout.includes(TOKEN.slice(3)));
    const report = JSON.parse(ran.stdout) as { state: { machineId: string }; tokenProblem: string | null; gpus: unknown[] };
    assert.equal(report.state.machineId, platform.machineId);
    assert.equal(report.tokenProblem, null);
    assert.equal(report.gpus.length, 1);
    const text = await agent(['status']);
    assert.match(text.stdout, /machine\s+hmc_/);
    assert.match(text.stdout, /readable by its owner only/);
  });

  test('run installs the isolation rules, registers, heartbeats, and stops cleanly on SIGTERM, leaving containers as they are', async () => {
    const ran = await agent(['run'], { until: () => platform.heartbeats().length > 0 });
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /agent starting/);
    assert.match(ran.stdout, /stopping/);
    assert.match(ran.stdout, /containers are left as they are/);
    assert.ok(fakes.read().iptables['WATT-ISOLATION'] !== undefined, 'the rules went in before anything else');
    assert.ok(platform.received.some((request) => request.path === '/v1/host/agent/register'));
    assert.equal(fakes.docker('rm').length + fakes.docker('stop').length, 0, 'a stop of the agent stops no container');
  });

  test('run refuses to serve when the isolation rules cannot be put in place', async () => {
    fakes.change((state) => {
      delete state.iptables['DOCKER-USER'];
    });
    const ran = await agent(['run']);
    assert.equal(ran.code, 1);
    assert.match(ran.stdout, /DOCKER-USER chain is missing/);
    assert.equal(platform.received.length, 0, 'it never registered');
  });
});
