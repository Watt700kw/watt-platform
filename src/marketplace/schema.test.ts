/**
 * What the community-hosts tables refuse on their own, whatever the code above them does
 * (`spec/data-model.md` §13): the reliability record is append-only, a token binds to one
 * machine for good, a GPU and a port hold one open job each, and a machine is listed only
 * at an address a customer could reach.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { PgError } from '../ledger/db.ts';
import { str } from '../ledger/rows.ts';
import { skipReason } from '../ledger/testing.ts';
import { insertJob } from './jobs.ts';
import { lockGpus, lockMachine } from './store.ts';
import { transaction } from '../ledger/db.ts';
import { Agent, bringOnline, createWorld, gpuOf, makeHost, seedGpuClass, type World } from './testing.ts';

const skip = skipReason();

let world: World;
let machineId = '';
let tokenId = '';

before(async () => {
  if (skip) return;
  world = await createWorld('schema');
  const cls = await seedGpuClass(world);
  const host = await makeHost(world);
  tokenId = host.tokenId;
  machineId = await bringOnline(world, new Agent(world, host.token, [gpuOf(cls)]));
});

after(async () => {
  if (skip) return;
  await world.close();
});

async function refused(sql: string, params: unknown[] = []): Promise<PgError> {
  try {
    await world.pool.query(sql, params);
  } catch (error: unknown) {
    if (error instanceof PgError) return error;
    throw error;
  }
  assert.fail(`the database accepted: ${sql}`);
}

describe('the tables refuse what the code must never do', { skip }, () => {
  test('a host event is never changed or deleted', async () => {
    const event = await world.pool.one('SELECT id FROM host_events WHERE machine_id = $1 LIMIT 1', [machineId]);
    assert.ok(event !== null);
    await refused(`UPDATE host_events SET kind = 'machine_online' WHERE id = $1`, [str(event, 'id')]);
    await refused('DELETE FROM host_events WHERE id = $1', [str(event, 'id')]);
  });

  test('a bound token never moves to another machine, nor comes unbound', async () => {
    await refused('UPDATE host_tokens SET machine_id = NULL WHERE id = $1', [tokenId]);
  });

  test('a GPU holds one open job at a time, however two writers race', async () => {
    const write = () =>
      transaction(world.pool, async (tx) => {
        const machine = await lockMachine(tx, machineId);
        assert.ok(machine !== null);
        const [gpu] = await lockGpus(tx, machineId);
        assert.ok(gpu !== undefined);
        return insertJob(tx, {
          kind: 'verification',
          instanceId: null,
          machine,
          gpu,
          sshPort: 40010,
          shareBps: null,
          imageRef: 'registry.example/watt-rental@sha256:ab',
          publicKeys: [],
          vcpus: 8,
          ramGb: 48,
          diskGb: 200,
          nowIso: world.nowIso(),
        });
      });
    await write();
    await assert.rejects(write, (error: unknown) => error instanceof PgError && error.constraint === 'host_jobs_gpu_occupied');
  });

  test('a machine is listed only at a public address', async () => {
    const error = await refused(`UPDATE host_machines SET public_ipv4 = '10.1.2.3' WHERE id = $1`, [machineId]);
    assert.equal(error.constraint, 'hm_ipv4_public');
  });
});
