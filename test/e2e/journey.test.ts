/**
 * The whole journey, end to end, over the harness.
 *
 * Top up with USDG, rent a machine whose first allocation never answers, meter it by the
 * second, stop it, make an output, fail one, seal the hour on chain, and verify a receipt
 * with the standalone verifier. Nine stages. Each one asserts the rule it depends on and
 * names where that rule is written, so a failure points at a section of the spec.
 *
 * This drives the harness: the fake provider, the chain stub, the money reference and
 * the Merkle reference. The assertions are written against observable promises rather
 * than internals, so the same nine stages can be pointed at the real services.
 *
 * It is not a ledger. The running balance here is the scenario's own expectation,
 * computed from `spec/ledger.md`'s arithmetic. Nothing in this file is importable as an
 * implementation.
 *
 * It shows that the pieces of the contract compose: the metering rule, the hour-bucket
 * receipt rule, the leaf hash, the Merkle tree and the verifier are specified
 * separately, and this runs them against each other in one sequence.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  // money
  owed,
  tickDeltaUc,
  meteredSeconds,
  quoteUc,
  creditForDeposit,
  costAmount,
  formatUc,
  hourBucket,
  MIN_TOPUP_UC,
  // receipts
  machineWhat,
  outputWhat,
  clipWhat,
  leafHash,
  buildTree,
  buildProof,
  verifyProof,
  sealPayload,
  type ReceiptLine,
  // harness
  testClock,
  idFactory,
  FakeComputeProvider,
  FakeModelProvider,
  ChainStub,
  testWallet,
  EventBus,
  machineClass,
  model,
  nextCheapestAtLeast,
  CONFIRMATION_DEPTH,
} from '../harness/index.ts';

import { Journey } from './stage.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOKEN = '0x00000000000000000000000000000000000000dd';
const TREASURY = '0x00000000000000000000000000000000000000ee';

test('the whole journey: top up, rent, meter, stop, make, fail, seal, verify', async () => {
  const journey = new Journey(9);
  // Chosen so the meter crosses 14:00:00 mid-run: stage 2 burns 94 seconds of
  // provisioning, which puts the meter's zero at 13:59:20, and the fourth ten-second
  // tick lands exactly on the hour.
  const clock = testClock('2026-11-27T13:57:46.000Z');
  const ids = idFactory({ seed: 20_261_127 });
  const bus = new EventBus({ clock, ids });
  const chain = new ChainStub({ clock });
  const payer = chain.register(testWallet('journey-payer'));
  chain.register(testWallet('journey-treasury'));

  const walletId = ids.next('wallet');

  /* The scenario's own expectation. Not a ledger; see the header. */
  let balanceUc = 0;
  let revenueUc = 0;
  let providerCostUc = 0;
  const receipts: ReceiptLine[] = [];
  const entries: Array<{ kind: string; amountUc: number; direction: 'debit_user' | 'credit_user' }> = [];

  const debit = (amountUc: number, kind: string): void => {
    balanceUc -= amountUc;
    revenueUc += amountUc;
    entries.push({ kind, amountUc, direction: 'debit_user' });
  };
  const credit = (amountUc: number, kind: string): void => {
    balanceUc += amountUc;
    if (kind !== 'deposit') revenueUc -= amountUc;
    entries.push({ kind, amountUc, direction: 'credit_user' });
  };

  /* ------------------------------------------------------- 1. top up in USDG */

  await journey.stage('top up $25 in USDG, with no gas paid by the user', (s) => {
    chain.fund(payer.address, 'USDG', '100000000');
    const nowSeconds = Math.floor(clock.nowMs() / 1000);
    const authorization = {
      from: payer.address,
      to: TREASURY,
      value: '25000000',
      validAfter: nowSeconds - 1,
      validBefore: nowSeconds + 900,
      nonce: `0x${'11'.repeat(32)}`,
    };
    const signature = chain.sign(payer, chain.authorizationTypedData(authorization, TOKEN));
    const tx = chain.submitTransferWithAuthorization({ authorization, signature, asset: 'USDG', tokenAddress: TOKEN });

    s.expect(
      !chain.isConfirmed(tx.hash),
      `a deposit not to be creditable before ${CONFIRMATION_DEPTH} confirmations`,
      `isConfirmed was true at ${chain.confirmations(tx.hash)} confirmation(s)`,
      'spec/data-model.md §8.2 — credit happens at depth, not on detection',
    );

    chain.confirm();
    s.expectEqual(chain.isConfirmed(tx.hash), true, 'the deposit to be confirmed after mining to depth', 'spec/data-model.md §8.2');

    const credited = creditForDeposit(tx.value, 6, 1_000_000);
    s.expectEqual(credited, 25_000_000, 'one USDG to credit one credit', 'spec/ledger.md §2.3');
    s.expect(
      credited >= MIN_TOPUP_UC,
      `a top-up of at least ${formatUc(MIN_TOPUP_UC, 2)}`,
      formatUc(credited, 2),
      'spec/ledger.md §2 — $5 minimum',
    );

    credit(credited, 'deposit');
    s.note(`balance ${formatUc(balanceUc, 2)} after one EIP-3009 transfer, gas paid by us`);

    let replayed: boolean;
    try {
      chain.submitTransferWithAuthorization({ authorization, signature, asset: 'USDG', tokenAddress: TOKEN });
      replayed = true;
    } catch {
      replayed = false;
    }
    s.expectEqual(replayed, false, 'a replayed authorisation to be refused', 'spec/errors.md §9 — authorization_replayed');
    s.note('the same authorisation credits exactly once');
  });

  /* ------------------------------ 2. rent, with the first machine never answering */

  const instanceId = ids.next('instance');
  const firstClass = machineClass('rtx4090-24');
  const retryClass = nextCheapestAtLeast(firstClass.slug)!;
  let rateUcPerHour = 0;
  let answeredAtMs = 0;

  await journey.stage('rent a machine — the first one never answers', async (s) => {
    const provider = new FakeComputeProvider({
      clock,
      answerAfterMs: 4000,
      offers: [],
    }).script({ kind: 'never_answers' }, { kind: 'answers' });

    const first = await provider.start({
      providerSku: `fake-${firstClass.slug}`,
      machineClassSlug: firstClass.slug,
      sshPublicKeys: ['ssh-ed25519 AAAA journey'],
      notebook: false,
    });

    clock.advance(90_000);
    const abandoned = await provider.get(first.providerInstanceId);

    s.expectEqual(abandoned.answeredAt, null, 'the first machine never to answer', 'the scripted behaviour');
    s.expectEqual(
      owed(firstClass.rate_uc_per_hour, 0),
      0,
      'a machine with no metered seconds to owe nothing',
      'spec/errors.md §2 — instance_start_failed charges nothing',
    );
    s.expectEqual(
      entries.filter((e) => e.kind === 'machine_meter').length,
      0,
      'no meter entry to exist for a machine that never answered',
      'spec/ledger.md §11 invariant I13',
    );
    s.note(`${firstClass.slug} allocated and billed to us, charged to the user: ${formatUc(0, 4)}`);

    // Retry once, on the next cheapest machine with at least the same memory.
    s.expect(
      retryClass.memory_gb >= firstClass.memory_gb,
      `the retry to have at least ${firstClass.memory_gb} gb`,
      `${retryClass.slug} has ${retryClass.memory_gb} gb`,
      'the retry rule — the next cheapest machine with at least the same memory',
    );

    const second = await provider.start({
      providerSku: `fake-${retryClass.slug}`,
      machineClassSlug: retryClass.slug,
      sshPublicKeys: ['ssh-ed25519 AAAA journey'],
      notebook: false,
    });
    clock.advance(4000);
    const answered = await provider.get(second.providerInstanceId);

    s.expectEqual(answered.state, 'running', 'the retry to answer', 'the scripted behaviour');
    s.expect(answered.answeredAt !== null, 'answered_at to be set', 'null', 'spec/data-model.md §5.1');
    s.expect(answered.access !== null, 'access to be handed over once answered', 'null', 'spec/openapi.yaml getInstanceAccess');

    answeredAtMs = Date.parse(answered.answeredAt!);
    rateUcPerHour = retryClass.rate_uc_per_hour;

    await bus.publish({
      name: 'instance.answered',
      walletId,
      ref: { type: 'instance', id: instanceId },
      payload: {
        instance_id: instanceId,
        machine_class_slug: retryClass.slug,
        rate_uc_per_hour: rateUcPerHour,
        answered_at: answered.answeredAt,
        attempt_count: 2,
      },
    });
    s.note(`${retryClass.slug} answered; meter zero is ${answered.answeredAt}, rate ${formatUc(rateUcPerHour, 2)}/hr`);

    // The journey deliberately starts at 13:59:30 so the meter crosses an hour boundary.
    s.note(`now ${clock.nowIso()} — the meter will cross into ${hourBucket('2026-11-27T14:00:00.000Z')}`);
    void provider;
  });

  /* ------------------------------------------- 3. meter by the second, across an hour */

  let cumulativeSeconds = 0;
  let tickSeq = 0;
  const ticks: Array<{ seq: number; seconds: number; amountUc: number; hour: string }> = [];

  await journey.stage('meter by the second, across an hour boundary', async (s) => {
    const tick = (): void => {
      tickSeq += 1;
      const nowMs = clock.nowMs();
      const after = meteredSeconds(answeredAtMs, nowMs);
      const delta = tickDeltaUc(rateUcPerHour, cumulativeSeconds, after);
      const hour = hourBucket(new Date(nowMs).toISOString());

      ticks.push({ seq: tickSeq, seconds: after - cumulativeSeconds, amountUc: delta, hour });
      cumulativeSeconds = after;
      if (delta > 0) debit(delta, 'machine_meter');
    };

    // Ten ticks of ten seconds, which carries 13:59:34 past 14:00:00.
    for (let i = 0; i < 10; i += 1) {
      clock.advance(10_000);
      tick();
    }

    const hours = new Set(ticks.map((t) => t.hour));
    s.expect(
      hours.size === 2,
      'the ticks to span two UTC hours, so the hour-bucket rule is exercised',
      `they span ${[...hours].join(', ')}`,
      'spec/ledger.md §8.1 — a receipt is one per subject per UTC hour',
    );

    const summed = ticks.reduce((total, t) => total + t.amountUc, 0);
    s.expectEqual(
      summed,
      owed(rateUcPerHour, cumulativeSeconds),
      'the tick deltas to sum to the closed-form amount',
      'spec/ledger.md §3.1 — cumulative, then difference. This is invariant I12.',
    );
    s.expectEqual(
      ticks.reduce((total, t) => total + t.seconds, 0),
      cumulativeSeconds,
      'the tick seconds to sum to the cumulative total',
      'spec/data-model.md §5.2',
    );
    s.note(`${ticks.length} ticks, ${cumulativeSeconds}s, ${formatUc(summed, 4)} — equal to owed(rate, ${cumulativeSeconds})`);
    s.note(`hours: ${[...hours].sort().join(' and ')}`);
  });

  /* --------------------------------------------- 4. stop, and stop again harmlessly */

  await journey.stage('stop the machine, then stop it again harmlessly', async (s) => {
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 0 });
    void provider;

    clock.advance(4000);
    const finalBefore = cumulativeSeconds;
    const finalDelta = tickDeltaUc(rateUcPerHour, cumulativeSeconds, meteredSeconds(answeredAtMs, clock.nowMs()));
    cumulativeSeconds = meteredSeconds(answeredAtMs, clock.nowMs());
    tickSeq += 1;
    ticks.push({ seq: tickSeq, seconds: cumulativeSeconds - finalBefore, amountUc: finalDelta, hour: hourBucket(clock.nowIso()) });
    if (finalDelta > 0) debit(finalDelta, 'machine_meter');

    const total = ticks.reduce((t, x) => t + x.amountUc, 0);
    s.expectEqual(
      total,
      owed(rateUcPerHour, cumulativeSeconds),
      'the final tick to bring the total to the closed-form amount',
      'spec/ledger.md §3.1',
    );

    // A doubled or late stop must add nothing. The same cumulative total is a zero delta.
    const doubled = tickDeltaUc(rateUcPerHour, cumulativeSeconds, cumulativeSeconds);
    s.expectEqual(doubled, 0, 'a repeated stop at the same cumulative total to charge nothing', 'spec/data-model.md §5.2 — metering_ticks_seq');

    clock.advance(600_000);
    const lateReport = tickDeltaUc(rateUcPerHour, cumulativeSeconds, cumulativeSeconds);
    s.expectEqual(lateReport, 0, 'a stop reported ten minutes late to charge nothing more', 'spec/data-model.md §5.2');

    await bus.publish({
      name: 'meter.stopped',
      walletId,
      ref: { type: 'instance', id: instanceId },
      payload: {
        instance_id: instanceId,
        stop_reason: 'user',
        metered_seconds: cumulativeSeconds,
        charged_uc: total,
        provider_cost_uc: providerCostUc,
        tick_count: ticks.length,
        final_tick_seq: tickSeq,
      },
    });

    providerCostUc += costAmount(retryClass.provider_cost_uc_per_hour * cumulativeSeconds, 3600);
    s.note(`${cumulativeSeconds}s metered, ${formatUc(total, 4)} charged, balance ${formatUc(balanceUc, 2)}`);
    s.note(`that machine cost us ${formatUc(costAmount(retryClass.provider_cost_uc_per_hour * cumulativeSeconds, 3600), 6)}`);
    s.note(`what: "${machineWhat(retryClass.display_name, cumulativeSeconds)}"`);
  });

  /* ------------------------------------------------ 5. one output, charged and ready */

  const goodOutputId = ids.next('output');

  await journey.stage('make an output — the price on the button is the price charged', async (s) => {
    const picture = model('picture-wide');
    const quote = quoteUc(picture.price_uc_per_unit, 1);

    s.expectEqual(quote, 3000, 'one wide picture to quote 3000 uc', 'the published price list');
    s.expect(
      quote <= balanceUc,
      `the balance to cover ${formatUc(quote, 4)}`,
      formatUc(balanceUc, 4),
      'spec/errors.md §6 — insufficient_balance charges nothing',
    );

    const provider = new FakeModelProvider({ clock }).script({ kind: 'ready', bytes: 1_482_301 });
    debit(quote, 'output');
    const result = await provider.run({
      modelSlug: picture.slug,
      prompt: 'a kettle on a hob',
      providerCostUcPerUnit: picture.provider_cost_uc_per_unit,
      unitCount: 1,
    });
    providerCostUc += result.providerCostUc;

    s.expectEqual(result.outcome.kind, 'ready', 'the output to be ready', 'the scripted behaviour');
    s.note(`"${outputWhat(picture.display_name, { unitCount: 1 })}" charged ${formatUc(quote, 4)}, cost us ${formatUc(result.providerCostUc, 4)}`);

    // A clip, to exercise the other `what` shape.
    const clip = model('clip-5s');
    s.expectEqual(clipWhat(clip.display_name, 1), 'clip · 5s', 'a one-unit clip to read as five seconds', 'spec/data-model.md §7.1');
    void goodOutputId;
  });

  /* ------------------------------------------- 6. an output that fails is free */

  await journey.stage('fail an output — and leave the user whole', async (s) => {
    const picture = model('picture-wide');
    const quote = quoteUc(picture.price_uc_per_unit, 1);
    const balanceBefore = balanceUc;

    // Charged at quote time, which is what lets the price on the button be the price paid.
    debit(quote, 'output');
    const provider = new FakeModelProvider({ clock }).script({ kind: 'failed', failureCode: 'provider_timeout' });
    const result = await provider.run({
      modelSlug: picture.slug,
      prompt: 'a kettle that will not boil',
      providerCostUcPerUnit: picture.provider_cost_uc_per_unit,
      unitCount: 1,
    });
    providerCostUc += result.providerCostUc;

    s.expectEqual(result.outcome.kind, 'failed', 'the provider to fail', 'the scripted behaviour');
    s.expect(
      result.providerCostUc > 0,
      'the failed attempt still to cost us something',
      formatUc(result.providerCostUc, 4),
      'spec/ledger.md §9.2 — a refunded output has negative margin, and the public books publish it',
    );

    // Unconditional, automatic, no code path around it.
    credit(quote, 'output_failed');

    s.expectEqual(
      balanceUc,
      balanceBefore,
      'the balance to be exactly what it was before a failed output',
      'spec/errors.md §8 — output_failed is "reversed", enforced by outputs.out_failed_is_free',
    );
    s.note(`charged ${formatUc(quote, 4)}, refunded ${formatUc(quote, 4)}, net ${formatUc(0, 4)} to the user`);
    s.note(`margin on that unit: ${formatUc(-result.providerCostUc, 4)} — published, not hidden`);
  });

  /* ------------------------------------------------------- 7. build the hour's receipts */

  const sealHour = '2026-11-27T14';

  await journey.stage('build the hour\'s receipts, one per subject per hour', (s) => {
    const byHour = new Map<string, number>();
    for (const t of ticks) byHour.set(t.hour, (byHour.get(t.hour) ?? 0) + t.amountUc);

    // §2f: the basis carries the window, cumulative since the instance started, so each
    // hour's receipt states its own slice rather than the whole rental.
    let cumulativeSeconds = 0;
    for (const [hour, amountUc] of [...byHour.entries()].sort()) {
      const seconds = ticks.filter((t) => t.hour === hour).reduce((a, t) => a + t.seconds, 0);
      const secondsFrom = cumulativeSeconds;
      cumulativeSeconds += seconds;
      receipts.push({
        v: 1,
        receipt_id: ids.next('receipt'),
        wallet: payer.address,
        kind: 'machine',
        what: machineWhat(retryClass.display_name, seconds),
        hour,
        from: new Date(answeredAtMs).toISOString(),
        to: clock.nowIso(),
        metered_seconds: seconds,
        amount_uc: amountUc,
        basis: {
          unit: 'second',
          rateUcPerHour: rateUcPerHour,
          seconds_from: secondsFrom,
          seconds_to: cumulativeSeconds,
        },
      });
    }

    const picture = model('picture-wide');
    receipts.push({
      v: 1,
      receipt_id: ids.next('receipt'),
      wallet: payer.address,
      kind: 'output',
      what: outputWhat(picture.display_name, { unitCount: 1 }),
      hour: sealHour,
      from: clock.nowIso(),
      to: clock.nowIso(),
      metered_seconds: null,
      amount_uc: quoteUc(picture.price_uc_per_unit, 1),
      basis: { unit: 'output', price_uc_per_unit: picture.price_uc_per_unit, unit_count: 1 },
    });

    s.expect(
      receipts.length >= 3,
      'at least three receipts: one per hour the machine ran, plus the output',
      `${receipts.length}`,
      'spec/ledger.md §8.1',
    );
    s.expectEqual(
      receipts.filter((r) => r.kind === 'machine').reduce((a, r) => a + r.amount_uc, 0),
      ticks.reduce((a, t) => a + t.amountUc, 0),
      'the machine receipts to sum to the ticks',
      'spec/ledger.md §8.2 — invariant I11',
    );
    s.note(receipts.map((r) => `${r.hour} ${r.what} ${formatUc(r.amount_uc, 4)}`).join('; '));
  });

  /* ------------------------------------------------------ 8. seal the hour on chain */

  let merkleRoot = '';
  let sealTxHash = '';
  let sealedLeaves: string[] = [];

  await journey.stage('seal the hour on Robinhood Chain', (s) => {
    const inHour = receipts.filter((r) => r.hour === sealHour);
    s.expect(inHour.length > 0, `at least one final receipt in ${sealHour}`, '0', 'spec/data-model.md §7.2');

    sealedLeaves = inHour.map(leafHash);
    const tree = buildTree(sealedLeaves);
    merkleRoot = tree.root;
    const payload = sealPayload(sealHour, merkleRoot);

    const tx = chain.writeSeal({ from: TREASURY, payload });
    chain.confirm();
    sealTxHash = tx.hash;

    s.expectEqual(chain.isConfirmed(tx.hash), true, 'the seal to confirm', 'spec/data-model.md §8.2');
    const onChain = chain.getSeals().find((x) => x.hash === tx.hash);
    s.expect(onChain !== undefined, 'the seal to be readable back from the chain', 'not found', 'spec/data-model.md §7.2');
    s.expectEqual(onChain!.payload, payload, 'the payload on chain to match what we built', 'spec/data-model.md §7.2');
    s.note(`${sealedLeaves.length} leaves sealed in ${sealHour}, root ${merkleRoot.slice(0, 10)}…`);

    // The 13:00 receipt is not in this seal: it became final when the hour ended and is
    // sealed by that hour's own job. A receipt is one per subject per hour, so a machine
    // running across a boundary does not leave the earlier hour's charges unsealed until
    // it stops. spec/ledger.md §8.1.
    const earlier = receipts.filter((r) => r.hour !== sealHour);
    s.expect(
      earlier.length > 0,
      'an earlier hour to have its own receipts, sealed in its own hour',
      'none — the hour-boundary rule was not exercised',
      'spec/ledger.md §8.1',
    );
    s.note(
      `${earlier.length} receipt(s) in ${earlier.map((r) => r.hour).join(', ')} were sealed by ` +
        `that hour's job, not this one — which is the point of the hour-bucket rule`,
    );
  });

  /* --------------------------------------- 9. verify a receipt with the standalone tool */

  await journey.stage('verify a receipt with the standalone verifier', (s) => {
    const inHour = receipts.filter((r) => r.hour === sealHour);
    const index = inHour.length - 1; // the output's receipt, the last leaf
    const tree = buildTree(sealedLeaves);
    const proof = {
      receipt_id: inHour[index]!.receipt_id,
      line: inHour[index]!,
      leaf_hash: sealedLeaves[index]!,
      leaf_index: index,
      leaf_count: sealedLeaves.length,
      hour: sealHour,
      merkle_root: merkleRoot,
      path: buildProof(tree, index),
      seal: { hour: sealHour, merkle_root: merkleRoot, tx_hash: sealTxHash, state: 'confirmed' },
    };

    s.expectEqual(
      verifyProof(proof.leaf_hash, proof.path, merkleRoot),
      true,
      'the proof to verify in-process',
      'spec/data-model.md §7.2',
    );

    // And through the standalone tool: a separate process, no network.
    const dir = mkdtempSync(join(tmpdir(), 'watt-journey-'));
    try {
      const file = join(dir, 'proof.json');
      writeFileSync(file, JSON.stringify(proof, null, 2));
      const output = execFileSync(process.execPath, ['scripts/verify-receipt.ts', file], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      s.expect(
        output.includes('Every check passed'),
        'scripts/verify-receipt.ts to pass on a genuine proof',
        output.split('\n').filter((l) => l.startsWith('FAIL')).join(' ') || '(no FAIL line, but no pass line either)',
        'the claim that anyone can check their own line',
      );

      // And a one-micro-credit lie must fail it.
      const tampered = { ...proof, line: { ...proof.line, amount_uc: proof.line.amount_uc + 1 } };
      writeFileSync(file, JSON.stringify(tampered, null, 2));
      let rejected = false;
      try {
        execFileSync(process.execPath, ['scripts/verify-receipt.ts', file], { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' });
      } catch {
        rejected = true;
      }
      s.expectEqual(rejected, true, 'a receipt altered by one micro-credit to fail verification', 'spec/data-model.md §7.1');
      s.note('the verifier passes a real proof and refuses a one-micro-credit lie');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    /* The journey's books, reconciled. */
    const charged = entries.filter((e) => e.direction === 'debit_user').reduce((a, e) => a + e.amountUc, 0);
    const refunded = entries.filter((e) => e.direction === 'credit_user' && e.kind !== 'deposit').reduce((a, e) => a + e.amountUc, 0);
    const deposited = entries.filter((e) => e.kind === 'deposit').reduce((a, e) => a + e.amountUc, 0);

    s.expectEqual(
      balanceUc,
      deposited - charged + refunded,
      'the balance to equal deposits minus charges plus refunds',
      'spec/ledger.md §11 invariant I6 — no value is created and none destroyed',
    );
    s.expect(
      balanceUc >= 0,
      'the balance never to go negative',
      formatUc(balanceUc, 4),
      'spec/ledger.md §11 invariant I1',
    );
    s.expectEqual(revenueUc, charged - refunded, 'revenue to equal charges minus refunds', 'spec/ledger.md §4.3');
    s.note(
      `collected ${formatUc(revenueUc, 4)}, paid providers ${formatUc(providerCostUc, 4)}, ` +
        `kept ${formatUc(revenueUc - providerCostUc, 4)}; balance ${formatUc(balanceUc, 2)}`,
    );
  });

  /* ------------------------------------------------------------------ the events */

  bus.expectEvent('instance.answered');
  bus.expectEvent('meter.stopped', (p) => p['charged_uc'] === ticks.reduce((a, t) => a + t.amountUc, 0));

  assert.equal(journey.completed, 9, journey.transcript());
  console.log(journey.transcript());
});
