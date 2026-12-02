/**
 * The people of the story suite and what they read back, on a `deployment.ts` deployment:
 * the operator readying the market, a host joining and installing the agent, a customer
 * funding a wallet and renting, and the books checked at the end of every story.
 *
 * Every figure a story asserts is computed by the reference arithmetic of
 * `test/harness/money.ts`, which shares no code with the ledger it checks.
 */

import assert from 'node:assert/strict';

import {
  CLASS,
  GPU_MODEL,
  http,
  installAgent,
  key,
  operator,
  signIn,
  startAgent,
  until,
  walletKey,
  type Deployment,
  type Reply,
  type Wallet,
} from './deployment.ts';

import { reconcile } from '../../src/ledger/reconcile.ts';
import { int, str, strOrNull, timestampOrNull, uc } from '../../src/ledger/rows.ts';
import { topUp } from '../../src/ledger/testing.ts';
import { COMMUNITY_NOTICE_VERSION, HOST_SHARE_BPS, HOST_TERMS_VERSION } from '../../src/marketplace/constants.ts';
import { sshKeyLine } from '../../src/marketplace/testing.ts';
import { costAmount, meteredSeconds, owed } from '../../test/harness/money.ts';

/** What a customer deposits before renting: twenty dollars. */
export const DEPOSIT_UC = 20_000_000;

/* ------------------------------------------------------------------ read-backs */

export type Instance = {
  readonly id: string;
  readonly state: string;
  readonly answeredAt: string | null;
  readonly stoppedAt: string | null;
  readonly stopReason: string | null;
  readonly meteredSeconds: number;
  readonly chargedUc: number;
};

export async function instance(d: Deployment, id: string): Promise<Instance> {
  const row = await d.world.pool.one(
    'SELECT id, state, answered_at, stopped_at, stop_reason, metered_seconds, charged_uc FROM instances WHERE id = $1',
    [id],
  );
  assert.ok(row !== null, `no instance ${id}`);
  return {
    id,
    state: str(row, 'state'),
    answeredAt: timestampOrNull(row, 'answered_at'),
    stoppedAt: timestampOrNull(row, 'stopped_at'),
    stopReason: strOrNull(row, 'stop_reason'),
    meteredSeconds: int(row, 'metered_seconds'),
    chargedUc: uc(row, 'charged_uc'),
  };
}

export type Job = {
  readonly id: string;
  readonly state: string;
  readonly desiredState: string;
  readonly endReason: string | null;
  readonly sshPort: number;
  readonly containerId: string | null;
  readonly probeOkAt: string | null;
  readonly lastGoodAt: string | null;
  readonly unconfirmedMs: number;
  readonly removedAt: string | null;
};

export async function jobOf(d: Deployment, instanceId: string): Promise<Job> {
  const row = await d.world.pool.one(
    `SELECT id, state, desired_state, end_reason, ssh_port, container_id, probe_ok_at, last_good_at,
            unconfirmed_ms, removed_at
       FROM host_jobs WHERE instance_id = $1`,
    [instanceId],
  );
  assert.ok(row !== null, `no rental job for ${instanceId}`);
  return {
    id: str(row, 'id'),
    state: str(row, 'state'),
    desiredState: str(row, 'desired_state'),
    endReason: strOrNull(row, 'end_reason'),
    sshPort: int(row, 'ssh_port'),
    containerId: strOrNull(row, 'container_id'),
    probeOkAt: timestampOrNull(row, 'probe_ok_at'),
    lastGoodAt: timestampOrNull(row, 'last_good_at'),
    unconfirmedMs: int(row, 'unconfirmed_ms'),
    removedAt: timestampOrNull(row, 'removed_at'),
  };
}

/** The seconds the platform confirmed: answered to the last good heartbeat, less any gap (§11.1). */
export function confirmed(answeredAt: string, job: Job): number {
  if (job.lastGoodAt === null) return 0;
  return meteredSeconds(Date.parse(answeredAt) + job.unconfirmedMs, Date.parse(job.lastGoodAt));
}

/** The host's share of a charge (§11.2): ⌈75%⌉, a provider cost rounded up. */
export function shareOf(chargedUc: number): number {
  return costAmount(chargedUc * HOST_SHARE_BPS, 10_000);
}

