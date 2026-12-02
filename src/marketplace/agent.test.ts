/**
 * The host agent's four operations, and the host's own, as an attacker would use them.
 *
 * The host has root on the machine and writes the agent, so every request here is the
 * host's word. What these suites hold the platform to:
 *
 *   - a host token reaches the agent's four routes and nothing else, and nothing but a
 *     host token reaches those four;
 *   - a token acts for its own machine alone: another host's job is `404`, exactly as
 *     a job that does not exist;
 *   - a request out of sequence changes nothing, and two agents on one token suspend
 *     the machine rather than letting either speak for it;
 *   - a machine that misses a requirement is refused whole, every unmet one named;
 *   - the platform's own probe is the one thing a host cannot fake: billing stops when
 *     it stops reaching the port, and a broken prober freezes billing rather than punish
 *     hosts for it.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { newApiKeySecret } from '../auth/keys.ts';
import { digest } from '../auth/sessions.ts';
import { newId } from '../ledger/ids.ts';
import { int, str, strOrNull } from '../ledger/rows.ts';
import { seedWallet, skipReason } from '../ledger/testing.ts';
import { HOST_TERMS_VERSION, MAX_MACHINES_PER_HOST, MIN_AGENT_VERSION, RECHECK_AFTER_FAILED_CHECK_MS } from './constants.ts';
import { registerMachine } from './agent.ts';
import { authenticateAgent } from './tokens.ts';
import {
  Agent,
  beat,
  bringOnline,
  call,
  codeOf,
  createWorld,
  detailsOf,
  freshKey,
  gpuOf,
  instanceOf,
  jobFacts,
  makeCustomer,
  makeHost,
  newHostToken,
  nextPublicIpv4,
  rentCommunity,
  seedGpuClass,
  seedHostToken,
  sessionFor,
  startRental,
  syncOffers,
  type GpuClass,
  type HostHandle,
  type World,
} from './testing.ts';

const skip = skipReason();

let world: World;

beforeEach(async () => {
  if (skip) return;
  world = await createWorld('agent');
});

afterEach(async () => {
  if (skip) return;
  await world.close();
});

type Listed = { readonly cls: GpuClass; readonly host: HostHandle; readonly agent: Agent; readonly machineId: string };

async function listedMachine(): Promise<Listed> {
  const cls = await seedGpuClass(world);
  const host = await makeHost(world);
  const agent = new Agent(world, host.token, [gpuOf(cls)]);
  const machineId = await bringOnline(world, agent);
  await syncOffers(world);
  return { cls, host, agent, machineId };
}

async function rented(listed: Listed): Promise<{ instanceId: string; jobId: string }> {
  const customer = await makeCustomer(world);
  const reply = await rentCommunity(world, customer, listed.cls);
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const instanceId = str(reply.body as Record<string, unknown>, 'id');
  const jobId = await startRental(world, listed.agent, instanceId);
  return { instanceId, jobId };
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const row = await world.pool.one(sql, params);
  return row === null ? 0 : int(row, 'n');
}

describe('a host token reaches the agent’s routes, and nothing else does', { skip }, () => {
  test('a host token on a customer route is unauthenticated', async () => {
    const host = await makeHost(world);
    for (const path of ['/v1/balance', '/v1/instances', '/v1/host', '/v1/host/earnings']) {
      const reply = await call(world, 'GET', path, { token: host.token });
      assert.equal(reply.status, 401, `${path}: ${JSON.stringify(reply.body)}`);
      assert.equal(codeOf(reply), 'unauthenticated', path);
    }
  });

  test('a session or an API key on an agent route is told the one credential it takes', async () => {
    const host = await makeHost(world);
    const secret = newApiKeySecret();
    await world.pool.query(
      `INSERT INTO api_keys (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc)
       VALUES ($1, $2, 'key', $3, $4, 'machines:read,machines:write', 1000000)`,
      [newId('apiKey'), host.walletId, secret.slice(0, 11), digest(secret)],
    );
    for (const credential of [host.session, secret, undefined]) {
      const reply = await call(world, 'GET', '/v1/host/agent/jobs', credential === undefined ? {} : { token: credential });
      assert.equal(reply.status, 401, JSON.stringify(reply.body));
      assert.equal(codeOf(reply), 'unauthenticated');
      assert.deepEqual(detailsOf(reply)['credentials'], ['host_token']);
    }
    const forged = await call(world, 'GET', '/v1/host/agent/jobs', { token: `wh_${'Z'.repeat(32)}` });
    assert.equal(forged.status, 401);
    assert.equal(codeOf(forged), 'host_token_invalid');
  });

  test('a token acts for its own machine: another host’s job is not found, and nothing about it changes', async () => {
    const a = await listedMachine();
    const b = await listedMachine();
    const { jobId } = await rented(a);
    const before = await jobFacts(world, jobId);

    // Host B's agent, reporting on host A's job: every event, never found.
    for (const body of [
      { event: 'exited', exit_code: 0 },
      { event: 'removed' },
      { event: 'failed', failure: 'start_error' },
    ]) {
      const reply = await b.agent.event(jobId, body);
      assert.equal(reply.status, 404, JSON.stringify(reply.body));
      assert.equal(codeOf(reply), 'not_found');
    }
    // And the same answer as a job that does not exist at all.
    const nowhere = await b.agent.event(newId('hostJob'), { event: 'removed' });
    assert.equal(nowhere.status, 404);
    assert.deepEqual(detailsOf(nowhere), detailsOf(await b.agent.event(jobId, { event: 'removed' })));

    const after = await jobFacts(world, jobId);
    assert.equal(after['state'], before['state']);
    assert.equal(after['ended_at'], before['ended_at']);
    // Nor does host B's feed or heartbeat ever see it.
    assert.equal((await b.agent.jobs()).some((job) => job.job_id === jobId), false);
    const claim = await b.agent.heartbeat({ jobs: [{ job_id: jobId, state: 'exited', exit_code: 0 }] });
    assert.equal(claim.status, 200);
    assert.equal((await jobFacts(world, jobId))['ended_at'], before['ended_at']);
  });
});

describe('registering a machine', { skip }, () => {
  test('a machine that misses the requirements is refused whole, every unmet one named, and its token stays unbound', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const agent = new Agent(world, host.token, [gpuOf(cls)], '192.168.1.20');
    const reply = await agent.register({
      driver: { version: '535.104.05', cuda_version: '12.2' },
      engine: {
        version: '27.3.1',
        gpu_runtime: true,
        gpu_toolkit_version: '1.17.3',
        storage_quota: false,
        live_restore: true,
        userns_remap: true,
      },
    });
    assert.equal(reply.status, 422, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'host_requirements_unmet');
    const unmet = (detailsOf(reply)['unmet'] as { requirement: string }[]).map((entry) => entry.requirement).sort();
    assert.deepEqual(unmet, ['cuda_version', 'gpu_toolkit_version', 'public_ipv4', 'storage_quota']);
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines'), 0);
    const token = await world.pool.one('SELECT machine_id FROM host_tokens WHERE id = $1', [host.tokenId]);
    assert.equal(strOrNull(token ?? {}, 'machine_id'), null);
  });

  test('a token binds to the first machine it registers, once', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const agent = new Agent(world, host.token, [gpuOf(cls)]);
    const first = await agent.register();
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const again = await agent.register();
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(str(again.body as Record<string, unknown>, 'machine_id'), str(first.body as Record<string, unknown>, 'machine_id'));

    /* The same token from another address speaks for the same machine, never a second
     * one: here the machine's first check is still open, so the move itself is refused. */
    const elsewhere = new Agent(world, host.token, [gpuOf(cls)]);
    elsewhere.seq = agent.seq;
    elsewhere.bootId = agent.bootId;
    const moved = await elsewhere.register();
    assert.equal(moved.status, 409, JSON.stringify(moved.body));
    assert.equal(codeOf(moved), 'host_machine_busy');
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines'), 1);
    const token = await world.pool.one('SELECT machine_id FROM host_tokens WHERE id = $1', [host.tokenId]);
    assert.equal(str(token ?? {}, 'machine_id'), str(first.body as Record<string, unknown>, 'machine_id'));
  });

  test('one token registering at twenty addresses at once makes one machine, and leaves none without its token', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    /* Straight to the platform, past this process's limit of two requests in flight per
     * token: that limit is one process's, and the database is what holds for every one. */
    const credential = await authenticateAgent(world.pool, host.token, world.nowIso());
    const agents = Array.from({ length: 20 }, () => new Agent(world, host.token, [gpuOf(cls)]));
    const outcomes = await Promise.allSettled(
      agents.map((agent) => registerMachine(world.app.marketplace, credential, agent.registration(), world.nowIso(), agent.ip)),
    );
    const created = outcomes.filter((outcome) => outcome.status === 'fulfilled' && outcome.value.status === 201);
    assert.equal(created.length, 1, JSON.stringify(outcomes.map((outcome) => outcome.status)));
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') assert.equal((outcome.reason as { code?: string }).code, 'conflict', String(outcome.reason));
    }
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines WHERE host_id = $1', [host.hostId]), 1);
    assert.equal(
      await count(
        `SELECT count(*)::int AS n FROM host_machines m
          WHERE m.host_id = $1 AND NOT EXISTS (SELECT 1 FROM host_tokens t WHERE t.machine_id = m.id AND t.revoked_at IS NULL)`,
        [host.hostId],
      ),
      0,
      'no machine left behind for a fresh token to adopt',
    );
  });

  test('a host lists at most ten machines, however many of its tokens register at once', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const tokens = [host.token];
    for (let i = 0; i < 13; i += 1) tokens.push((await seedHostToken(world, host)).secret);
    const replies = await Promise.all(tokens.map((token) => new Agent(world, token, [gpuOf(cls)]).register()));
    assert.equal(replies.filter((reply) => reply.status === 201).length, MAX_MACHINES_PER_HOST);
    for (const reply of replies.filter((candidate) => candidate.status !== 201)) {
      assert.equal(codeOf(reply), 'host_requirements_unmet', JSON.stringify(reply.body));
      assert.deepEqual((detailsOf(reply)['unmet'] as { requirement: string }[]).map((entry) => entry.requirement), ['machines_per_host']);
    }
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines WHERE host_id = $1', [host.hostId]), MAX_MACHINES_PER_HOST);
  });

  test('a machine taken back by a fresh token counts against the limit too', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    let first = '';
    for (let i = 0; i < MAX_MACHINES_PER_HOST; i += 1) {
      const token = i === 0 ? host.token : (await seedHostToken(world, host)).secret;
      const reply = await new Agent(world, token, [gpuOf(cls)]).register();
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      if (i === 0) first = str(reply.body as Record<string, unknown>, 'machine_id');
    }
    /* An eleventh machine with no token: a fresh token from its address must not take it
     * back past the limit. */
    const orphanIp = nextPublicIpv4();
    await world.pool.query(
      `INSERT INTO host_machines
       SELECT (jsonb_populate_record(NULL::host_machines,
                 to_jsonb(m) || jsonb_build_object('id', $2::text, 'public_ipv4', $3::text, 'state', 'offline', 'last_seq', 0))).*
         FROM host_machines m WHERE m.id = $1`,
      [first, newId('hostMachine'), orphanIp],
    );
    const fresh = await seedHostToken(world, host);
    const reply = await new Agent(world, fresh.secret, [gpuOf(cls)], orphanIp).register();
    assert.equal(reply.status, 422, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'host_requirements_unmet');
    const token = await world.pool.one('SELECT machine_id FROM host_tokens WHERE id = $1', [fresh.id]);
    assert.equal(token?.['machine_id'], null);
  });

  test('another machine at a listed address is refused', async () => {
    const listed = await listedMachine();
    const other = await makeHost(world);
    const squatter = new Agent(world, other.token, [gpuOf(listed.cls)], listed.agent.ip);
    const reply = await squatter.register();
    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'conflict');
  });

  test('an agent older than the platform accepts is told to upgrade', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const reply = await new Agent(world, host.token, [gpuOf(cls)]).register({ agent_version: '0.0.9' });
    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'host_agent_outdated');
    assert.equal(detailsOf(reply)['min_agent_version'], MIN_AGENT_VERSION);
  });

  test('a decimal where an integer belongs is refused, never rounded', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const reply = await new Agent(world, host.token, [gpuOf(cls)]).register({ ram_gb: 95 / 2 });
    assert.equal(reply.status, 422, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'validation_failed');
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines'), 0);
  });

  test('the address, the ports and the GPUs cannot change under an open job', async () => {
    const listed = await listedMachine();
    await rented(listed);
    const reply = await listed.agent.register({ ssh_port_first: 41000, ssh_port_last: 41015 });
    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'host_machine_busy');
    const machine = await world.pool.one('SELECT ssh_port_first FROM host_machines WHERE id = $1', [listed.machineId]);
    assert.equal(int(machine ?? {}, 'ssh_port_first'), 40000);
  });
});

