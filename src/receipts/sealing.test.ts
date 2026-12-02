/**
 * Sealing: the hourly Merkle root, the proof, and the claim behind both.
 *
 * Visitors are told that they can check their own receipt against the on-chain root.
 * That claim holds only if two things are true, and both are tested here:
 *
 *   1. the receipts of an hour hash to the root written on chain;
 *   2. `scripts/verify-receipt.ts`, the script a visitor runs in a separate process
 *      with no network and no access to this code, agrees.
 *
 * The second is the decisive one: every other test in this file could pass while the
 * published claim was false.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { CONFIRMATION_DEPTH } from '../chain/constants.ts';
import { machineWhat } from './reference.ts';
import { settlementHarness, type SettlementHarness } from '../payments/testing/harness.ts';
import { buildReceiptProof } from './proof.ts';
import { effectiveTxHash, pollSeal, pollSeals, previousHour, sealHour } from './sealing.ts';
import { buildTree, parseSealPayload, verifyProof } from './reference.ts';
import { computeLeafHash } from './line.ts';
import { owed, tickDeltaUc } from '../../test/harness/money.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERIFIER = join(REPO, 'scripts', 'verify-receipt.ts');

/** `$0.21/hour`, the published rate used in the example receipt. */
const RATE_UC_PER_HOUR = 210_000;

/**
 * Meter one instance for `seconds` in the hour `at` falls in, as compute metering does.
 *
 * `occurredAt` is an argument all the way down, since money code never reads a clock
 * (`spec/ledger.md` §7.2). A test can therefore arrange thirty hours of metering
 * without waiting.
 */
async function meter(
  h: SettlementHarness,
  args: {
    walletId: string;
    instanceId: string;
    /** Cumulative metered seconds for the whole instance, before and after this tick. */
    fromSeconds: number;
    toSeconds: number;
    /** Cumulative seconds within this receipt's hour, which is what its line prints. */
    hourSeconds: number;
    at: string;
    tick: number;
  },
): Promise<void> {
  // Cumulative, then difference (`spec/ledger.md` §3.1). Flooring each tick
  // independently is safe but makes `Σ ticks` disagree with `owed(total)`, which is
  // the drift reconciliation looks for.
  const delta =
    tickDeltaUc(RATE_UC_PER_HOUR, args.fromSeconds, args.toSeconds);
  await h.ledger.charge({
    idempotencyKey: `meter:${args.instanceId}:${args.tick}`,
    walletId: args.walletId,
    apiKeyId: null,
    kind: 'machine_meter',
    amountUc: delta,
    providerCostUc: Math.ceil((120_000 * (args.toSeconds - args.fromSeconds)) / 3600),
    providerId: 'prv_compute',
    // `seconds_from` is the receipt's start, not this tick's. The basis is overwritten
    // by the latest call while `amount_uc` accumulates, so the window has to span the
    // receipt, or the identity would compare one tick against an hour.
    costBasis: {
      unit: 'second',
      rate_uc_per_hour: RATE_UC_PER_HOUR,
      seconds_from: args.toSeconds - args.hourSeconds,
      seconds_to: args.toSeconds,
    },
    providerCostBasis: 'actual',
    ref: { type: 'instance', id: args.instanceId },
    receiptWhat: machineWhat('rtx 4090', args.hourSeconds),
    receiptWindow: { from: args.at, to: args.at },
    productLine: 'machine',
    source: 'balance',
    bookingId: null,
    occurredAt: args.at,
  });
}