/** What the ledger accrued to a host on one rental: its payee's provider cost against the instance. */
export async function hostShareOn(d: Deployment, instanceId: string): Promise<number> {
  const row = await d.world.pool.one(
    `SELECT COALESCE(SUM(pce.cost_uc), 0)::bigint AS total
       FROM provider_cost_entries pce JOIN hosts h ON h.payee_provider_id = pce.provider_id
      WHERE pce.ref_type = 'instance' AND pce.ref_id = $1`,
    [instanceId],
  );
  return row === null ? 0 : uc(row, 'total');
}

/** Ledger entries of a kind against an instance: a drop must never need a refund. */
export async function entriesOf(d: Deployment, instanceId: string, kind: string): Promise<number> {
  const row = await d.world.pool.one(
    `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1 AND kind = $2`,
    [instanceId, kind],
  );
  return row === null ? 0 : int(row, 'n');
}

/** The rental container of a job on the fake engine, if there still is one. */
export function containerOf(d: Deployment, jobId: string): { readonly status: string; readonly id: string } | undefined {
  return d.fakes.read().containers.find((container) => container.labels['watt.job'] === jobId);
}

/** Every `docker run` that started a job's own container (not a check), as argument arrays. */
export function runsOf(d: Deployment, jobId: string): string[][] {
  return d.fakes
    .docker('run')
    .filter((call) => call.args.includes('--detach') && call.args.includes(`watt-${jobId}`))
    .map((call) => [...call.args]);
}

/** Every engine call of `sub` naming the container `containerId`. */
export function callsOn(d: Deployment, sub: string, containerId: string): number {
  return d.fakes.docker(sub).filter((call) => call.args.includes(containerId)).length;
}

/* ------------------------------------------------------------------- the books */

/**
 * The books, checked: reconciliation clean (every invariant of `spec/ledger.md`, the
 * marketplace's I15 to I18 among them), every posting balanced by another, and each
 * rental's money where the arithmetic puts it — charged `owed(rate, seconds)`, the host's
 * share exactly `⌈75%⌉` of that, nothing refunded, the customer's balance the deposit less
 * what they were charged. And nothing the agent sent was refused for its shape.
 */
export async function assertBooksBalance(
  d: Deployment,
  rentals: readonly { readonly instanceId: string; readonly customer: Wallet }[],
): Promise<void> {
  const report = await reconcile(d.world.pool, { nowIso: d.world.nowIso() });
  assert.deepEqual(report.divergences, [], 'reconciliation is clean');
  const postings = await d.world.pool.one('SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total FROM ledger_postings');
  assert.equal(postings === null ? -1 : uc(postings, 'total'), 0, 'every posting is balanced by another');

  for (const rental of rentals) {
    const facts = await instance(d, rental.instanceId);
    const ticks = await d.world.pool.one(
      'SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total FROM metering_ticks WHERE instance_id = $1',
      [rental.instanceId],
    );
    assert.ok(ticks !== null);
    assert.equal(facts.chargedUc, owed(CLASS.rate_uc_per_hour, facts.meteredSeconds), 'charged = owed(rate, seconds): I12');
    assert.equal(uc(ticks, 'total'), facts.chargedUc, 'the ticks add up to the charge');
    assert.equal(await hostShareOn(d, rental.instanceId), shareOf(facts.chargedUc), 'the host earns ⌈75%⌉ of the charge: I16');
    assert.equal(await entriesOf(d, rental.instanceId, 'refund'), 0, 'nothing was refunded: nothing unconfirmed was billed');

    const balance = await http(d, 'GET', '/v1/balance', { token: rental.customer.session });
    assert.equal(balance.status, 200, JSON.stringify(balance.body));
    const spent = await d.world.pool.one(
      `SELECT COALESCE(SUM(charged_uc), 0)::bigint AS total FROM instances WHERE wallet_id = $1`,
      [rental.customer.walletId],
    );
    assert.equal(
      (balance.body as { balance_uc: number }).balance_uc,
      DEPOSIT_UC - (spent === null ? 0 : uc(spent, 'total')),
      'the customer’s balance is the deposit less what they were charged',
    );
  }

  const refused = d.sent.filter((request) => request.status === 400 || request.status === 422);
  assert.deepEqual(refused, [], 'nothing the agent sent was refused for its shape');
}

/* ---------------------------------------------------------------------- the cast */

export type Host = Wallet & { readonly tokenId: string; readonly token: string };