describe('an address is a machine’s only if its requests come from it', { skip }, () => {
  test('a host cannot list a stranger’s address, however it fills in X-Forwarded-For, and its owner still can', async () => {
    const cls = await seedGpuClass(world);
    const stranger = nextPublicIpv4(); // somebody's SSH server, nothing to do with WATT
    const host = await makeHost(world);
    const liar = new Agent(world, host.token, [gpuOf(cls)], stranger);
    liar.from = nextPublicIpv4(); // where the host's own requests come from

    const refused = await liar.register();
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(codeOf(refused), 'host_requirements_unmet');
    const unmet = detailsOf(refused)['unmet'] as { requirement: string; found: string; required: string }[];
    assert.deepEqual(unmet.map((entry) => entry.requirement), ['public_ipv4']);
    assert.equal(unmet[0]?.found, stranger);
    assert.ok(unmet[0]?.required.includes(liar.from), 'it is told the address it was seen from');

    // An entry the client writes itself comes before the edge's own, and proves nothing.
    liar.from = `${stranger}, ${liar.from}`;
    const forged = await liar.register();
    assert.equal(codeOf(forged), 'host_requirements_unmet', JSON.stringify(forged.body));
    assert.equal(await count('SELECT count(*)::int AS n FROM host_machines'), 0);
    const token = await world.pool.one('SELECT machine_id FROM host_tokens WHERE id = $1', [host.tokenId]);
    assert.equal(token?.['machine_id'], null, 'the token stays unbound');

    // The address's own machine, from the address itself, is listed.
    const owner = await makeHost(world);
    const real = await new Agent(world, owner.token, [gpuOf(cls)], stranger).register();
    assert.equal(real.status, 201, JSON.stringify(real.body));
  });

  test('a host cannot ask which addresses are hosts’: a listed address and a free one get the same refusal', async () => {
    const listed = await listedMachine();
    const curious = await makeHost(world);
    const agent = new Agent(world, curious.token, [gpuOf(listed.cls)]);
    assert.equal((await agent.register()).status, 201);
    // Its own check given up and its container gone, so nothing holds the machine where it is.
    for (const job of await agent.jobs()) {
      if (job.desired_state === 'running') await agent.event(job.job_id, { event: 'failed', failure: 'start_error' });
      await agent.event(job.job_id, { event: 'removed' });
    }

    const held = await agent.register({ public_ipv4: listed.agent.ip });
    const free = await agent.register({ public_ipv4: nextPublicIpv4() });
    for (const reply of [held, free]) {
      assert.equal(reply.status, 422, JSON.stringify(reply.body));
      assert.equal(codeOf(reply), 'host_requirements_unmet');
      assert.deepEqual((detailsOf(reply)['unmet'] as { requirement: string }[]).map((entry) => entry.requirement), ['public_ipv4']);
    }
    const machine = await world.pool.one('SELECT host(public_ipv4) AS ip FROM host_machines WHERE id = $1', [agent.machineId]);
    assert.equal(str(machine ?? {}, 'ip'), agent.ip, 'nothing moved');
  });

  test('a GPU another machine lists is refused by itself, and the rest of the machine registers', async () => {
    const cls = await seedGpuClass(world);
    const theirs = gpuOf(cls);
    const squatter = await makeHost(world);
    assert.equal((await new Agent(world, squatter.token, [theirs]).register()).status, 201);

    const owner = await makeHost(world);
    const other = gpuOf(cls);
    const reply = await new Agent(world, owner.token, [theirs, other]).register();
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    const body = reply.body as { accepted_gpus: { gpu_uuid: string }[]; refused_gpus: { gpu_uuid: string; reason: string }[] };
    assert.deepEqual(body.refused_gpus, [{ gpu_uuid: theirs.uuid, reason: 'listed_elsewhere' }]);
    assert.deepEqual(body.accepted_gpus.map((gpu) => gpu.gpu_uuid), [other.uuid]);
  });
});

