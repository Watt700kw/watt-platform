/**
 * A host's payout, from what is owed to what the chain shows (`docs/marketplace.md` §12).
 *
 * The earnings here are real: a rental on the host's GPU, metered and charged, the host's
 * share accrued inside the customer's charge. Then the rules a payout is held to:
 *
 *   - nothing is payable before it matures, and a request is at least the minimum, at
 *     most what is payable, and one at a time;
 *   - an approval releases what is owed and pays it out in one transaction, to the
 *     host wallet's own address, screened live;
 *   - nothing is recorded as paid that the chain does not show: from the treasury, to
 *     the host, of exactly the amount, at depth, after the approval;
 *   - a hand-sent payout is never paid twice: a withdrawal is refused while a matching
 *     transfer is on chain, and a transfer that appears after one is re-posted, loudly.
 *
 * And under all of it, the ledger stays balanced: `reconcile` finds nothing.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import type { TransferLog, TransferLogReader } from '../chain/rpc.ts';
import { WattError } from '../api/errors.ts';
import { reconcile } from '../ledger/reconcile.ts';
import { str, uc } from '../ledger/rows.ts';
import { skipReason, topUp } from '../ledger/testing.ts';
import { HOST_SHARE_BPS, PAYOUT_MINIMUM_UC } from './constants.ts';
import { hostShareUc } from '../ledger/money.ts';
import { approveHostPayout, recordHostPayoutTransfer, rejectHostPayout, withdrawHostPayout } from './payouts.ts';
import { hostOps } from '../../scripts/host-ops.ts';
import { runProberPass } from './prober.ts';
import {
  Agent,
  bringOnline,
  call,
  codeOf,
  createWorld,
  freshKey,
  gpuOf,
  makeCustomer,
  makeHost,
  owedTo,
  rentCommunity,
  seedGpuClass,
  startRental,
  syncOffers,
  type HostHandle,
  type World,
} from './testing.ts';

const skip = skipReason();

const TREASURY = `0x${'ee'.repeat(20)}`;
const RATE = 40_000_000;
/** One confirmed hour at $40, of which the host's share is $30. */
const SHARE = hostShareUc(RATE, HOST_SHARE_BPS);
const WEEK_MS = 7 * 86_400_000;

let world: World;

beforeEach(async () => {
  if (skip) return;
  world = await createWorld('payouts');
});

afterEach(async () => {
  if (skip) return;
  await world.close();
});

/** A chain the test writes: its head, its transfers and their blocks' timestamps. */
class FakeChain implements TransferLogReader {
  headBlock = 1_000;
  readonly logs: TransferLog[] = [];
  readonly timestamps = new Map<number, number>();

  head(): number {
    return this.headBlock;
  }

  transfersTo(args: { readonly from: string; readonly to: string; readonly fromBlock: number }): Promise<readonly TransferLog[]> {
    return Promise.resolve(
      this.logs.filter(
        (log) => log.from === args.from.toLowerCase() && log.to === args.to.toLowerCase() && log.blockNumber >= args.fromBlock,
      ),
    );
  }

  blockTimestamp(blockNumber: number): Promise<number> {
    return Promise.resolve(this.timestamps.get(blockNumber) ?? 0);
  }

  /** A transfer from the treasury, in a block minted at `atMs`. */
  send(to: string, value: number, block: number, atMs: number): string {
    const hash = `0x${block.toString(16).padStart(64, 'a')}`;
    this.logs.push({ hash, logIndex: 0, blockNumber: block, from: TREASURY, to: to.toLowerCase(), value: String(value) });
    this.timestamps.set(block, Math.floor(atMs / 1000));
    return hash;
  }
}

/**
 * A host that earned `SHARE` on a real rental: an hour of service the platform
 * confirmed, metered, charged and stopped.
 */
