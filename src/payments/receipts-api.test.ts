/**
 * The read side: receipts grouped by subject, a proof, and seals anyone can fetch.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pollDeposits } from '../chain/watcher.ts';
import { machineWhat } from '../receipts/reference.ts';
import { pollSeals, sealHour } from '../receipts/sealing.ts';
import {
  getDepositHandler,
  getReceiptProofHandler,
  receiptView,
  getSealHandler,
  listDepositsHandler,
  listSealsHandler,
} from './receipts-api.ts';
import { settlementHarness, type SettlementHarness } from './testing/harness.ts';
import { createTopupIntentHandler, submitTopupAuthorizationHandler, usdgBaseUnits } from './topups.ts';
import type { TypedData } from '../chain/ports.ts';

function body(result: { value: unknown }): Record<string, unknown> {
  return result.value as Record<string, unknown>;
}

/** Meter one instance across three hours, so it has three receipts under one ref. */
async function threeHourMachine(h: SettlementHarness, walletId: string, instanceId: string) {
  h.ledger.seedBalance(walletId, 5_000_000);
  for (let hour = 0; hour < 3; hour += 1) {
    const at = new Date(Date.parse('2026-11-27T12:00:00.000Z') + hour * 3_600_000).toISOString();
    await h.ledger.charge({
      idempotencyKey: `meter:${instanceId}:${hour}`,
      walletId,
      apiKeyId: null,
      kind: 'machine_meter',
      amountUc: 210_000,
      providerCostUc: 120_000,
      providerId: 'prv_compute',
      costBasis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 3600 },
      providerCostBasis: 'actual',
      ref: { type: 'instance', id: instanceId },
      receiptWhat: machineWhat('rtx 4090', 3600),
      receiptWindow: { from: at, to: at },
      productLine: 'machine',
      source: 'balance',
      bookingId: null,
      occurredAt: at,
    });
    h.receipts.finalizeOpenBefore(
      new Date(Date.parse(at) + 3_600_000).toISOString().slice(0, 13),
      at,
    );
  }
}

/**
 * Reading receipts, through the store.
 *
 * `GET /v1/receipts` and `GET /v1/receipts/{id}` are served by the API layer. What is
 * asserted here is the shape of what is stored: one receipt per subject per hour, and
 * the canonical line that was hashed coming back unchanged. These tests therefore use
 * `ReceiptStore` and `receiptView` directly.
 */