describe('the sequence and the boot id', { skip }, () => {
  test('a request that reuses a sequence number changes nothing', async () => {
    const listed = await listedMachine();
    const machine = await world.pool.one('SELECT last_seq, last_heartbeat_at FROM host_machines WHERE id = $1', [
      listed.machineId,
    ]);
    world.advance(5_000);
    listed.agent.seq -= 1;
    const replayed = await listed.agent.heartbeat();
    assert.equal(replayed.status, 409, JSON.stringify(replayed.body));
    assert.equal(codeOf(replayed), 'host_seq_stale');
    assert.equal(detailsOf(replayed)['last_seq'], int(machine ?? {}, 'last_seq'));
    const after = await world.pool.one('SELECT last_heartbeat_at FROM host_machines WHERE id = $1', [listed.machineId]);
    assert.deepEqual(after?.['last_heartbeat_at'], machine?.['last_heartbeat_at'], 'a refused heartbeat recorded nothing');
  });

  test('two agents on one token suspend the machine and end its rentals', async () => {
    const listed = await listedMachine();
    const { jobId } = await rented(listed);
    // The agent reboots: a new boot id replaces the old one.
    const oldBoot = listed.agent.bootId;
    listed.agent.bootId = `boot-${newId('request').slice(-10).toLowerCase()}`;
    assert.equal((await listed.agent.heartbeat()).status, 200);
    // And a second agent, still on the old boot id, speaks for the same machine.
    const twin = new Agent(world, listed.host.token, listed.agent.gpus, listed.agent.ip);
    twin.bootId = oldBoot;
    twin.seq = listed.agent.seq;
    const reply = await twin.heartbeat();
    assert.equal(reply.status, 403, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'host_suspended');
    assert.equal(detailsOf(reply)['reason'], 'token_conflict');

    const machine = await world.pool.one('SELECT state, suspended_reason FROM host_machines WHERE id = $1', [listed.machineId]);
    assert.equal(str(machine ?? {}, 'state'), 'suspended');
    assert.equal((await jobFacts(world, jobId))['end_reason'], 'host_lost');
    assert.equal(
      await count(`SELECT count(*)::int AS n FROM incidents WHERE kind = 'host_anomaly' AND ref_id = $1`, [listed.machineId]),
      1,
    );
    // Neither agent speaks for it now (five seconds on: one token's heartbeats are one per five seconds).
    world.advance(5_000);
    assert.equal((await listed.agent.heartbeat()).status, 403);
  });
});