async function earningHost(): Promise<HostHandle> {
  const cls = await seedGpuClass(world, { rateUcPerHour: RATE });
  const host = await makeHost(world);
  const agent = new Agent(world, host.token, [gpuOf(cls)]);
  await bringOnline(world, agent);
  await syncOffers(world);
  const customer = await makeCustomer(world, { depositUc: 100_000_000 });
  const rented = await rentCommunity(world, customer, cls);
  assert.equal(rented.status, 201, JSON.stringify(rented.body));
  const instanceId = str(rented.body as Record<string, unknown>, 'id');
  await startRental(world, agent, instanceId);

  /* An hour of it, the platform's probe reaching the port and a good heartbeat confirming
   * it every fifty seconds: a heartbeat after a minute's silence confirms nothing. */
  for (let i = 0; i < 72; i += 1) {
    world.advance(50_000);
    await runProberPass(world.app.marketplace);
    assert.equal((await agent.heartbeat()).status, 200);
  }
  await world.app.runJobsOnce(world.nowIso());
  const stop = await call(world, 'POST', `/v1/instances/${instanceId}/stop`, { token: customer.session, key: freshKey('stop') });
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  assert.equal(await owedTo(world, host), SHARE);
  return host;
}

function request(host: HostHandle, amountUc: number) {
  return call(world, 'POST', '/v1/host/payout-requests', { token: host.session, key: freshKey('payout'), body: { amount_uc: amountUc } });
}

async function earnings(host: HostHandle): Promise<Record<string, number>> {
  const reply = await call(world, 'GET', '/v1/host/earnings', { token: host.session });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body as Record<string, number>;
}

async function balanceOf(walletId: string): Promise<{ balance: number; refundable: number }> {
  const row = await world.pool.one('SELECT balance_uc, refundable_uc FROM balances WHERE wallet_id = $1', [walletId]);
  return row === null ? { balance: 0, refundable: 0 } : { balance: uc(row, 'balance_uc'), refundable: uc(row, 'refundable_uc') };
}

async function assertBalanced(): Promise<void> {
  const report = await reconcile(world.pool, { nowIso: world.nowIso() });
  assert.deepEqual(report.divergences, [], JSON.stringify(report.divergences));
}

