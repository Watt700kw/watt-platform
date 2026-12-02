/**
 * The server boots from its own entry point, with deposits on, and answers.
 *
 * Every other test builds the app through `createApp`. Production runs
 * `node src/api/index.ts`, and `main()` is the only code between the environment and a
 * listening socket, so a defect there would pass the rest of the suite and stop a
 * deployment from booting.
 *
 * This spawns the real entry point against a fresh database, with the sanctions list
 * served from a local socket so the deposit wiring runs all the way through, and checks
 * that it is up and that the deposit route is mounted.
 */

import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFixture, seedCatalog, seedWallet, skipReason } from '../ledger/testing.ts';
import { newId } from '../ledger/ids.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dbName = `watt_boot_smoke_${process.pid}`;

/** Sixty well-formed addresses: past the floor below which the list counts as truncated. */
function fakeList(): string {
  return Array.from({ length: 60 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`).join('\n');
}

/** What every spawned entry point gets: enough to boot, and no supplier key from the shell. */
const ENTRY_ENV = {
  IP_DIGEST_SALT: 'boot-smoke-salt-0123456789abcdef',
  TREASURY_ADDRESS: '0x11960486Fe86bD0edD16B0E74bEF95dd8691092A',
  TREASURY_SIGNER: 'kms://arn:aws:kms:eu-west-1:000000000000:key/boot-smoke',
  PORT: '0',
  HOST: '127.0.0.1',
  /* Blank, so a key exported where the suite runs never rents a real machine. */
  WATT_MACHINE_PROVIDER: '',
  WATT_SUPPLIER_MODULES: '',
};

type Booted = { readonly banner: Record<string, unknown>; readonly base: string; readonly stop: () => Promise<void> };

/** Spawns `node src/api/index.ts` and resolves once it prints its banner. */
async function boot(env: Record<string, string>): Promise<Booted> {
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  const db = `${dbName}_${String(Math.floor(Math.random() * 1e9))}`;
  await admin.query(`CREATE DATABASE ${db}`);
  const list: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(fakeList());
  });
  await new Promise<void>((resolve) => list.listen(0, '127.0.0.1', resolve));
  const listPort = (list.address() as AddressInfo).port;
  const child = spawn(process.execPath, ['src/api/index.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...ENTRY_ENV,
      DATABASE_URL: withDatabase(BASE_URL, db),
      WATT_SANCTIONS_LIST_URL: `http://127.0.0.1:${String(listPort)}/list.txt`,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const stop = async (): Promise<void> => {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    await new Promise<void>((resolve) => list.close(() => resolve()));
    await admin.query(`DROP DATABASE IF EXISTS ${db}`);
    await admin.end();
  };
  try {
    const banner = await new Promise<Record<string, unknown>>((resolve, reject) => {
      let buffered = '';
      const timer = setTimeout(() => reject(new Error(`no banner within 45s. stderr:\n${stderr}`)), 45_000);
      child.stdout.on('data', (chunk: Buffer) => {
        buffered += chunk.toString();
        for (const line of buffered.split('\n')) {
          if (!line.includes('watt api listening')) continue;
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`the server exited with ${String(code)} before listening. stderr:\n${stderr}`));
      });
    });
    return { banner, base: `http://127.0.0.1:${String(banner['port'])}`, stop };
  } catch (error: unknown) {
    await stop();
    throw error;
  }
}

describe('booting the real entry point', { skip }, () => {
  test('comes up, says so, serves the console and mounts deposits', { timeout: 60_000 }, async () => {
    const { banner, base, stop } = await boot({});
    try {
      assert.match(String(banner['deposits']), /^USDG by transfer to 0x11960486fe86bd0edd16b0e74bef95dd8691092a/);

      const health = await fetch(`${base}/v1/health`);
      assert.equal(health.status, 200);
      assert.equal(((await health.json()) as { status: string }).status, 'ok');

      const intents = await fetch(`${base}/v1/topups/intents`, { method: 'POST' });
      assert.equal(intents.status, 401, 'the deposit route is not mounted, or answers without a session');

      const page = await (await fetch(`${base}/`)).text();
      assert.match(page, /<title>WATT/);
    } finally {
      await stop();
    }
  });

  test('boots under WATT_ENV=production, with no free credit and no placeholder outputs', { timeout: 60_000 }, async () => {
    /* The harness catalog throws at import under production, so this proves nothing on
     * the boot path imports it, and that free credit and placeholder outputs are off. */
    const { banner, base, stop } = await boot({
      WATT_ENV: 'production',
      WATT_DEMO_CREDIT_UC: '20000',
      WATT_PLACEHOLDER_PROVIDER: '1',
    });
    try {
      assert.equal(banner['demo_credit_uc'], null, 'free credit is granted in production');
      assert.match(String(banner['provider']), /^none/, 'the placeholder model provider is wired in production');
      assert.equal((await fetch(`${base}/v1/health`)).status, 200);
    } finally {
      await stop();
    }
  });

  test('keeps deposits off when the treasury is a placeholder', { timeout: 60_000 }, async () => {
    /* With a placeholder such as 0x...0001, every intent would pay USDG to an address
     * nobody controls. Deposits stay off, and the banner names the variable. */
    const { banner, base, stop } = await boot({ TREASURY_ADDRESS: '0x0000000000000000000000000000000000000001' });
    try {
      assert.match(String(banner['deposits']), /^off — TREASURY_ADDRESS is 0x0+1, a placeholder/);
      const intents = await fetch(`${base}/v1/topups/intents`, { method: 'POST' });
      assert.equal(intents.status, 404, 'a deposit route was mounted against a placeholder treasury');
    } finally {
      await stop();
    }
  });

});