describe('reading receipts', () => {
  test('a three-hour machine is three receipts under one ref_id', async () => {
    // Receipts are one per subject per UTC hour. A 30-hour machine is thirty of them
    // sharing a `ref_id`, and the public meter renders that set as one line, so
    // filtering by `ref_id` has to work.
    const h = settlementHarness({ startIso: '2026-11-27T12:00:00.000Z' });
    const { caller } = h.user({ label: 'reader' });
    await threeHourMachine(h, caller.walletId, 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC');

    const all = await h.ctx.receipts.listForWallet(caller.walletId, { limit: 50 });
    assert.equal(all.length, 3);
    assert.equal(new Set(all.map((r) => r.refId)).size, 1);
    assert.deepEqual(all.map((r) => r.hour).sort(), [
      '2026-11-27T12',
      '2026-11-27T13',
      '2026-11-27T14',
    ]);

    const grouped = await h.ctx.receipts.listForWallet(caller.walletId, {
      limit: 50,
      refId: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    });
    assert.equal(grouped.length, 3);

    const byKind = await h.ctx.receipts.listForWallet(caller.walletId, {
      limit: 50,
      kind: 'output',
    });
    assert.equal(byKind.length, 0);
  });

  test('the view returns the canonical line that was hashed, unchanged', async () => {
    // `line` is what the leaf hash is taken over, so the view must return what was
    // stored and not rebuild it from the columns beside it. A rebuilt line that differs
    // by one field hashes differently and fails against the root on chain.
    const h = settlementHarness({ startIso: '2026-11-27T12:00:00.000Z' });
    const { caller } = h.user({ label: 'liner' });
    await threeHourMachine(h, caller.walletId, 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AD');
    const first = [...h.receipts.rows.values()][0]!;

    const view = receiptView(first);
    const line = view['line'] as Record<string, unknown>;
    assert.equal(line['v'], 1);
    assert.equal(line['what'], 'rtx 4090 · 1h 00m 00s');
    assert.equal(line['wallet'], caller.address);
    assert.equal(line['amount_uc'], 210_000);
    assert.equal(view['leaf_hash'], first.leafHash);
  });
});

describe('the proof endpoint', () => {
  test('returns a proof a reader can check independently', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T12:00:00.000Z' });
    const { caller } = h.user({ label: 'prover' });
    await threeHourMachine(h, caller.walletId, 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AF');

    h.clock.setIso('2026-11-27T13:05:00.000Z');
    await sealHour(h.sealer, '2026-11-27T12');
    h.chain.confirm();
    await pollSeals(h.sealer);

    const receipt = [...h.receipts.rows.values()].find((r) => r.hour === '2026-11-27T12')!;
    const proof = body(await getReceiptProofHandler(h.sealer)(caller, receipt.id));

    assert.equal(proof['receipt_id'], receipt.id);
    assert.equal(proof['hour'], '2026-11-27T12');
    assert.equal(proof['leaf_count'], 1);
    assert.deepEqual(proof['path'], [], 'a one-leaf hour needs no path');
    const seal = proof['seal'] as Record<string, unknown>;
    assert.equal(seal['state'], 'confirmed');
    assert.equal(seal['payload'], `watt:receipts:v1:2026-11-27T12:${proof['merkle_root'] as string}`);
  });
});

describe('deposits', () => {
  test('list and read carry the rate that priced them', async () => {
    const h = settlementHarness();
    const { caller, wallet } = h.user({ label: 'depositor', usdg: usdgBaseUnits(25_000_000) });
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: 25_000_000 },
      { requestId: 'r', idempotencyKey: 'read-deposits-1' },
    );
    const intent = JSON.parse(created.body) as Record<string, unknown>;
    await submitTopupAuthorizationHandler(h.ctx)(
      caller,
      intent['id'] as string,
      { signature: h.chain.sign(wallet, intent['to_sign'] as unknown as TypedData) },
      { requestId: 'r', idempotencyKey: 'read-deposits-sub-1' },
    );
    h.chain.confirm();
    await pollDeposits(h.ctx);

    const page = body(await listDepositsHandler(h.ctx)(caller, { limit: 10 }));
    const data = page['data'] as Array<Record<string, unknown>>;
    assert.equal(data.length, 1);
    assert.equal(data[0]?.['credited_uc'], 25_000_000);
    assert.equal(data[0]?.['rate_uc_per_whole_unit'], 1_000_000);
    assert.equal(data[0]?.['rate_source'], 'fixed:usdg');
    // At or past the frozen depth. `confirm()` mines twelve on top of the block the
    // transaction is already in, so it is thirteen deep by the time it credits.
    assert.ok((data[0]?.['confirmations'] as number) >= 12);

    const one = body(await getDepositHandler(h.ctx)(caller, data[0]?.['id'] as string));
    assert.equal(one['state'], 'credited');
  });
});

describe('seals are public', () => {
  test('listed and read with no caller at all', async () => {
    const h = settlementHarness({ startIso: '2026-11-27T12:00:00.000Z' });
    const { caller } = h.user({ label: 'sealed' });
    await threeHourMachine(h, caller.walletId, 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AG');

    h.clock.setIso('2026-11-27T15:05:00.000Z');
    for (const hour of ['2026-11-27T12', '2026-11-27T13', '2026-11-27T14']) {
      await sealHour(h.sealer, hour);
    }
    h.chain.confirm();
    await pollSeals(h.sealer);

    // No `caller` argument: a seal anyone can check is only useful if anyone can fetch it.
    const page = body(await listSealsHandler(h.sealer)({ limit: 10 }));
    const data = page['data'] as Array<Record<string, unknown>>;
    assert.equal(data.length, 3);
    assert.equal(data[0]?.['hour'], '2026-11-27T14', 'newest first');

    const one = body(await getSealHandler(h.sealer)('2026-11-27T13'));
    assert.equal(one['state'], 'confirmed');
    assert.equal(one['leaf_count'], 1);

    await assert.rejects(getSealHandler(h.sealer)('2026-11-27T01'), (e: { code: string }) => {
      assert.equal(e.code, 'not_found');
      return true;
    });
  });
});