/** An output charge, which finalises its receipt immediately. */
async function output(
  h: SettlementHarness,
  args: { walletId: string; id: string; amountUc: number; at: string },
): Promise<string> {
  const result = await h.ledger.charge({
    idempotencyKey: `output:${args.id}`,
    walletId: args.walletId,
    apiKeyId: null,
    kind: 'output',
    amountUc: args.amountUc,
    providerCostUc: 2097,
    providerId: 'prv_models',
    costBasis: { unit: 'output', price_uc_per_unit: args.amountUc, unit_count: 1 },
    providerCostBasis: 'actual',
    ref: { type: 'output', id: args.id },
    receiptWhat: 'picture · wide',
    receiptWindow: { from: args.at, to: args.at },
    productLine: 'output',
    source: 'balance',
    bookingId: null,
    occurredAt: args.at,
  });
  return result.receiptId;
}

function runVerifier(proof: unknown): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'watt-proof-'));
  const file = join(dir, 'proof.json');
  writeFileSync(file, JSON.stringify(proof, null, 2));
  try {
    const stdout = execFileSync(process.execPath, [VERIFIER, file], {
      encoding: 'utf8',
      cwd: REPO,
    });
    return { status: 0, stdout };
  } catch (error: unknown) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('sealing an hour', () => {
  test('builds the root, writes watt:receipts:v1:HOUR:ROOT, and confirms at twelve', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'sealer' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);

    await output(h, { walletId: caller.walletId, id: 'out_a', amountUc: 3000, at: '2026-11-27T14:02:11.004Z' });
    await output(h, { walletId: caller.walletId, id: 'out_b', amountUc: 3000, at: '2026-11-27T14:40:00.000Z' });
    await output(h, { walletId: caller.walletId, id: 'out_c', amountUc: 5000, at: '2026-11-27T14:58:00.000Z' });

    h.clock.setIso('2026-11-27T15:01:00.000Z');
    const outcome = await sealHour(h.sealer, '2026-11-27T14');

    assert.equal(outcome.kind, 'submitted');
    if (outcome.kind !== 'submitted') return;
    const seal = outcome.seal;
    assert.equal(seal.state, 'submitted');
    assert.equal(seal.leafCount, 3);
    assert.match(seal.payload, /^watt:receipts:v1:2026-11-27T14:0x[0-9a-f]{64}$/);
    assert.equal(parseSealPayload(seal.payload).root, seal.merkleRoot);

    // The root is the tree over this hour's leaves, in `(opened_at, id)` order.
    const leaves = (await h.receipts.listBySealHour('2026-11-27T14')).map((r) => r.leafHash as string);
    assert.equal(buildTree(leaves).root, seal.merkleRoot);

    // The bytes are on chain.
    const onChain = h.chain.getSeals();
    assert.equal(onChain.length, 1);
    assert.equal(onChain[0]?.payload, seal.payload);

    // Receipts are not `sealed` until the root is at depth, because until then the
    // root could still be reorged out.
    for (const row of await h.receipts.listBySealHour('2026-11-27T14')) {
      assert.equal(row.state, 'final');
      assert.equal(row.sealHour, '2026-11-27T14');
      assert.ok(row.leafIndex !== null);
    }
    h.bus.expectNoEvent('seal.written');

    // A transaction counts its own block, so a freshly submitted seal is already at one
    // confirmation. Ten more leaves it at eleven: one short.
    h.chain.mine(CONFIRMATION_DEPTH - 2);
    await pollSeals(h.sealer);
    h.bus.expectNoEvent('seal.written');

    h.chain.mine(1);
    await pollSeals(h.sealer);

    const confirmed = (await h.seals.findByHour('2026-11-27T14'))!;
    assert.equal(confirmed.state, 'confirmed');
    for (const row of await h.receipts.listBySealHour('2026-11-27T14')) {
      assert.equal(row.state, 'sealed');
      assert.ok(row.sealedAt !== null);
    }
    const event = h.bus.expectEvent('seal.written');
    assert.equal(event.payload['hour'], '2026-11-27T14');
    assert.equal(event.payload['merkle_root'], seal.merkleRoot);
    assert.equal(event.payload['leaf_count'], 3);
    assert.equal(event.payload['payload'], seal.payload);
  });

  test('an hour with no final receipts is not sealed at all', async () => {
    const h = settlementHarness();
    const outcome = await sealHour(h.sealer, '2026-11-27T03');
    assert.equal(outcome.kind, 'nothing_to_seal');
    assert.equal(h.seals.rows.size, 0);
    assert.equal(h.chain.getSeals().length, 0, 'no transaction, no gas');
  });

  test('sealing the same hour twice writes one root', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'idem' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    await output(h, { walletId: caller.walletId, id: 'out_x', amountUc: 3000, at: '2026-11-27T14:02:11.004Z' });

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    const first = await sealHour(h.sealer, '2026-11-27T14');
    const second = await sealHour(h.sealer, '2026-11-27T14');

    assert.equal(first.kind, 'submitted');
    assert.equal(second.kind, 'already_sealed');
    assert.equal(h.chain.getSeals().length, 1);
  });

  test('a machine that runs for thirty hours is sealed thirty times', async () => {
    // `spec/ledger.md` §8.1: every hour, that hour's lines are sealed. One receipt per
    // instance would leave this machine unsealed and unverifiable for thirty hours.
    const h = settlementHarness({ startIso: '2026-11-27T00:00:00.000Z' });
    const { caller } = h.user({ label: 'long-runner' });
    h.ledger.seedBalance(caller.walletId, 10_000_000);
    const instanceId = 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC';

    for (let hour = 0; hour < 30; hour += 1) {
      const base = Date.parse('2026-11-27T00:00:00.000Z') + hour * 3_600_000;
      // Six ten-minute ticks an hour, so the receipt is appended to rather than created
      // once. This is the case `receipts.amount_uc = Σ its entries` in §8.2 covers.
      for (let tick = 0; tick < 6; tick += 1) {
        const before = hour * 3600 + tick * 600;
        await meter(h, {
          walletId: caller.walletId,
          instanceId,
          fromSeconds: before,
          toSeconds: before + 600,
          hourSeconds: (tick + 1) * 600,
          at: new Date(base + tick * 600_000).toISOString(),
          tick: hour * 6 + tick,
        });
      }
      const nextHour = new Date(base + 3_600_000).toISOString().slice(0, 13);
      h.clock.set(base + 3_600_000);
      h.receipts.finalizeOpenBefore(nextHour, h.clock.nowIso());
      const outcome = await sealHour(h.sealer, new Date(base).toISOString().slice(0, 13));
      assert.equal(outcome.kind, 'submitted', `hour ${hour} should seal`);
    }

    const receipts = [...h.receipts.rows.values()].filter((r) => r.refId === instanceId);
    assert.equal(receipts.length, 30, 'thirty receipts, one per UTC hour');
    assert.equal(new Set(receipts.map((r) => r.hour)).size, 30);
    assert.equal(h.seals.rows.size, 30);
    // All thirty share one `ref_id`, which is how the public meter renders a single
    // `rtx 4090 · …` line from thirty receipts.
    assert.equal(new Set(receipts.map((r) => r.refId)).size, 1);

    for (const receipt of receipts) {
      assert.equal(receipt.entryCount, 6);
      assert.equal(receipt.leafHash, computeLeafHash(receipt.line));
      // Each hour's line prints the whole hour, padded: `rtx 4090 · 1h 00m 00s`.
      assert.equal(receipt.line.what, 'rtx 4090 · 1h 00m 00s');
      assert.equal(receipt.line.metered_seconds, 3600);
    }

    // I12, the tick identity: thirty hours of ticks sum to `owed(total_seconds)` exactly.
    const charged = receipts.reduce((total, r) => total + r.amountUc, 0);
    assert.equal(charged, owed(RATE_UC_PER_HOUR, 30 * 3600));
    h.ledger.assertInvariants();
  });

  test('a leaf that cannot be reproduced is quarantined, not sealed, and raises an incident', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'tampered' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    const badId = await output(h, {
      walletId: caller.walletId,
      id: 'out_t',
      amountUc: 3000,
      at: '2026-11-27T14:02:11.004Z',
    });
    const goodId = await output(h, {
      walletId: caller.walletId,
      id: 'out_g',
      amountUc: 3000,
      at: '2026-11-27T14:30:00.000Z',
    });

    // The line is edited after it was hashed, by one micro-credit, the smallest
    // possible change.
    const row = h.receipts.rows.get(badId)!;
    row.line = { ...row.line, amount_uc: 2999 };

    h.clock.setIso('2026-11-27T15:00:00.000Z');
    const outcome = await sealHour(h.sealer, '2026-11-27T14');

    // The hour is sealed without the broken leaf. Refusing the whole hour would let
    // one bad row halt every later seal, because the backlog query would pick it up
    // again next hour.
    assert.equal(outcome.kind, 'submitted');
    if (outcome.kind !== 'submitted') return;
    assert.equal(outcome.quarantined?.length, 1);
    assert.equal(outcome.seal.leafCount, 1);
    assert.equal(h.receipts.rows.get(goodId)?.sealHour, '2026-11-27T14');
    assert.equal(h.receipts.rows.get(badId)?.sealHour, null, 'the broken one is left out');

    const incidents = h.incidents.ofKind('ledger_divergence');
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.severity, 'critical');
    assert.equal(incidents[0]?.detail['sealed_count'], 1);
    // No repair. `spec/ledger.md` §11.1: a job that fixes what it finds destroys the
    // evidence of how it broke.
    assert.equal(h.receipts.rows.get(badId)?.line.amount_uc, 2999);

    // Its owner gets an accurate answer, and nobody else is affected.
    h.chain.confirm();
    await pollSeals(h.sealer);
    await assert.rejects(
      buildReceiptProof(h.sealer, badId, caller.walletId),
      (error: { code: string }) => error.code === 'seal_not_written',
    );
    const good = await buildReceiptProof(h.sealer, goodId, caller.walletId);
    assert.equal(good.leaf_count, 1);

    // The next hour names it again.
    h.clock.setIso('2026-11-27T16:00:00.000Z');
    await sealHour(h.sealer, '2026-11-27T15');
    assert.equal(h.incidents.ofKind('ledger_divergence').length, 2);
  });

  test('a receipt that finalises after its hour was sealed joins the next root', async () => {
    // A receipt that becomes `final` just after its hour's root was written must not
    // be left `final` with `seal_hour` null, where its proof would answer
    // `seal_not_written` indefinitely.
    const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
    const { caller } = h.user({ label: 'late' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    await output(h, { walletId: caller.walletId, id: 'out_early', amountUc: 3000, at: '2026-11-27T14:10:00.000Z' });

    h.clock.setIso('2026-11-27T15:00:02.000Z');
    const first = await sealHour(h.sealer, '2026-11-27T14');
    assert.equal(first.kind, 'submitted');

    // The ledger's hour-boundary job finalises a receipt just after the seal.
    const lateId = await output(h, {
      walletId: caller.walletId,
      id: 'out_late',
      amountUc: 3000,
      at: '2026-11-27T14:59:59.000Z',
    });
    assert.equal(h.receipts.rows.get(lateId)?.hour, '2026-11-27T14');
    assert.equal(h.receipts.rows.get(lateId)?.sealHour, null);
    // Its own hour already has a root and cannot take it.
    assert.equal((await sealHour(h.sealer, '2026-11-27T14')).kind, 'already_sealed');

    h.clock.setIso('2026-11-27T16:00:02.000Z');
    const second = await sealHour(h.sealer, '2026-11-27T15');
    assert.equal(second.kind, 'submitted');
    if (second.kind !== 'submitted') return;
    assert.equal(second.seal.leafCount, 1);

    // Sealed in 15:00's root while still belonging to the 14:00 hour, which is what
    // the two columns are for.
    const row = h.receipts.rows.get(lateId)!;
    assert.equal(row.hour, '2026-11-27T14');
    assert.equal(row.sealHour, '2026-11-27T15');

    h.chain.confirm();
    await pollSeals(h.sealer);
    const proof = await buildReceiptProof(h.sealer, lateId, caller.walletId);
    // The proof's hour is the seal's, because that is the payload on chain.
    assert.equal(proof.hour, '2026-11-27T15');
    assert.equal(
      (proof.seal as Record<string, unknown>)['payload'],
      `watt:receipts:v1:2026-11-27T15:${proof.merkle_root}`,
    );
  });

  test('a reorged seal is written again with the same root', async () => {
    // `spec/data-model.md` §7.2: "the root does not change, because the root is a
    // function of the receipts and the receipts are immutable."
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'reorged-seal' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    await output(h, { walletId: caller.walletId, id: 'out_r', amountUc: 3000, at: '2026-11-27T14:02:11.004Z' });

    h.clock.setIso('2026-11-27T15:00:00.000Z');
    const at = h.chain.head();
    const first = await sealHour(h.sealer, '2026-11-27T14');
    if (first.kind !== 'submitted') throw new Error('expected a submission');
    const originalRoot = first.seal.merkleRoot;
    const originalTx = first.seal.txHash;

    h.chain.reorg(at);
    const resubmitted = await pollSeal(h.sealer, (await h.seals.findByHour('2026-11-27T14'))!);

    assert.equal(resubmitted.state, 'submitted');
    assert.equal(resubmitted.merkleRoot, originalRoot, 'the same root');
    assert.equal(resubmitted.txHash, originalTx, 'tx_hash keeps what we first wrote');
    assert.ok(resubmitted.supersededBy !== null, 'and superseded_by names the replacement');
    assert.notEqual(resubmitted.supersededBy, originalTx);
    assert.equal(effectiveTxHash(resubmitted), resubmitted.supersededBy);

    h.chain.confirm();
    await pollSeals(h.sealer);
    const confirmed = (await h.seals.findByHour('2026-11-27T14'))!;
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.merkleRoot, originalRoot);
    const event = h.bus.expectEvent('seal.written');
    assert.equal(event.payload['tx_hash'], resubmitted.supersededBy);
  });

  test('a confirmed seal that is reorged out withdraws the sealed claim', async () => {
    // After a reorg the receipts must not go on saying `sealed` while their proof
    // answers `seal_not_written`.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'confirmed-then-reorged' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    const receiptId = await output(h, {
      walletId: caller.walletId,
      id: 'out_cr',
      amountUc: 3000,
      at: '2026-11-27T14:02:11.004Z',
    });

    h.clock.setIso('2026-11-27T15:00:00.000Z');
    const at = h.chain.head();
    const first = await sealHour(h.sealer, '2026-11-27T14');
    if (first.kind !== 'submitted') throw new Error('expected a submission');
    const root = first.seal.merkleRoot;

    h.chain.confirm();
    await pollSeals(h.sealer);
    assert.equal(h.receipts.rows.get(receiptId)?.state, 'sealed');
    assert.equal(h.bus.all('seal.written').length, 1);

    // Reorged out after confirmation. A confirmed seal stays under watch for this
    // case, which is why `listPending` keeps returning it.
    h.chain.reorg(at);
    await pollSeals(h.sealer);

    const row = h.receipts.rows.get(receiptId)!;
    assert.equal(row.state, 'final', 'no longer claiming to be sealed');
    assert.equal(row.sealedAt, null);
    assert.equal(row.sealHour, '2026-11-27T14', 'but still in the same leaf set');
    assert.equal(row.leafIndex, 0);
    // The proof and the receipt agree again.
    await assert.rejects(
      buildReceiptProof(h.sealer, receiptId, caller.walletId),
      (error: { code: string }) => error.code === 'seal_not_written',
    );

    h.chain.confirm();
    await pollSeals(h.sealer);
    const confirmed = (await h.seals.findByHour('2026-11-27T14'))!;
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.merkleRoot, root, 'the same root throughout');
    assert.equal(h.receipts.rows.get(receiptId)?.state, 'sealed');
    // Announced again, because the first announcement is no longer true. Consumers are
    // idempotent on `event.id`, and the second event names the replacement transaction.
    const events = h.bus.all('seal.written');
    assert.equal(events.length, 2);
    assert.notEqual(events[1]?.payload['tx_hash'], events[0]?.payload['tx_hash']);
    assert.equal(events[1]?.payload['merkle_root'], root);
  });

  test('previousHour names the latest hour that can be complete', () => {
    assert.equal(previousHour('2026-11-27T15:00:30.000Z'), '2026-11-27T14');
    assert.equal(previousHour('2026-11-27T00:00:00.000Z'), '2026-11-26T23');
  });
});

