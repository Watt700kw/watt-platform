/**
 * What happens to an hour whose root never reaches the chain.
 *
 * `sealing.test.ts` covers the hour that works and the hour that is reorged out. This
 * file covers the submission that fails: a chain call throws, the RPC endpoint is
 * down, or the treasury is out of gas. The hour is left in some state, and either
 * something revisits it or nothing does.
 *
 * An hour that nothing revisits leaves its receipts permanently unverifiable. A
 * failure that retries is only a delay.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { ChainClient, TreasurySigner } from '../chain/ports.ts';
import { settlementHarness, type SettlementHarness } from '../payments/testing/harness.ts';
import { buildReceiptProof } from './proof.ts';
import { verifyProof } from './reference.ts';
import {
  STRANDED_AFTER_HOURS,
  STRANDED_CRITICAL_AFTER_HOURS,
  effectiveTxHash,
  pollSeals,
  recoverStrandedSeals,
  sealHour,
  type SealerContext,
} from './sealing.ts';

/**
 * An output charge, which finalises its receipt immediately.
 *
 * The same fixture as in `sealing.test.ts`, duplicated because test files export
 * nothing. It is the shortest way to get a `final` receipt with a real leaf hash into
 * an hour.
 */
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

/**
 * A treasury that refuses to write the hours named in `refused`, and writes the rest.
 *
 * Refusing one hour rather than every call lets a test hold a single hour down while
 * the rest of the product carries on, which is the situation in which a stranded hour
 * goes unnoticed.
 *
 * The throw is a bare `Error`, as a dead RPC endpoint produces. `fromChainError`
 * treats anything it does not recognise as the chain being unreachable, so this
 * arrives as `chain_unavailable`, which is retried.
 */
function treasuryRefusing(base: TreasurySigner, refused: Set<string>): TreasurySigner {
  return {
    address: base.address,
    relayTransferWithAuthorization: (args) => base.relayTransferWithAuthorization(args),
    sendTransfer: (args) => base.sendTransfer(args),
    writeSeal: (payload) => {
      for (const hour of refused) {
        if (payload.includes(`:${hour}:`)) throw new Error(`ECONNREFUSED writing ${hour}`);
      }
      return base.writeSeal(payload);
    },
  };
}

/**
 * A chain whose `confirmations` read fails while `failing()` says so, and whose writes
 * all succeed.
 *
 * Here the bytes are on chain and the next call fails. A retry that does not know the
 * transaction exists would submit the payload a second time.
 */
function chainWithFailingConfirmations(base: ChainClient, failing: () => boolean): ChainClient {
  return {
    chainId: base.chainId,
    head: () => base.head(),
    getTransaction: (hash) => base.getTransaction(hash),
    confirmations: (hash) => {
      if (failing()) throw new Error('eth_getTransactionReceipt: timeout');
      return base.confirmations(hash);
    },
    submitTransferWithAuthorization: (args) => base.submitTransferWithAuthorization(args),
    submitTransfer: (args) => base.submitTransfer(args),
    writeSeal: (args) => base.writeSeal(args),
    authorizationTypedData: (auth, token) => base.authorizationTypedData(auth, token),
  };
}

/** The sealer, with a treasury that refuses the given hours. */
function sealerRefusing(h: SettlementHarness, refused: Set<string>): SealerContext {
  return { ...h.sealer, treasury: treasuryRefusing(h.sealer.treasury, refused) };
}

/** One funded wallet and one `final` receipt in each hour named. */
async function receiptsIn(
  h: SettlementHarness,
  hours: string[],
  label: string,
): Promise<{ walletId: string; ids: string[] }> {
  const { caller } = h.user({ label });
  h.ledger.seedBalance(caller.walletId, 10_000_000);
  const ids: string[] = [];
  for (const hour of hours) {
    ids.push(
      await output(h, {
        walletId: caller.walletId,
        id: `out_${hour}`,
        amountUc: 3000,
        at: `${hour}:10:00.000Z`,
      }),
    );
  }
  return { walletId: caller.walletId, ids };
}