/** The code a refusal carries: the API's own, or the settlement layer's sanctions refusal. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error: unknown) {
    if (error instanceof WattError) return error.code;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    throw error;
  }
  assert.fail('expected a refusal');
}

describe('asking to be paid', { skip }, () => {
  test('nothing is payable before it matures; then a request is at least the minimum, at most the payable, one at a time', async () => {
    const host = await earningHost();
    const young = await request(host, PAYOUT_MINIMUM_UC);
    assert.equal(young.status, 422, JSON.stringify(young.body));
    assert.equal(codeOf(young), 'host_payout_exceeds_payable');
    assert.equal((await earnings(host))['maturing_uc'], SHARE);

    world.advance(WEEK_MS + 60_000);
    assert.equal((await earnings(host))['payable_uc'], SHARE);
    const small = await request(host, PAYOUT_MINIMUM_UC - 1);
    assert.equal(codeOf(small), 'host_payout_below_minimum');
    const large = await request(host, SHARE + 1);
    assert.equal(codeOf(large), 'host_payout_exceeds_payable');
    const ok = await request(host, 25_000_000);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const second = await request(host, PAYOUT_MINIMUM_UC);
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(codeOf(second), 'host_payout_in_flight');
    assert.equal((await earnings(host))['requested_uc'], 25_000_000);
    assert.equal((await earnings(host))['payable_uc'], SHARE - 25_000_000);
  });

  test('a rejected request moves nothing and frees the host to ask again', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const asked = await request(host, 25_000_000);
    const id = str(asked.body as Record<string, unknown>, 'id');
    await rejectHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', note: 'not yet', nowIso: world.nowIso() });
    assert.equal(await owedTo(world, host), SHARE);
    assert.equal((await request(host, 25_000_000)).status, 201);
  });
});

describe('the operator’s approval', { skip }, () => {
  test('releases what is owed and pays it out in one step, leaving the host’s own deposits refundable', async () => {
    const host = await earningHost();
    // The host is a customer too, with money of its own on deposit.
    await topUp(world.pool, { walletId: host.walletId, amountUc: 10_000_000, occurredAt: world.nowIso() });
    world.advance(WEEK_MS + 60_000);
    const asked = await request(host, 25_000_000);
    const id = str(asked.body as Record<string, unknown>, 'id');

    // The request being decided is not counted against itself: payable is 30, requested 25.
    const approval = await approveHostPayout(world.app.marketplace, {
      requestId: id,
      operator: 'operator',
      chainHead: 1_000,
      nowIso: world.nowIso(),
    });
    assert.equal(approval.request.state, 'approved');
    assert.equal(await owedTo(world, host), SHARE - 25_000_000);
    const after = await earnings(host);
    assert.equal(after['in_flight_uc'], 25_000_000);
    assert.equal(after['requested_uc'], 0);
    assert.equal(after['payable_uc'], SHARE - 25_000_000);
    // Released onto the balance and paid straight out of it: the deposit is untouched and still refundable.
    assert.deepEqual(await balanceOf(host.walletId), { balance: 10_000_000, refundable: 10_000_000 });
    const payout = await world.pool.one('SELECT destination_address, state, method FROM payouts WHERE id = $1', [approval.payoutId]);
    assert.equal(str(payout ?? {}, 'destination_address'), host.address, 'paid to the host wallet’s own address');
    assert.equal(str(payout ?? {}, 'method'), 'operator');

    const replay = await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: 1_000, nowIso: world.nowIso() });
    assert.equal(replay.replay, true);
    assert.equal(await owedTo(world, host), SHARE - 25_000_000, 'a second approval released nothing more');
    await assertBalanced();
  });

  test('screens the host wallet live, and a flagged one is not paid', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const asked = await request(host, 25_000_000);
    world.sanctions.set(host.address, 'flagged');
    const code = await refusal(() =>
      approveHostPayout(world.app.marketplace, {
        requestId: str(asked.body as Record<string, unknown>, 'id'),
        operator: 'operator',
        chainHead: 1_000,
        nowIso: world.nowIso(),
      }),
    );
    assert.equal(code, 'wallet_sanctioned');
    assert.equal(await owedTo(world, host), SHARE);
    const payouts = await world.pool.one('SELECT count(*)::int AS n FROM payouts WHERE wallet_id = $1', [host.walletId]);
    assert.equal(payouts?.['n'], 0);
  });
});

describe('recording the transfer', { skip }, () => {
  test('only once the chain shows it: from the treasury, of the amount, after the approval, at depth', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    const chain = new FakeChain();
    const early = chain.send(host.address, 25_000_000, 999, world.nowMs() - 60_000);
    const approval = await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: 1_000, nowIso: world.nowIso() });
    const record = (txHash: string) =>
      refusal(() =>
        recordHostPayoutTransfer(world.app.marketplace, {
          requestId: id,
          txHash,
          operator: 'operator',
          chain,
          treasuryAddress: TREASURY,
          nowIso: world.nowIso(),
        }),
      );

    assert.equal(await record(`0x${'0'.repeat(64)}`), 'conflict', 'a transfer the chain does not show');
    assert.equal(await record(early), 'conflict', 'a transfer sent before the approval is not this payout');
    const wrongAmount = chain.send(host.address, 24_000_000, 1_001, world.nowMs() + 1_000);
    assert.equal(await record(wrongAmount), 'conflict', 'not exactly the amount');
    world.advance(30_000);
    const sent = chain.send(host.address, 25_000_000, 1_002, world.nowMs());
    chain.headBlock = 1_005;
    assert.equal(await record(sent), 'conflict', 'not deep enough yet');
    chain.headBlock = 1_020;

    const recorded = await recordHostPayoutTransfer(world.app.marketplace, {
      requestId: id,
      txHash: sent,
      operator: 'operator',
      chain,
      treasuryAddress: TREASURY,
      nowIso: world.nowIso(),
    });
    assert.equal(recorded.request.state, 'paid');
    assert.equal(recorded.payoutId, approval.payoutId);
    const statement = await earnings(host);
    assert.equal(statement['paid_uc'], 25_000_000);
    assert.equal(statement['in_flight_uc'], 0);
    await assertBalanced();
  });
});

describe('withdrawing an approval', { skip }, () => {
  test('is refused while a matching transfer is on chain, and restores the payable when none is', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: 1_000, nowIso: world.nowIso() });

    const sentChain = new FakeChain();
    world.advance(30_000);
    sentChain.send(host.address, 25_000_000, 1_001, world.nowMs());
    const code = await refusal(() =>
      withdrawHostPayout(world.app.marketplace, {
        requestId: id,
        operator: 'operator',
        reason: 'the send failed',
        chain: sentChain,
        treasuryAddress: TREASURY,
        nowIso: world.nowIso(),
      }),
    );
    assert.equal(code, 'conflict', 'that payout happened, so it is recorded rather than withdrawn');

    const withdrawn = await withdrawHostPayout(world.app.marketplace, {
      requestId: id,
      operator: 'operator',
      reason: 'the send failed',
      chain: new FakeChain(),
      treasuryAddress: TREASURY,
      nowIso: world.nowIso(),
    });
    assert.equal(withdrawn.state, 'withdrawn');
    assert.equal(await owedTo(world, host), SHARE, 'what was released is owed again');
    assert.equal((await earnings(host))['payable_uc'], SHARE);
    assert.deepEqual(await balanceOf(host.walletId), { balance: 0, refundable: 0 });
    await assertBalanced();
  });

  test('a transfer that appears after a withdrawal is re-posted, loudly, so the books show the money that left', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: 1_000, nowIso: world.nowIso() });
    const chain = new FakeChain();
    await withdrawHostPayout(world.app.marketplace, {
      requestId: id,
      operator: 'operator',
      reason: 'the send seemed to fail',
      chain,
      treasuryAddress: TREASURY,
      nowIso: world.nowIso(),
    });

    // It had not failed after all.
    world.advance(60_000);
    const sent = chain.send(host.address, 25_000_000, 1_003, world.nowMs());
    chain.headBlock = 1_030;
    const recorded = await recordHostPayoutTransfer(world.app.marketplace, {
      requestId: id,
      txHash: sent,
      operator: 'operator',
      chain,
      treasuryAddress: TREASURY,
      nowIso: world.nowIso(),
    });
    assert.equal(recorded.reposted, true);
    assert.equal(await owedTo(world, host), SHARE - 25_000_000);
    assert.equal((await earnings(host))['paid_uc'], 25_000_000);
    const incident = await world.pool.one(
      `SELECT count(*)::int AS n FROM incidents WHERE kind = 'payment_anomaly' AND detail->>'reason' = 'transfer_after_withdrawal'`,
    );
    assert.equal(incident?.['n'], 1);
    // And the same transfer cannot pay anything twice.
    const again = await refusal(() =>
      recordHostPayoutTransfer(world.app.marketplace, {
        requestId: id,
        txHash: sent,
        operator: 'operator',
        chain,
        treasuryAddress: TREASURY,
        nowIso: world.nowIso(),
      }),
    );
    assert.equal(again, 'conflict');
    await assertBalanced();
  });
});

describe('what came after an approval is the chain’s to say, not a clock’s', { skip }, () => {
  test('a transfer sent just after approving is recorded, however far ahead the operator’s clock runs, and blocks a withdrawal', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    const chain = new FakeChain();
    await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: chain.head(), nowIso: world.nowIso() });

    /* The operator's machine runs five minutes fast: the block that carries the transfer,
     * sent at once, is stamped four and a half minutes before the approval's own instant. */
    const sent = chain.send(host.address, 25_000_000, 1_001, world.nowMs() - 270_000);
    chain.headBlock = 1_020;
    const withdraw = await refusal(() =>
      withdrawHostPayout(world.app.marketplace, {
        requestId: id,
        operator: 'operator',
        reason: 'record found nothing',
        chain,
        treasuryAddress: TREASURY,
        nowIso: world.nowIso(),
      }),
    );
    assert.equal(withdraw, 'conflict', 'the money left: the payable is not restored');
    const recorded = await recordHostPayoutTransfer(world.app.marketplace, {
      requestId: id,
      txHash: sent,
      operator: 'operator',
      chain,
      treasuryAddress: TREASURY,
      nowIso: world.nowIso(),
    });
    assert.equal(recorded.request.state, 'paid');
    assert.equal(await owedTo(world, host), SHARE - 25_000_000, 'one transfer, one payout, and no more owed back');
    await assertBalanced();
  });

  test('any transfer to the host since the approval stops a withdrawal, not only one of the amount, and none older is this payout', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    const chain = new FakeChain();
    await approveHostPayout(world.app.marketplace, { requestId: id, operator: 'operator', chainHead: chain.head(), nowIso: world.nowIso() });
    const withdraw = () =>
      refusal(() =>
        withdrawHostPayout(world.app.marketplace, {
          requestId: id,
          operator: 'operator',
          reason: 'the send failed',
          chain,
          treasuryAddress: TREASURY,
          nowIso: world.nowIso(),
        }),
      );
    const record = (txHash: string) =>
      refusal(() =>
        recordHostPayoutTransfer(world.app.marketplace, {
          requestId: id,
          txHash,
          operator: 'operator',
          chain,
          treasuryAddress: TREASURY,
          nowIso: world.nowIso(),
        }),
      );

    // In the very block the approval read as the head: mined before the approval, so never this payout.
    const before = chain.send(host.address, 25_000_000, 1_000, world.nowMs() + 60_000);
    chain.headBlock = 1_020;
    assert.equal(await record(before), 'conflict');
    assert.equal(await withdraw(), 'conflict', 'but money the treasury sent this wallet that nobody recorded is looked at first');

    // The operator sent the wrong amount after the approval: still money that left.
    chain.logs.length = 0;
    const wrong = chain.send(host.address, 24_000_000, 1_001, world.nowMs());
    assert.equal(await record(wrong), 'conflict', 'not exactly the amount');
    assert.equal(await withdraw(), 'conflict');
    assert.equal(await owedTo(world, host), SHARE - 25_000_000, 'nothing was restored');
    await assertBalanced();
  });
});