describe('a proof', () => {
  /** Seal an hour of outputs and hand back one receipt's id. */
  async function sealedHour(h: SettlementHarness, count: number): Promise<string[]> {
    const { caller } = h.user({ label: `proof-${count}` });
    h.ledger.seedBalance(caller.walletId, 10_000_000);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await output(h, {
          walletId: caller.walletId,
          id: `out_p${i}`,
          amountUc: 3000 + i,
          at: new Date(Date.parse('2026-11-27T14:00:00.000Z') + i * 60_000).toISOString(),
        }),
      );
    }
    h.clock.setIso('2026-11-27T15:00:00.000Z');
    await sealHour(h.sealer, '2026-11-27T14');
    h.chain.confirm();
    await pollSeals(h.sealer);
    return ids;
  }

  test('is refused while the receipt is still open', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'still-running' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    await meter(h, {
      walletId: caller.walletId,
      instanceId: 'ins_open',
      fromSeconds: 0,
      toSeconds: 600,
      hourSeconds: 600,
      at: '2026-11-27T14:02:11.004Z',
      tick: 1,
    });
    const receipt = [...h.receipts.rows.values()].find((r) => r.refId === 'ins_open')!;
    assert.equal(receipt.state, 'open');

    await assert.rejects(
      buildReceiptProof(h.sealer, receipt.id, caller.walletId),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'receipt_not_sealable');
        assert.equal(error.status, 409);
        assert.equal(error.details['state'], 'open');
        return true;
      },
    );
  });

  test('is refused until the root is confirmed, not merely submitted', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { caller } = h.user({ label: 'impatient' });
    h.ledger.seedBalance(caller.walletId, 1_000_000);
    const receiptId = await output(h, {
      walletId: caller.walletId,
      id: 'out_s',
      amountUc: 3000,
      at: '2026-11-27T14:02:11.004Z',
    });

    // Before any seal at all.
    await assert.rejects(
      buildReceiptProof(h.sealer, receiptId, caller.walletId),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'seal_not_written');
        assert.equal(error.details['state'], 'pending');
        return true;
      },
    );

    h.clock.setIso('2026-11-27T15:00:00.000Z');
    await sealHour(h.sealer, '2026-11-27T14');

    // Submitted but shallow. A proof against a transaction that can still be reorged
    // out must not be served.
    await assert.rejects(
      buildReceiptProof(h.sealer, receiptId, caller.walletId),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'seal_not_written');
        assert.equal(error.details['state'], 'submitted');
        return true;
      },
    );

    h.chain.confirm();
    await pollSeals(h.sealer);
    const proof = await buildReceiptProof(h.sealer, receiptId, caller.walletId);
    assert.equal(proof.receipt_id, receiptId);
  });

  test('is a 404 for a receipt owned by another wallet', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const ids = await sealedHour(h, 2);
    const stranger = h.user({ label: 'nosy' }).caller;

    await assert.rejects(
      buildReceiptProof(h.sealer, ids[0]!, stranger.walletId),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'not_found');
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  test('verifies against the root for every leaf, at every tree shape', async () => {
    // One, two, three, five, eight: the odd counts are the ones that exercise promotion.
    for (const count of [1, 2, 3, 5, 8]) {
      const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
      const ids = await sealedHour(h, count);
      const seal = (await h.seals.findByHour('2026-11-27T14'))!;

      for (const id of ids) {
        const proof = await buildReceiptProof(h.sealer, id, null);
        assert.equal(proof.leaf_count, count);
        assert.equal(proof.merkle_root, seal.merkleRoot);
        assert.equal(proof.leaf_hash, computeLeafHash(proof.line));
        assert.ok(
          verifyProof(proof.leaf_hash, proof.path, proof.merkle_root),
          `leaf ${proof.leaf_index} of ${count} should verify`,
        );
      }
    }
  });
});