/** The operator maps the card to its class; the host signs in, is invited, joins, takes a token and installs the agent. */
export async function hostJoins(d: Deployment, seed: number): Promise<Host> {
  await operator(d, 'gpu-model', GPU_MODEL, CLASS.slug, '24000000000', '60000');
  const wallet = await signIn(d, walletKey(seed));
  await operator(d, 'invite', 'host', wallet.address, '--operator', 'ops');
  const became = await http(d, 'POST', '/v1/host', { token: wallet.session, key: key('host'), body: { terms_version: HOST_TERMS_VERSION } });
  assert.equal(became.status, 201, JSON.stringify(became.body));
  const created = await http(d, 'POST', '/v1/host/tokens', { token: wallet.session, key: key('token'), body: { label: 'garage rig' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const body = created.body as { token: { id: string }; secret: string };
  installAgent(d, body.secret);
  return { ...wallet, tokenId: body.token.id, token: body.secret };
}

/** The agent's first start, until its GPU has passed verification and its container is gone. */
export async function agentComesOnline(d: Deployment): Promise<void> {
  const registered = await startAgent(d);
  assert.equal(registered.kind, 'registered', JSON.stringify(registered));
  await until(d, 'the GPU passes its verification', async () => {
    const gpu = await d.world.pool.one(`SELECT state FROM host_gpus LIMIT 1`);
    return gpu !== null && str(gpu, 'state') === 'ready';
  });
  await until(d, 'the verification container is gone', async () => {
    const open = await d.world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE removed_at IS NULL`);
    return open !== null && int(open, 'n') === 0;
  });
}

export async function catalogEntry(d: Deployment): Promise<Record<string, unknown>> {
  const reply = await http(d, 'GET', `/v1/machines/${CLASS.slug}`);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body as Record<string, unknown>;
}

export async function offeredByCommunity(d: Deployment): Promise<boolean> {
  return (await catalogEntry(d))['community_available'] === true;
}

export type Customer = Wallet & { readonly sshKeyId: string };

/** A customer who signs in, is invited, deposits twenty dollars and adds an SSH key. */
export async function customerArrives(d: Deployment, seed: number): Promise<Customer> {
  const wallet = await signIn(d, walletKey(seed));
  await operator(d, 'invite', 'customer', wallet.address, '--operator', 'ops');
  await topUp(d.world.pool, { walletId: wallet.walletId, amountUc: DEPOSIT_UC, occurredAt: d.world.nowIso() });
  const added = await http(d, 'POST', '/v1/ssh-keys', {
    token: wallet.session,
    key: key('ssh'),
    body: { label: 'laptop', public_key: sshKeyLine(seed) },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return { ...wallet, sshKeyId: str(added.body as Record<string, unknown>, 'id') };
}

/** `POST /v1/instances` for the class, community hosted, the notice acknowledged. */
export function rent(d: Deployment, customer: Customer): Promise<Reply> {
  return http(d, 'POST', '/v1/instances', {
    token: customer.session,
    key: key('rent'),
    body: {
      machine_class: CLASS.slug,
      ssh_key_ids: [customer.sshKeyId],
      hosting: 'community',
      community_notice_version: COMMUNITY_NOTICE_VERSION,
    },
  });
}

/** Everything up to a customer's rental answering, on a fresh deployment. */
export async function rentalUnderway(d: Deployment): Promise<{ readonly host: Host; readonly customer: Customer; readonly instanceId: string }> {
  const host = await hostJoins(d, 11);
  await agentComesOnline(d);
  await operator(d, 'market', 'on');
  await until(d, 'the offer appears', () => offeredByCommunity(d));
  const customer = await customerArrives(d, 12);
  const rented = await rent(d, customer);
  assert.equal(rented.status, 201, JSON.stringify(rented.body));
  const instanceId = str(rented.body as Record<string, unknown>, 'id');
  await until(d, 'the instance answers', async () => (await instance(d, instanceId)).state === 'running');
  return { host, customer, instanceId };
}

export function stop(d: Deployment, customer: Customer, instanceId: string): Promise<Reply> {
  return http(d, 'POST', `/v1/instances/${instanceId}/stop`, { token: customer.session, key: key('stop') });
}

/** The machine's reliability record, as its host reads it on the dashboard. */
export async function record(d: Deployment, host: Host): Promise<Record<string, number>> {
  const machines = await http(d, 'GET', '/v1/host/machines', { token: host.session });
  assert.equal(machines.status, 200, JSON.stringify(machines.body));
  const [machine] = (machines.body as { data: { reliability: Record<string, number> }[] }).data;
  assert.ok(machine !== undefined, 'the host has its machine');
  return machine.reliability;
}

export async function machineState(d: Deployment): Promise<string> {
  const machine = await d.world.pool.one('SELECT state FROM host_machines');
  return machine === null ? '' : str(machine, 'state');
}