describe('revoking a host token', { skip }, () => {
  test('the agent is refused at once, and the rental ends at its last confirmed second', async () => {
    world.advance(150_000);
    const listed = await listedMachine();
    const { instanceId, jobId } = await rented(listed);
    await beat(world, listed.agent);
    const answered = (await instanceOf(world, instanceId)).answeredAt ?? '';
    const lastGood = world.nowMs();

    world.advance(5_000);
    const revoke = await call(world, 'DELETE', `/v1/host/tokens/${listed.host.tokenId}`, { token: listed.host.session });
    assert.equal(revoke.status, 204, JSON.stringify(revoke.body));
    const again = await call(world, 'DELETE', `/v1/host/tokens/${listed.host.tokenId}`, { token: listed.host.session });
    assert.equal(again.status, 204, 'revoking a revoked token is not an error');

    const refused = await listed.agent.heartbeat();
    assert.equal(refused.status, 403);
    assert.equal(codeOf(refused), 'host_token_revoked');
    assert.equal((await jobFacts(world, jobId))['end_reason'], 'host_lost');

    await world.app.runMarketplaceJobsOnce();
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'stopped');
    assert.equal(instance.meteredSeconds, Math.floor((lastGood - Date.parse(answered)) / 1000));
  });

  test('a token of another host cannot be revoked by this one', async () => {
    const a = await makeHost(world);
    const b = await makeHost(world);
    const reply = await call(world, 'DELETE', `/v1/host/tokens/${a.tokenId}`, { token: b.session });
    assert.equal(reply.status, 404, JSON.stringify(reply.body));
    const token = await world.pool.one('SELECT revoked_at FROM host_tokens WHERE id = $1', [a.tokenId]);
    assert.equal(token?.['revoked_at'], null);
  });

  test('a fresh token registered from the same address takes the machine back', async () => {
    const listed = await listedMachine();
    await call(world, 'DELETE', `/v1/host/tokens/${listed.host.tokenId}`, { token: listed.host.session });
    const fresh = await newHostToken(world, listed.host.session);
    listed.agent.token = fresh.secret;
    const reply = await listed.agent.register();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(str(reply.body as Record<string, unknown>, 'machine_id'), listed.machineId);
  });
});

