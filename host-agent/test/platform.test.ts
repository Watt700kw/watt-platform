/**
 * The real agent against the real platform: `createApp` on a database of its own, listening
 * on a loopback port, with the agent talking to it over HTTP exactly as it would to the
 * production API (`src/marketplace/testing.ts` scripts the platform's clock, its prober's
 * reach and the sanctions list; the fake engine and driver are on the agent's side).
 *
 * This suite tests the wire: every request the agent makes must be one the platform's own
 * validation accepts, and the platform's job feed must be one the agent's own validation
 * accepts. No other suite catches a field spelled differently on the two sides.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { Agent } from '../src/agent.ts';
import { createApiClient, type ApiClient, type ApiReply } from '../src/api.ts';
import { skipReason } from '../../src/ledger/testing.ts';
import { str } from '../../src/ledger/rows.ts';
import {
  call,
  createWorld,
  freshKey,
  instanceOf,
  makeCustomer,
  makeHost,
  nextPublicIpv4,
  rentCommunity,
  seedGpuClass,
  sshKeyLine,
  syncOffers,
  type World,
} from '../../src/marketplace/testing.ts';
import { fakeGpu, fakeSystem, flagValues, isolationInstalled, makeFakes, testConfig, TEST_IMAGE, type Fakes } from './harness.ts';
import { openLink, type Link } from './deployment.ts';
import { memoryLogger } from '../src/log.ts';

const skip = skipReason();

describe('the agent against the platform', { skip }, () => {
  let world: World;
  let fakes: Fakes;
  let agent: Agent;
  let api: ApiClient;
  let link: Link;
  const replies: { readonly path: string; readonly status: number; readonly body: unknown }[] = [];
  const ip = nextPublicIpv4();

  /** One pass of the job loop, the agent's tasks run to the end. */
  async function step(): Promise<void> {
    const feed = await agent.pollJobs(0);
    assert.ok(feed !== null, 'the platform’s feed reads');
    assert.equal(feed.unreadable, 0, 'every entry of the platform’s feed passes the agent’s checks');
    await agent.converge(feed);
    await agent.idle(60_000);
  }

  async function jobOf(kind: 'rental' | 'verification'): Promise<{ id: string; port: number }> {
    const row = await world.pool.one(
      `SELECT id, ssh_port FROM host_jobs WHERE kind = $1 AND removed_at IS NULL ORDER BY assigned_at DESC LIMIT 1`,
      [kind],
    );
    assert.ok(row !== null, `a ${kind} job`);
    return { id: str(row, 'id'), port: Number(row['ssh_port']) };
  }

  before(async () => {
    if (skip) return;
    world = await createWorld('hostagent');
    const port = await world.app.server.listen(0);
    // Through a proxy that says where the machine's requests come from, as the edge does.
    link = await openLink(port, ip);
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    fakes = makeFakes({ gpus: [fakeGpu(0, { name: cls.modelName })] });
    isolationInstalled(fakes);
    // The platform under test names `registry.example/watt-rental`, the harness's test image.
    const real = createApiClient({ baseUrl: link.url, token: host.token });
    const record = (path: string, reply: ApiReply): ApiReply => {
      replies.push({ path, status: reply.status, body: reply.body });
      return reply;
    };
    api = {
      get: async (path, options) => record(path, await real.get(path, options)),
      post: async (path, body, options) => record(path, await real.post(path, body, options)),
      close: () => real.close(),
    };
    agent = new Agent({
      config: testConfig(link.url, { public_ipv4: ip, ssh_port_last: 40_015 }),
      token: host.token,
      stateDir: `${fakes.dir}/state`,
      run: fakes.run,
      system: fakeSystem(fakes.dir),
      images: [TEST_IMAGE],
      api,
      log: memoryLogger(),
      sleep: () => Promise.resolve(),
    });
    (world as unknown as { cls: typeof cls }).cls = cls;
  });

  after(async () => {
    if (skip) return;
    api.close();
    await link.close();
    fakes.close();
    await world.close();
  });

  test('registers, runs its verification, and comes online with its GPU ready', async () => {
    await agent.prepare({ isolation: false });
    const registered = await agent.register();
    assert.equal(registered.kind, 'registered', JSON.stringify(registered));
    assert.equal((await agent.heartbeat()).kind, 'ok');

    await step();
    const verification = await jobOf('verification');
    const started = replies.filter((reply) => reply.path.includes(`/jobs/${verification.id}/events`));
    assert.deepEqual(started.map((reply) => reply.status), [200, 200, 200], 'accepted, check_passed, started');

    world.reachable.add(`${ip}:${String(verification.port)}`);
    await world.app.runMarketplaceJobsOnce();
    await step();
    const removed = await world.pool.one('SELECT removed_at FROM host_jobs WHERE id = $1', [verification.id]);
    assert.ok(removed?.['removed_at'] !== null, 'the verification container is gone, and the platform knows');
    assert.deepEqual(fakes.read().containers, []);

    world.advance(16_000);
    await world.app.runMarketplaceJobsOnce();
    assert.equal((await agent.heartbeat()).kind, 'ok');
    const gpu = await world.pool.one('SELECT state FROM host_gpus LIMIT 1');
    assert.equal(gpu?.['state'], 'ready');
    const machine = await world.pool.one('SELECT state FROM host_machines LIMIT 1');
    assert.equal(machine?.['state'], 'online');
  });

  test('runs a customer’s rental with their key and only their key, and the meter starts on the platform’s own probe', async () => {
    const cls = (world as unknown as { cls: Awaited<ReturnType<typeof seedGpuClass>> }).cls;
    await syncOffers(world);
    const customer = await makeCustomer(world);
    const rented = await rentCommunity(world, customer, cls);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const instanceId = str(rented.body as Record<string, unknown>, 'id');

    await step();
    const rental = await jobOf('rental');
    const run = fakes.docker('run').find((candidate) => candidate.args.includes(`watt-${rental.id}`));
    assert.ok(run !== undefined, 'the rental container was started');
    const bare = sshKeyLine(7).split(' ').slice(0, 2).join(' ');
    assert.deepEqual(flagValues(run.args, '--env'), [`PUBLIC_KEY=${bare}`], 'the customer’s key, without the comment that names them');
    assert.deepEqual(flagValues(run.args, '--publish'), [`0.0.0.0:${String(rental.port)}:22/tcp`]);

    world.reachable.add(`${ip}:${String(rental.port)}`);
    await world.app.runMarketplaceJobsOnce();
    await world.app.runMachineJobsOnce(world.nowIso());
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'running', JSON.stringify(instance));

    world.advance(15_000);
    await world.app.runMarketplaceJobsOnce();
    assert.equal((await agent.heartbeat()).kind, 'ok');
    const job = await world.pool.one('SELECT state, last_good_at FROM host_jobs WHERE id = $1', [rental.id]);
    assert.equal(job?.['state'], 'running');
    assert.ok(job?.['last_good_at'] !== null, 'the agent’s heartbeat was good for the rental');

    const stop = await call(world, 'POST', `/v1/instances/${instanceId}/stop`, { token: customer.session, key: freshKey('stop') });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    await step();
    const after = await world.pool.one('SELECT state, removed_at FROM host_jobs WHERE id = $1', [rental.id]);
    assert.ok(after?.['removed_at'] !== null, 'the container was removed and the platform freed the GPU');
    assert.deepEqual(fakes.read().containers, []);
  });

  test('nothing the agent sent was refused for its shape', () => {
    const refused = replies.filter((reply) => reply.status === 422 || reply.status === 400);
    assert.deepEqual(refused, []);
  });
});