const T14 = '2026-11-27T14';

describe('an hour whose submission failed', () => {
  test('stays visible to the watcher and seals when the chain comes back', async () => {
    // A failed submission must not write `state = 'failed'`, which `listPending` does
    // not return. The hour is built and its receipts are assigned to its leaf set, so
    // `listSealableAt` would never offer them to a later hour, and nothing would look
    // at the hour again.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { walletId, ids } = await receiptsIn(h, [T14], 'stranded');
    const refused = new Set([T14]);
    const sealer = sealerRefusing(h, refused);

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    await assert.rejects(sealHour(sealer, T14), (error: { code: string }) => {
      assert.equal(error.code, 'chain_unavailable');
      return true;
    });
    assert.equal(h.chain.getSeals().length, 0, 'nothing was written');

    const afterFailure = (await h.seals.findByHour(T14))!;
    assert.equal(afterFailure.txHash, null);
    assert.equal(afterFailure.leafCount, 1, 'the root and its leaf set are kept');
    // The hour is still in a state the poller returns.
    const watched = (await h.seals.listPending({ reorgWatchFromBlock: 0 })).map((s) => s.hour);
    assert.deepEqual(watched, [T14], 'the hour is still under watch');

    // The endpoint comes back, and the ordinary poller finishes the job with no
    // intervention and no new tree.
    refused.clear();
    await pollSeals(sealer);
    assert.equal(h.chain.getSeals().length, 1);
    assert.equal(h.chain.getSeals()[0]?.payload, afterFailure.payload, 'the same bytes');

    h.chain.confirm();
    await pollSeals(sealer);
    const confirmed = (await h.seals.findByHour(T14))!;
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.merkleRoot, afterFailure.merkleRoot);

    // The receipt that was stranded verifies offline.
    const proof = await buildReceiptProof(sealer, ids[0]!, walletId);
    assert.ok(verifyProof(proof.leaf_hash, proof.path, proof.merkle_root));
  });

  test('is submitted, not rebuilt, when the hour is sealed again', async () => {
    // `listSealableAt` excludes receipts that already carry a `seal_hour`, so a
    // rebuild would find nothing to seal and return `nothing_to_seal`, leaving the
    // hour stranded. The existing root is submitted instead.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    await receiptsIn(h, [T14], 'by-hand');
    const refused = new Set([T14]);
    const sealer = sealerRefusing(h, refused);

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    await assert.rejects(sealHour(sealer, T14));
    const built = (await h.seals.findByHour(T14))!;

    refused.clear();
    const retry = await sealHour(sealer, T14);

    assert.equal(retry.kind, 'submitted');
    if (retry.kind !== 'submitted') return;
    assert.equal(retry.seal.merkleRoot, built.merkleRoot, 'the root it already built');
    assert.equal(retry.seal.leafCount, built.leafCount);
    assert.equal(retry.seal.state, 'submitted');
    assert.equal(h.chain.getSeals().length, 1);
  });

  test('never rebuilds its tree over a different leaf set', async () => {
    // A rebuild would also be unsafe. A receipt that finalised after the failed attempt
    // would be the only one `listSealableAt` offered, so a rebuilt root would cover one
    // leaf while `listBySealHour` answered with two, and no proof for either could be
    // rebuilt. The root of an hour is built once, as it is for a reorg.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { walletId, ids } = await receiptsIn(h, [T14], 'late-liner');
    const refused = new Set([T14]);
    const sealer = sealerRefusing(h, refused);

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    await assert.rejects(sealHour(sealer, T14));
    const built = (await h.seals.findByHour(T14))!;

    // The ledger's hour-boundary job lands a line in 14:00 after the failed attempt.
    const lateId = await output(h, {
      walletId,
      id: 'out_late',
      amountUc: 4000,
      at: '2026-11-27T14:59:59.000Z',
    });
    assert.equal(h.receipts.rows.get(lateId)?.hour, T14);

    refused.clear();
    const retry = await sealHour(sealer, T14);
    assert.equal(retry.kind, 'submitted');
    if (retry.kind !== 'submitted') return;
    assert.equal(retry.seal.merkleRoot, built.merkleRoot, 'the same root');
    assert.equal(retry.seal.leafCount, 1);
    assert.equal(h.receipts.rows.get(lateId)?.sealHour, null, 'the late line waits its turn');

    // The leaf set still matches the root, which a proof requires.
    const leaves = await h.receipts.listBySealHour(T14);
    assert.equal(leaves.length, retry.seal.leafCount);
    h.chain.confirm();
    await pollSeals(sealer);
    const proof = await buildReceiptProof(sealer, ids[0]!, walletId);
    assert.ok(verifyProof(proof.leaf_hash, proof.path, proof.merkle_root));

    // The late line is sealed by the next hour's root, as the two columns in §7.2 intend.
    h.clock.setIso('2026-11-27T16:00:30.000Z');
    const next = await sealHour(sealer, '2026-11-27T15');
    assert.equal(next.kind, 'submitted');
    assert.equal(h.receipts.rows.get(lateId)?.sealHour, '2026-11-27T15');
  });

  test('raises an incident once it has been unsealed for hours, and repeats it', async () => {
    // A silent retry is not enough: the receipts of a permanently unsubmittable hour
    // never verify, and without an incident nobody would know until a customer asked.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { walletId, ids } = await receiptsIn(h, [T14, '2026-11-27T18'], 'paged');
    const refused = new Set([T14]);
    const sealer = sealerRefusing(h, refused);

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    await assert.rejects(sealHour(sealer, T14));
    assert.equal(h.incidents.ofKind('ledger_divergence').length, 0, 'one failure is not an incident');

    // Four hours later the hourly job runs for 18:00. It seals that hour and names the
    // one that never landed.
    h.clock.setIso('2026-11-27T19:00:30.000Z');
    const later = await sealHour(sealer, '2026-11-27T18');
    assert.equal(later.kind, 'submitted', 'the hours after it keep sealing');

    const paged = h.incidents.ofKind('ledger_divergence');
    assert.equal(paged.length, 1);
    assert.equal(paged[0]?.refType, 'seal');
    assert.equal(paged[0]?.refId, T14);
    assert.equal(paged[0]?.severity, 'high');
    assert.equal(paged[0]?.detail['unsealed_for_hours'], 4);
    assert.ok(STRANDED_AFTER_HOURS <= 4);

    // After a day the severity rises.
    h.clock.setIso('2026-11-28T20:00:30.000Z');
    assert.equal((await sealHour(sealer, '2026-11-28T19')).kind, 'nothing_to_seal');
    const pressed = h.incidents.ofKind('ledger_divergence');
    assert.equal(pressed.length, 2, 'it recurs until a human resolves it');
    assert.equal(pressed[1]?.severity, 'critical');
    assert.ok((pressed[1]?.detail['unsealed_for_hours'] as number) >= STRANDED_CRITICAL_AFTER_HOURS);

    // The cause of the refusal is fixed. The next run recovers the hour, thirty hours
    // late, and stops reporting it.
    refused.clear();
    h.clock.setIso('2026-11-28T21:00:30.000Z');
    await sealHour(sealer, '2026-11-28T20');
    assert.ok(
      h.chain.getSeals().some((s) => s.payload.includes(`:${T14}:`)),
      'the stranded root is on chain',
    );
    assert.equal(h.incidents.ofKind('ledger_divergence').length, 2, 'and nobody is paged again');

    h.chain.confirm();
    await pollSeals(sealer);
    assert.equal((await h.seals.findByHour(T14))!.state, 'confirmed');
    const proof = await buildReceiptProof(sealer, ids[0]!, walletId);
    assert.ok(verifyProof(proof.leaf_hash, proof.path, proof.merkle_root));
  });

  test('does not stop the hours behind it from confirming', async () => {
    // `listPending` is ordered by hour, so the oldest hour is polled first. One hour
    // the chain will not take must not abort the poll before the later hours are
    // examined.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    await receiptsIn(h, [T14, '2026-11-27T15'], 'behind');
    const refused = new Set([T14]);
    const sealer = sealerRefusing(h, refused);

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    await assert.rejects(sealHour(sealer, T14));
    h.clock.setIso('2026-11-27T16:00:30.000Z');
    assert.equal((await sealHour(sealer, '2026-11-27T15')).kind, 'submitted');

    h.chain.confirm();
    await pollSeals(sealer);

    assert.equal((await h.seals.findByHour('2026-11-27T15'))!.state, 'confirmed');
    const stuck = (await h.seals.findByHour(T14))!;
    assert.equal(stuck.txHash, null);
    const watched = (await h.seals.listPending({ reorgWatchFromBlock: 0 })).map((s) => s.hour);
    assert.ok(watched.includes(T14), 'and the stuck hour is still in hand');
  });
});