describe('becoming a host', { skip }, () => {
  test('a blocked wallet is refused before anything is created', async () => {
    const wallet = await seedWallet(world.pool);
    world.sanctions.set(wallet.address, 'blocked');
    const session = await sessionFor(world, wallet.walletId);
    const reply = await call(world, 'POST', '/v1/host', {
      token: session,
      key: freshKey('host'),
      body: { terms_version: HOST_TERMS_VERSION },
    });
    assert.equal(reply.status, 403, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'wallet_sanctioned');
    assert.equal(await count('SELECT count(*)::int AS n FROM hosts'), 0);
  });

  test('the current terms must be named, and a wallet is a host once', async () => {
    const wallet = await seedWallet(world.pool);
    const session = await sessionFor(world, wallet.walletId);
    const stale = await call(world, 'POST', '/v1/host', { token: session, key: freshKey('host'), body: { terms_version: '2020-01-01' } });
    assert.equal(stale.status, 422, JSON.stringify(stale.body));
    const ok = await call(world, 'POST', '/v1/host', { token: session, key: freshKey('host'), body: { terms_version: HOST_TERMS_VERSION } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const twice = await call(world, 'POST', '/v1/host', { token: session, key: freshKey('host'), body: { terms_version: HOST_TERMS_VERSION } });
    assert.equal(twice.status, 409, JSON.stringify(twice.body));
    const view = await call(world, 'GET', '/v1/host', { token: session });
    assert.equal(view.status, 200);
    assert.equal((view.body as { share_bps: number }).share_bps, 7500);
  });

  test('a host token is shown once: a replay of its creation carries no secret', async () => {
    const host = await makeHost(world);
    const key = freshKey('token');
    const first = await call(world, 'POST', '/v1/host/tokens', { token: host.session, key, body: { label: 'rig two' } });
    assert.equal(first.status, 201);
    assert.match(String((first.body as { secret: string }).secret), /^wh_[0-9A-HJKMNP-TV-Z]{32}$/);
    const replay = await call(world, 'POST', '/v1/host/tokens', { token: host.session, key, body: { label: 'rig two' } });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers['idempotent-replay'], 'true');
    assert.equal((replay.body as { secret: unknown }).secret, null);
    const listed = await call(world, 'GET', '/v1/host/tokens', { token: host.session });
    assert.equal(JSON.stringify(listed.body).includes(String((first.body as { secret: string }).secret)), false);
  });
});

describe('invite-only', { skip }, () => {
  test('a wallet not on the list can neither host nor rent a community GPU, and can once it is', async () => {
    await world.close();
    world = await createWorld('agent_invite', { admission: { hosts: 'allowlist', customers: 'allowlist' } });
    const wallet = await seedWallet(world.pool);
    const session = await sessionFor(world, wallet.walletId);
    const refused = await call(world, 'POST', '/v1/host', { token: session, key: freshKey('host'), body: { terms_version: HOST_TERMS_VERSION } });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(codeOf(refused), 'community_invite_required');

    await world.pool.query(
      `INSERT INTO community_allowlist (id, role, address, added_by, added_at) VALUES ($1, 'host', $2, 'operator', $3)`,
      [newId('communityAllowlist'), wallet.address, world.nowIso()],
    );
    const admitted = await call(world, 'POST', '/v1/host', { token: session, key: freshKey('host'), body: { terms_version: HOST_TERMS_VERSION } });
    assert.equal(admitted.status, 201, JSON.stringify(admitted.body));

    const customer = await makeCustomer(world);
    const cls = await seedGpuClass(world);
    const rent = await rentCommunity(world, customer, cls);
    assert.equal(rent.status, 403, JSON.stringify(rent.body));
    assert.equal(codeOf(rent), 'community_invite_required');
  });
});

describe('what an agent reports about a job', { skip }, () => {
  test('a check carrying another job’s nonce proves nothing', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world);
    assert.equal((await rentCommunity(world, customer, listed.cls)).status, 201);
    const job = (await listed.agent.jobs()).find((candidate) => candidate.kind === 'rental');
    assert.ok(job !== undefined);
    assert.equal((await listed.agent.event(job.job_id, { event: 'accepted' })).status, 200);
    const forged = await listed.agent.event(job.job_id, {
      event: 'check_passed',
      check: { nonce: 'f'.repeat(32), gpu_uuid: job.gpu_uuid, memory_bytes: 1, scrubbed_bytes: 1, elapsed_ms: 1 },
    });
    assert.equal(forged.status, 409, JSON.stringify(forged.body));
    assert.equal((await jobFacts(world, job.job_id))['state'], 'accepted');
  });

  test('a container started on a port the job was not given is refused', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world);
    assert.equal((await rentCommunity(world, customer, listed.cls)).status, 201);
    const job = (await listed.agent.jobs()).find((candidate) => candidate.kind === 'rental');
    assert.ok(job !== undefined);
    await listed.agent.event(job.job_id, { event: 'accepted' });
    await listed.agent.event(job.job_id, {
      event: 'check_passed',
      check: { nonce: job.check_nonce, gpu_uuid: job.gpu_uuid, memory_bytes: 1, scrubbed_bytes: 1, elapsed_ms: 1 },
    });
    const started = await listed.agent.event(job.job_id, { event: 'started', container_id: 'c-1', ssh_port: (job.ssh_port ?? 0) + 1 });
    assert.equal(started.status, 409, JSON.stringify(started.body));
    assert.equal((await jobFacts(world, job.job_id))['state'], 'starting');
  });

  test('a container that exited ends the rental while the meter ticks, and the stopper stops it', async () => {
    const listed = await listedMachine();
    const { instanceId, jobId } = await rented(listed);
    await beat(world, listed.agent);
    world.advance(5_000);
    // The heartbeat records the exit and does not wait on the meter's locks, nor it on them.
    const [heartbeat] = await Promise.all([
      listed.agent.heartbeat({ jobs: [{ job_id: jobId, state: 'exited', exit_code: 0 }] }),
      world.app.runJobsOnce(world.nowIso()),
    ]);
    assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.body));
    assert.equal((await jobFacts(world, jobId))['end_reason'], 'container_exited');
    await world.app.runMarketplaceJobsOnce();
    assert.equal((await instanceOf(world, instanceId)).state, 'stopped');
    const event = await world.pool.one(`SELECT kind FROM host_events WHERE job_id = $1 AND kind LIKE 'rental_%' ORDER BY occurred_at DESC, id DESC LIMIT 1`, [jobId]);
    assert.equal(str(event ?? {}, 'kind'), 'rental_completed', 'a clean exit is the customer’s, not a drop');
    const gpu = await world.pool.one('SELECT state FROM host_gpus WHERE machine_id = $1', [listed.machineId]);
    assert.equal(str(gpu ?? {}, 'state'), 'ready', 'a customer’s own exit never marks the host’s card');
  });

  test('a GPU whose check failed is checked again only after a while, not on the next heartbeat', async () => {
    const cls = await seedGpuClass(world);
    const host = await makeHost(world);
    const agent = new Agent(world, host.token, [gpuOf(cls)]);
    assert.equal((await agent.register()).status, 201);
    const [first] = await agent.jobs();
    assert.ok(first !== undefined && first.kind === 'verification');
    assert.equal((await agent.event(first.job_id, { event: 'accepted' })).status, 200);
    assert.equal((await agent.event(first.job_id, { event: 'check_failed', detail: 'no device' })).status, 200);
    assert.equal((await agent.event(first.job_id, { event: 'removed' })).status, 200);
    const verifications = (): Promise<number> =>
      count(`SELECT count(*)::int AS n FROM host_jobs WHERE machine_id = $1 AND kind = 'verification'`, [agent.machineId]);

    // Healthy again by its own word, a heartbeat later: not checked again yet.
    world.advance(15_000);
    assert.equal((await agent.heartbeat()).status, 200);
    world.advance(15_000);
    assert.equal((await agent.heartbeat()).status, 200);
    assert.equal(await verifications(), 1);

    // Five minutes after the failure, the next heartbeat queues the check.
    world.advance(RECHECK_AFTER_FAILED_CHECK_MS);
    assert.equal((await agent.heartbeat()).status, 200);
    assert.equal(await verifications(), 2);
  });

  test('a hardware fault ends the rental and takes the GPU out of service', async () => {
    const listed = await listedMachine();
    const { jobId } = await rented(listed);
    const uuid = listed.agent.gpus[0]?.uuid ?? '';
    listed.agent.faults.set(uuid, 1);
    const reply = await beat(world, listed.agent);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal((await jobFacts(world, jobId))['end_reason'], 'gpu_fault');
    const gpu = await world.pool.one('SELECT state, unhealthy_reason FROM host_gpus WHERE machine_id = $1', [listed.machineId]);
    assert.equal(str(gpu ?? {}, 'state'), 'unhealthy');
    assert.equal(str(gpu ?? {}, 'unhealthy_reason'), 'hardware_fault');
  });
});