/**
 * Spawns the entry point for a boot that must not happen, and says how it ended.
 *
 * Waits for `close`, not `exit`: the refusal is a line on stderr, and the streams can
 * still be open when the process has exited. The database URL points at nothing, so a
 * refusal that stopped working fails here instead of migrating somebody's database.
 */
async function refusedBoot(env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['src/api/index.ts'], {
    cwd: repoRoot,
    env: { ...process.env, ...ENTRY_ENV, DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/never', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    /* A boot that was not refused listens for ever. Ending it here makes the
     * assertions fail rather than the timeout, and leaves no server behind. */
    if (stdout.includes('watt api listening')) child.kill('SIGTERM');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number | null>((resolve) => child.once('close', (exitCode) => resolve(exitCode)));
  return { code, stdout, stderr };
}

/** A supplier this suite brings, loaded the way a deployment loads its own. */
const SUPPLIER = fileURLToPath(new URL('../../test/harness/supplier-fixture.ts', import.meta.url));

describe('refusing to boot', () => {
  test('a machine supplier nobody can rent from stops the boot, and the message names the variable', { timeout: 60_000 }, async () => {
    for (const [env, said] of [
      [{ WATT_MACHINE_PROVIDER: 'gamma' }, /^api: WATT_MACHINE_PROVIDER is "gamma", and no supplier is registered\./m],
      [{ WATT_MACHINE_PROVIDER: 'gamma', WATT_SUPPLIER_MODULES: SUPPLIER }, /^api: WATT_MACHINE_PROVIDER is "gamma", and the registered suppliers are beta\.$/m],
      [{ WATT_MACHINE_PROVIDER: 'beta', WATT_SUPPLIER_MODULES: SUPPLIER }, /^api: WATT_MACHINE_PROVIDER is beta and it is not configured/m],
      [{ WATT_SUPPLIER_MODULES: './no-such-supplier.ts' }, /^api: WATT_SUPPLIER_MODULES: \.\/no-such-supplier\.ts did not load/m],
    ] as const) {
      const ended = await refusedBoot(env);
      assert.equal(ended.code, 1, `${JSON.stringify(env)} booted, or died some other way:\n${ended.stderr}`);
      assert.match(ended.stderr, said);
      assert.doesNotMatch(ended.stdout, /watt api listening/);
    }
  });

  test('a supplier switched while a machine is live at the old one stops the boot, and says what to do', { skip, timeout: 60_000 }, async () => {
    /* Booted, the customer's stop would close the meter and send the destroy to the new
     * supplier, and the reconciler would never list the old one's machine. A platform that
     * health-checks keeps the previous deployment serving while this one fails. */
    const fixture = await createFixture('boot_elsewhere');
    try {
      const { machineClassId } = await seedCatalog(fixture.pool);
      const wallet = await seedWallet(fixture.pool);
      const alpha = newId('provider');
      await fixture.pool.query(`INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, 'alpha', 'Alpha', 'compute')`, [alpha]);
      const live = newId('instance');
      await fixture.pool.query(
        `INSERT INTO instances
           (id, wallet_id, machine_class_id, provider_id, provider_instance_id, requested, state,
            rate_uc_per_hour, requested_at, answered_at)
         VALUES ($1, $2, $3, $4, 'pod-at-alpha', '{"class":"rtx4090-24"}'::jsonb, 'running', 210000, now(), now())`,
        [live, wallet.walletId, machineClassId, alpha],
      );

      const ended = await refusedBoot({
        DATABASE_URL: withDatabase(BASE_URL, fixture.databaseName),
        WATT_SUPPLIER_MODULES: SUPPLIER,
        WATT_MACHINE_PROVIDER: 'beta',
        BETA_API_KEY: 'k',
        /* Off, so the boot reads nothing from the network before it refuses. */
        WATT_DEPOSITS: 'off',
      });

      assert.equal(ended.code, 1, `it booted, or died some other way:\n${ended.stderr}`);
      assert.match(ended.stderr, new RegExp(`^api: machines are still live elsewhere: 1 at alpha \\(${live}\\)\\. This deployment rents from beta`, 'm'));
      assert.doesNotMatch(ended.stdout, /watt api listening/);
    } finally {
      await fixture.close();
    }
  });
});

describe('the entry point', () => {
  test('calls main() as the very last statement of index.ts', () => {
    /* The boot test above sets the sanctions list URL, so it never evaluates a default
     * declared at module level. A constant declared after the call would be in its
     * temporal dead zone when `main` reads it, so the order itself is checked. */
    const source = readFileSync(join(repoRoot, 'src/api/index.ts'), 'utf8').trimEnd();
    assert.ok(
      source.endsWith(`if (process.argv[1] !== undefined && process.argv[1].endsWith('api/index.ts')) {\n  await main();\n}`),
      'something follows the top-level await main() in src/api/index.ts; move it above the call',
    );
  });
});
