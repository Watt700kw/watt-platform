/**
 * The whole story, end to end, on one deployment (`deployment.ts`): the API on a database
 * of its own, the real host agent on a fake machine, every request over HTTP.
 *
 * A host signs in with their wallet, is admitted, becomes a host and creates a token. The
 * agent registers with it, puts its isolation rules in place and passes its verification.
 * The operator opens the market and an offer appears in the catalog. A customer with a
 * balance rents that class; the agent starts the container with the customer's key and
 * only that key, and reports it started; the platform's own probe reaches it, the instance
 * answers and the meter runs, across an hour; the host earns 75% of every charge; the
 * customer stops; the container is removed and the GPU offered again; the ledger balances.
 *
 * The three ends of a rental nobody chose are `story-silent.test.ts`,
 * `story-restart.test.ts` and `story-revoked.test.ts`.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITIES } from '../src/engine.ts';
import { imageRef } from '../src/image.ts';
import { flagValues } from './harness.ts';
import {
  CLASS,
  deploy,
  elapse,
  GPU_MODEL,
  http,
  IMAGE,
  installAgent,
  key,
  operator,
  signIn,
  startAgent,
  throughNextHeartbeat,
  until,
  walletKey,
  type Deployment,
} from './deployment.ts';
import {
  assertBooksBalance,
  catalogEntry,
  confirmed,
  containerOf,
  customerArrives,
  instance,
  jobOf,
  offeredByCommunity,
  record,
  rent,
  runsOf,
  shareOf,
  stop,
  type Customer,
  type Host,
} from './story.ts';

import { int, str } from '../../src/ledger/rows.ts';
import { skipReason } from '../../src/ledger/testing.ts';
import { HOST_SHARE_BPS, HOST_TERMS_VERSION } from '../../src/marketplace/constants.ts';
import { sshKeyLine } from '../../src/marketplace/testing.ts';
import { owed } from '../../test/harness/money.ts';

const skip = skipReason();

describe('the whole story: a host’s GPU, rented, metered, paid for and handed back', { skip }, () => {
  let d: Deployment;
  let host: Host;
  let customer: Customer;
  let instanceId = '';
  let jobId = '';

  before(async () => {
    if (skip) return;
    // A few minutes before the hour, so the rental is metered across it.
    d = await deploy('story', { startAt: '2026-12-01T10:56:00.000Z' });
  });

  after(async () => {
    if (skip) return;
    await d.close();
  });

  test('a host signs in with their wallet, is admitted, becomes a host and creates a token shown once', async () => {
    await operator(d, 'gpu-model', GPU_MODEL, CLASS.slug, '24000000000', '60000');
    const wallet = await signIn(d, walletKey(1));
    assert.equal((await http(d, 'GET', '/v1/host', { token: wallet.session })).status, 404, 'not a host yet');

    const terms = { terms_version: HOST_TERMS_VERSION };
    const uninvited = await http(d, 'POST', '/v1/host', { token: wallet.session, key: key('host'), body: terms });
    assert.equal(uninvited.status, 403, 'hosting is invite-only (D-20)');
    await operator(d, 'invite', 'host', wallet.address, '--operator', 'ops');
    const became = await http(d, 'POST', '/v1/host', { token: wallet.session, key: key('host'), body: terms });
    assert.equal(became.status, 201, JSON.stringify(became.body));
    assert.equal((became.body as { share_bps: number }).share_bps, HOST_SHARE_BPS);
    const paidTo = await d.world.pool.one('SELECT w.address FROM hosts h JOIN wallets w ON w.id = h.wallet_id');
    assert.equal(paidTo === null ? '' : str(paidTo, 'address'), wallet.address.toLowerCase(), 'paid to the wallet that signed in (D-1)');

    const created = await http(d, 'POST', '/v1/host/tokens', { token: wallet.session, key: key('token'), body: { label: 'garage rig' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const body = created.body as { token: { id: string; machine_id: string | null }; secret: string };
    assert.match(body.secret, /^wh_[0-9A-HJKMNP-TV-Z]{32}$/);
    assert.equal(body.token.machine_id, null, 'bound only by its first registration');
    const listed = await http(d, 'GET', '/v1/host/tokens', { token: wallet.session });
    assert.ok(!JSON.stringify(listed.body).includes(body.secret.slice(3)), 'the secret is shown once and never again');

    installAgent(d, body.secret);
    host = { ...wallet, tokenId: body.token.id, token: body.secret };
  });

  test('the agent registers with that token, puts its isolation in place and passes its verification', async () => {
    const registered = await startAgent(d);
    assert.equal(registered.kind, 'registered', JSON.stringify(registered));
    if (registered.kind !== 'registered') return;
    assert.equal(registered.created, true);
    assert.deepEqual(registered.registered.accepted.map((gpu) => gpu.machineClass), [CLASS.slug]);
    assert.equal(registered.registered.state, 'verifying');
    assert.equal(registered.registered.imageRef, imageRef(IMAGE), 'the deployment names this release’s own image');

    const rules = d.fakes.read();
    assert.ok(rules.iptables['WATT-ISOLATION'] !== undefined && rules.iptables['WATT-INPUT'] !== undefined, 'the agent installed its rules itself');
    assert.ok((rules.ip6tables['FORWARD'] ?? []).some((rule) => rule.includes('br-watt')), 'and dropped IPv6 from the bridge');

    await until(d, 'the GPU passes its verification', async () => {
      const gpu = await d.world.pool.one(`SELECT state FROM host_gpus LIMIT 1`);
      return gpu !== null && str(gpu, 'state') === 'ready';
    });
    await until(d, 'the verification container is gone', async () => {
      const open = await d.world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE removed_at IS NULL`);
      return open !== null && int(open, 'n') === 0;
    });
    assert.deepEqual(d.fakes.read().containers, [], 'nothing left running on the machine');

    const machines = await http(d, 'GET', '/v1/host/machines', { token: host.session });
    const [machine] = (machines.body as { data: { id: string; state: string; gpus: { state: string; rented: boolean }[] }[] }).data;
    assert.equal(machine?.state, 'online');
    assert.deepEqual(machine?.gpus.map((gpu) => [gpu.state, gpu.rented]), [['ready', false]]);
    const tokens = await http(d, 'GET', '/v1/host/tokens', { token: host.session });
    assert.equal((tokens.body as { data: { machine_id: string | null }[] }).data[0]?.machine_id, machine?.id, 'the token is bound to that machine');
  });

  test('an offer appears in the catalog once the operator opens the market, and not before', async () => {
    await elapse(d, 30_000);
    assert.equal(await offeredByCommunity(d), false, 'the market is closed on a fresh deployment (D-21)');
    await operator(d, 'market', 'on');
    await until(d, 'the offer appears', () => offeredByCommunity(d), 60_000);
    const entry = await catalogEntry(d);
    assert.equal(entry['community_available_count'], 1);
    assert.equal(entry['available'], false, 'and a request without hosting still cannot land on it (§10.4)');
  });

  test('a customer with a balance rents that class, and the agent starts it with their key and only their key', async () => {
    customer = await customerArrives(d, 2);
    const supplied = await http(d, 'POST', '/v1/instances', {
      token: customer.session,
      key: key('rent'),
      body: { machine_class: CLASS.slug, ssh_key_ids: [customer.sshKeyId] },
    });
    // This deployment has no machine supplier, so a request that does not ask for community
    // hosting has nowhere to go — and above all not to the host's free GPU (§10.4).
    assert.equal(supplied.status, 503, JSON.stringify(supplied.body));
    assert.equal((supplied.body as { error: { code: string } }).error.code, 'provider_unavailable');
    const rentals = await d.world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE kind = 'rental'`);
    assert.equal(rentals === null ? -1 : int(rentals, 'n'), 0, 'no job was given to the host');

    const rented = await rent(d, customer);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const view = rented.body as { id: string; hosting: string; rate_uc_per_hour: number };
    assert.equal(view.hosting, 'community', 'the customer can see it is community hosted');
    assert.equal(view.rate_uc_per_hour, CLASS.rate_uc_per_hour, 'at the class’s catalog rate (D-3)');
    instanceId = view.id;

    await until(d, 'the instance answers', async () => (await instance(d, instanceId)).state === 'running', 60_000);
    const job = await jobOf(d, instanceId);
    jobId = job.id;
    const [run, ...again] = runsOf(d, jobId);
    assert.ok(run !== undefined && again.length === 0, 'one container for the rental');
    const bare = sshKeyLine(2).split(' ').slice(0, 2).join(' ');
    assert.deepEqual(flagValues(run, '--env'), [`PUBLIC_KEY=${bare}`], 'the customer’s key, without the comment that names them');
    assert.deepEqual(flagValues(run, '--publish'), [`0.0.0.0:${String(job.sshPort)}:22/tcp`], 'one port, the platform’s');
    assert.ok(run.includes(imageRef(IMAGE)), 'the release’s image, by digest');
    assert.deepEqual(flagValues(run, '--cap-drop'), ['ALL']);
    assert.deepEqual(flagValues(run, '--cap-add'), [...CAPABILITIES], 'only what sshd needs back');
    for (const flag of ['--privileged', '--volume', '--mount', '--device', '--pid', '--ipc', '--userns']) {
      assert.ok(!run.includes(flag), `no ${flag}`);
    }
    const reported = d.sent.filter((request) => request.path === `/v1/host/agent/jobs/${jobId}/events`);
    assert.deepEqual(reported.map((request) => request.status), [200, 200, 200], 'accepted, check passed, started');
    assert.ok(d.journal.some((line) => line.includes('container started') && line.includes(`access=${d.ip}:${String(job.sshPort)}`)));
  });

  test('the instance answers on the platform’s own probe, and the customer is given that address', async () => {
    const facts = await instance(d, instanceId);
    const job = await jobOf(d, instanceId);
    assert.equal(facts.answeredAt, job.probeOkAt, 'the meter’s zero is the platform’s first look at the port');
    const access = await http(d, 'GET', `/v1/instances/${instanceId}/access`, { token: customer.session });
    assert.equal(access.status, 200, JSON.stringify(access.body));
    assert.deepEqual((access.body as { ssh: unknown }).ssh, {
      host: d.ip,
      port: job.sshPort,
      user: 'root',
      command: `ssh -p ${String(job.sshPort)} root@${d.ip}`,
    });
  });

  test('the meter runs to the last good heartbeat and never past it, across the hour', async () => {
    for (let minute = 0; minute < 5; minute += 1) {
      await elapse(d, 60_000);
      const facts = await instance(d, instanceId);
      const job = await jobOf(d, instanceId);
      assert.ok(facts.answeredAt !== null);
      assert.ok(facts.meteredSeconds <= confirmed(facts.answeredAt, job), 'never a second the platform did not confirm');
      assert.ok(facts.meteredSeconds >= confirmed(facts.answeredAt, job) - 15, 'and never more than a heartbeat behind it');
    }
    const facts = await instance(d, instanceId);
    assert.ok(facts.meteredSeconds > 280, `five minutes of service is billed: ${String(facts.meteredSeconds)} s`);
    const hours = await d.world.pool.query(
      `SELECT DISTINCT hour FROM receipts WHERE ref_type = 'instance' AND ref_id = $1 ORDER BY hour`,
      [instanceId],
    );
    assert.deepEqual(hours.rows.map((row) => str(row, 'hour')), ['2026-12-01T10', '2026-12-01T11'], 'one receipt for each hour it ran in');
  });

  test('the host earns 75% of what the customer is charged, and none of it is payable yet', async () => {
    const facts = await instance(d, instanceId);
    const earnings = await http(d, 'GET', '/v1/host/earnings', { token: host.session });
    assert.equal(earnings.status, 200, JSON.stringify(earnings.body));
    const body = earnings.body as {
      owed_uc: number;
      payable_uc: number;
      maturing_uc: number;
      rentals: { billed_seconds: number; charged_uc: number; host_share_uc: number; share_bps: number; matured: boolean }[];
    };
    assert.equal(body.owed_uc, shareOf(facts.chargedUc));
    assert.equal(body.maturing_uc, body.owed_uc, 'earnings on a running rental are maturing (D-6)');
    assert.equal(body.payable_uc, 0);
    assert.deepEqual(
      body.rentals.map((line) => [line.billed_seconds, line.charged_uc, line.host_share_uc, line.share_bps, line.matured]),
      [[facts.meteredSeconds, facts.chargedUc, shareOf(facts.chargedUc), HOST_SHARE_BPS, false]],
    );
    const text = JSON.stringify(body);
    assert.ok(!text.includes(customer.walletId) && !text.includes(instanceId), 'never the customer’s identity');
  });

  test('the customer stops: billed to the last good heartbeat, the container removed and the GPU free again', async () => {
    await throughNextHeartbeat(d);
    await elapse(d, 5_000);
    const stopped = await stop(d, customer, instanceId);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal((stopped.body as { state: string }).state, 'stopped');

    const facts = await instance(d, instanceId);
    const job = await jobOf(d, instanceId);
    assert.ok(facts.answeredAt !== null && job.lastGoodAt !== null);
    assert.equal(facts.meteredSeconds, confirmed(facts.answeredAt, job), 'every confirmed second and no other');
    assert.equal(facts.chargedUc, owed(CLASS.rate_uc_per_hour, facts.meteredSeconds));
    assert.equal(facts.stopReason, 'user');
    assert.equal(job.endReason, 'instance_stopped');

    await until(d, 'the container is removed', async () => (await jobOf(d, instanceId)).removedAt !== null, 60_000);
    assert.equal(containerOf(d, jobId), undefined, 'the rental container is gone');
    const checks = d.fakes.docker('run').filter((call) => call.args.includes('--rm'));
    assert.equal(checks.length, 4, 'the GPU was checked before each job, the verification and the rental, and scrubbed after each');
    await until(d, 'the GPU is offered again', () => offeredByCommunity(d), 60_000);
    assert.deepEqual(await record(d, host), {
      rentals_started_count: 1,
      rentals_completed_count: 1,
      rentals_dropped_count: 0,
      dropped_wallets_count: 0,
    });
  });

  test('the totals in the ledger balance', async () => {
    await assertBooksBalance(d, [{ instanceId, customer }]);
  });
});