describe('the operator’s command line', { skip }, () => {
  test('approves and records a payout, names who decided it, and prints what to send', async () => {
    const host = await earningHost();
    world.advance(WEEK_MS + 60_000);
    const id = str((await request(host, 25_000_000)).body as Record<string, unknown>, 'id');
    const chain = new FakeChain();
    const printed: string[] = [];
    const deps = {
      pool: world.pool,
      now: () => new Date(world.nowMs()),
      print: (line: string) => printed.push(line),
      sanctions: () => Promise.resolve(world.sanctions),
      chain: () => Promise.resolve({ reader: chain, treasury: TREASURY }),
    };

    assert.equal(await hostOps(['approve', id], deps), 2, 'a decision with nobody’s name on it is refused');
    assert.equal(await owedTo(world, host), SHARE);

    assert.equal(await hostOps(['approve', id, '--operator', 'operator'], deps), 0, printed.join('\n'));
    assert.ok(printed.some((line) => line.includes('send 25000000 base units') && line.includes(host.address)), printed.join('\n'));
    assert.equal(await owedTo(world, host), SHARE - 25_000_000);

    world.advance(30_000);
    const sent = chain.send(host.address, 25_000_000, 1_001, world.nowMs());
    chain.headBlock = 1_020;
    assert.equal(await hostOps(['record', id, sent, '--operator', 'operator'], deps), 0, printed.join('\n'));
    assert.equal((await earnings(host))['paid_uc'], 25_000_000);
    await assertBalanced();
  });

  test('invites, uninvites, sells a GPU model and switches the market', async () => {
    const printed: string[] = [];
    const deps = { pool: world.pool, now: () => new Date(world.nowMs()), print: (line: string) => printed.push(line) };
    const address = `0x${'12'.repeat(20)}`;
    assert.equal(await hostOps(['invite', 'host', address, '--operator', 'operator'], deps), 0);
    assert.equal(await hostOps(['invite', 'host', address, '--operator', 'operator'], deps), 0);
    const live = await world.pool.one(
      `SELECT count(*)::int AS n FROM community_allowlist WHERE address = $1 AND removed_at IS NULL`,
      [address],
    );
    assert.equal(live?.['n'], 1, 'invited once, however often asked');
    assert.equal(await hostOps(['uninvite', 'host', address], deps), 0);
    const after = await world.pool.one(`SELECT count(*)::int AS n FROM community_allowlist WHERE removed_at IS NULL`);
    assert.equal(after?.['n'], 0);

    const cls = await seedGpuClass(world);
    assert.equal(await hostOps(['gpu-model', 'ANOTHER TEST GPU', cls.slug, '24000000000', '60000'], deps), 0);
    const model = await world.pool.one('SELECT machine_class_id FROM host_gpu_models WHERE model_name = $1', ['ANOTHER TEST GPU']);
    assert.equal(str(model ?? {}, 'machine_class_id'), cls.classId);

    assert.equal(await hostOps(['market', 'off'], deps), 0);
    const provider = await world.pool.one(`SELECT enabled FROM providers WHERE slug = 'community'`);
    assert.equal(provider?.['enabled'], false);
    assert.equal(await hostOps(['market', 'on'], deps), 0);
    assert.equal(await hostOps(['nonsense'], deps), 2);
  });
});