describe('an hour whose write succeeded', () => {
  test('is not discarded because a read after it failed', async () => {
    // A `confirmations` read that fails after the bytes are on chain must not mark the
    // hour `failed` or discard the transaction hash. Without the hash, any retry would
    // be a second submission.
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    const { walletId, ids } = await receiptsIn(h, [T14], 'blind-write');
    let readFails = true;
    const sealer: SealerContext = {
      ...h.sealer,
      chain: chainWithFailingConfirmations(h.chain, () => readFails),
    };

    h.clock.setIso('2026-11-27T15:00:30.000Z');
    const outcome = await sealHour(sealer, T14);

    assert.equal(outcome.kind, 'submitted');
    const onChain = h.chain.getSeals();
    assert.equal(onChain.length, 1);
    const row = (await h.seals.findByHour(T14))!;
    assert.equal(row.state, 'submitted');
    assert.equal(row.txHash, onChain[0]?.hash, 'the transaction we wrote is written down');
    assert.equal(row.confirmations, 0, 'the count we could not read waits for the poller');

    // Recovery from here writes nothing new, from the poller or from the sweep.
    readFails = false;
    h.chain.confirm();
    await pollSeals(sealer);
    await recoverStrandedSeals(sealer);
    assert.equal(h.chain.getSeals().length, 1, 'one transaction, not two');

    const confirmed = (await h.seals.findByHour(T14))!;
    assert.equal(confirmed.state, 'confirmed');
    const proof = await buildReceiptProof(sealer, ids[0]!, walletId);
    assert.ok(verifyProof(proof.leaf_hash, proof.path, proof.merkle_root));
  });
});

/**
 * One hour reaches the chain once, however many callers ask at the same moment.
 *
 * `sealHour` submits an existing row with no transaction and `pollSeal` does the same
 * for a pending one, and both run in the process that holds the hourly job and the
 * poller. Two `writeSeal` calls for one hour would mean two transactions and a seal
 * record naming one of them while the other sits on chain unreferenced.
 */
describe('one hour, one submission', () => {
  test('two callers racing on the same hour write one transaction', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T14:02:11.004Z' });
    await receiptsIn(h, [T14], 'raced');
    h.clock.setIso('2026-11-27T15:00:30.000Z');

    const [a, b] = await Promise.all([sealHour(h.sealer, T14), sealHour(h.sealer, T14)]);

    assert.equal(
      h.chain.getSeals().length,
      1,
      'the hour was written to the chain twice: two transactions and two lots of gas',
    );
    const hashes = [a, b]
      .map((outcome) => ('seal' in outcome ? effectiveTxHash(outcome.seal) : null))
      .filter((hash) => hash !== null);
    assert.equal(new Set(hashes).size, 1, 'the two callers were told about different transactions');
  });
});