describe('the standalone verifier agrees with the sealer', () => {
  // The test behind the published claim. The script runs in its own process, with no
  // network and no import of anything in `src/`, as a visitor runs it.
  async function oneSealedProof(h: SettlementHarness, count = 4): Promise<Record<string, unknown>> {
    const { caller } = h.user({ label: 'verifiable' });
    h.ledger.seedBalance(caller.walletId, 10_000_000);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await output(h, {
          walletId: caller.walletId,
          id: `out_v${i}`,
          amountUc: 3000 + i,
          at: new Date(Date.parse('2026-11-27T14:00:00.000Z') + i * 90_000).toISOString(),
        }),
      );
    }
    h.clock.setIso('2026-11-27T15:00:00.000Z');
    await sealHour(h.sealer, '2026-11-27T14');
    h.chain.confirm();
    await pollSeals(h.sealer);
    return (await buildReceiptProof(h.sealer, ids[1]!, caller.walletId)) as unknown as Record<
      string,
      unknown
    >;
  }

  test('accepts a real proof and prints the payload to compare on chain', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
    const proof = await oneSealedProof(h);
    const seal = (await h.seals.findByHour('2026-11-27T14'))!;

    const result = runVerifier(proof);

    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /ok {4}the receipt line hashes to the stated leaf/);
    assert.match(result.stdout, /ok {4}the path leads from the leaf to the root/);
    assert.match(result.stdout, /ok {4}the root matches the seal for this hour/);
    // The bytes it tells the reader to look for are the bytes written on chain.
    assert.ok(result.stdout.includes(seal.payload), 'prints the on-chain payload');
    assert.ok(result.stdout.includes(effectiveTxHash(seal) as string), 'and the transaction');
  });

  test('rejects a proof whose amount was changed by one micro-credit', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
    const proof = await oneSealedProof(h);
    const line = proof['line'] as Record<string, unknown>;
    const tampered = {
      ...proof,
      line: { ...line, amount_uc: (line['amount_uc'] as number) - 1 },
    };

    const result = runVerifier(tampered);

    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /FAIL {2}the receipt line hashes to the stated leaf/);
  });

  test('rejects a proof whose path was tampered with', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
    const proof = await oneSealedProof(h);
    const path = (proof['path'] as Array<{ hash: string; side: string }>).slice();
    path[0] = { ...path[0]!, side: path[0]!.side === 'left' ? 'right' : 'left' };

    const result = runVerifier({ ...proof, path });

    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /FAIL {2}the path leads from the leaf to the root/);
  });

  test('the payload in the proof is the payload on chain, byte for byte', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:00:00.000Z' });
    await oneSealedProof(h);
    const seal = (await h.seals.findByHour('2026-11-27T14'))!;
    const onChain = h.chain.getSeals();

    assert.equal(onChain.length, 1);
    assert.equal(onChain[0]?.payload, seal.payload);
    // A reader can parse the payload without trusting the seal row.
    const parsed = parseSealPayload(onChain[0]!.payload);
    assert.equal(parsed.hour, '2026-11-27T14');
    assert.equal(parsed.root, seal.merkleRoot);
  });
});