describe('the platform’s own probe', { skip }, () => {
  test('a rental whose port stops answering ends, and the agent saying all is well counts for nothing', async () => {
    world.advance(150_000);
    const listed = await listedMachine();
    const { instanceId, jobId } = await rented(listed);
    await beat(world, listed.agent);
    const port = int(await jobFacts(world, jobId), 'ssh_port');
    world.reachable.delete(`${listed.agent.ip}:${String(port)}`);

    let firstFailureMs: number | null = null;
    for (let i = 0; i < 8; i += 1) {
      world.advance(20_000);
      await world.app.runMarketplaceJobsOnce();
      const seen = await jobFacts(world, jobId);
      if (firstFailureMs === null && int(seen, 'probe_failures_count') > 0) firstFailureMs = world.nowMs();
      // The agent still says all is well. It is the host's word, and it does not count.
      await listed.agent.heartbeat();
      await world.app.runJobsOnce(world.nowIso());
    }
    await world.app.runMarketplaceJobsOnce();

    const job = await jobFacts(world, jobId);
    assert.ok(firstFailureMs !== null, 'the prober saw the port fail');
    assert.ok(['unconfirmed', 'probe_failed'].includes(String(job['end_reason'])), String(job['end_reason']));
    const lastGoodMs = Date.parse(String(new Date(String(job['last_good_at'])).toISOString()));
    assert.ok(lastGoodMs < firstFailureMs, 'no heartbeat after the failed probe was counted good');
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'stopped');
    const answered = Date.parse(instance.answeredAt ?? '');
    assert.equal(instance.meteredSeconds, Math.floor((lastGoodMs - answered - int(job, 'unconfirmed_ms')) / 1000));
  });

  test('a prober whose canaries fail freezes billing instead of failing hosts, and the gap is never billed', async () => {
    await world.close();
    const canaries = [
      { host: '45.200.0.1', port: 22 },
      { host: '45.200.0.2', port: 22 },
      { host: '45.200.0.3', port: 22 },
    ];
    world = await createWorld('agent_prober', { canaries });
    const listed = await listedMachine();
    const { instanceId, jobId } = await rented(listed);
    await beat(world, listed.agent);
    await world.app.runJobsOnce(world.nowIso());
    const billedBefore = (await instanceOf(world, instanceId)).meteredSeconds;

    // Two of three canaries stop answering: the fault is the prober's, whatever the hosts do.
    world.reachable.delete('45.200.0.1:22');
    world.reachable.delete('45.200.0.2:22');
    const job = await jobFacts(world, jobId);
    world.reachable.delete(`${listed.agent.ip}:${String(int(job, 'ssh_port'))}`);
    for (let i = 0; i < 4; i += 1) {
      await beat(world, listed.agent, 20_000);
      await world.app.runJobsOnce(world.nowIso());
    }
    const frozen = await jobFacts(world, jobId);
    assert.equal(frozen['ended_at'], null, 'no host is failed for the prober’s own fault');
    assert.equal(int(frozen, 'probe_failures_count'), 0);
    assert.equal((await instanceOf(world, instanceId)).meteredSeconds, billedBefore, 'nothing is billed while the prober cannot judge');

    // The prober recovers, and so does the port. The frozen stretch stays unbilled.
    world.reachable.add('45.200.0.1:22');
    world.reachable.add('45.200.0.2:22');
    world.reachable.add(`${listed.agent.ip}:${String(int(job, 'ssh_port'))}`);
    assert.equal((await beat(world, listed.agent)).status, 200);
    assert.equal((await beat(world, listed.agent)).status, 200);
    await world.app.runJobsOnce(world.nowIso());
    const resumed = await jobFacts(world, jobId);
    assert.equal(resumed['ended_at'], null, 'the recovery of our prober ends nobody’s rental');
    assert.ok(int(resumed, 'unconfirmed_ms') >= 80_000, 'the frozen stretch is recorded as unconfirmed');
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'running');
    assert.ok(instance.meteredSeconds > billedBefore);
    const answered = Date.parse(instance.answeredAt ?? '');
    const lastGoodMs = new Date(String(resumed['last_good_at'])).getTime();
    assert.equal(
      instance.meteredSeconds,
      Math.floor((lastGoodMs - answered - int(resumed, 'unconfirmed_ms')) / 1000),
      'billed only outside the frozen stretch',
    );
  });
});
