/**
 * The adapters against a real PostgreSQL 16.
 *
 * The in-memory doubles in `testing/stores.ts` enforce every unique index and CHECK by
 * name, which keeps the handler tests faithful about behaviour. They cannot show that
 * the SQL exists, that the columns are spelled as the schema spells them, or that a
 * `bigint` arrives as an integer and not the string `'525'` (`'100' + 25` is
 * `'10025'`). This file checks those.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { USDG_DOMAIN_NAME } from '#harness/chain';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Pool, withDatabase } from '../../db/pool.ts';
import { CHAIN_ID } from '../../chain/constants.ts';
import { UniqueViolation } from '../ports.ts';
import { settlementScreener } from './context.ts';
import { DenylistProvider, ScriptedSanctionsProvider } from '../../safety/sanctions/stub-provider.ts';
import { InMemoryIncidentStore } from '../../safety/incidents.ts';
import {
  pgDepositStore,
  pgPayoutStore,
  pgReceiptStore,
  pgSealStore,
  pgTopupIntentStore,
} from './stores.ts';

const BASE_URL = process.env['DATABASE_URL'] ?? '';
const skip = BASE_URL === '' ? 'DATABASE_URL is not set' : false;
const dbName = `watt_pg_stores_${process.pid}`;

let admin: Pool;
let db: Pool;
const WALLET = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC';

before(async () => {
  if (skip) return;
  admin = Pool.fromUrl(BASE_URL, { max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  db = Pool.fromUrl(withDatabase(BASE_URL, dbName), { max: 2 });
  // The schema the document defines, not the migration. `scripts/check-schema.ts`
  // extracts the DDL from `spec/data-model.md`, which is what these adapters are written
  // against. The migration is a second rendering of the same document, and testing
  // against it could pass an adapter that disagrees with the contract.
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  await db.query(
    execFileSync(process.execPath, ['scripts/check-schema.ts', '--print'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
  );
  await db.query(
    `INSERT INTO wallets (id, address, chain_id, status, kind, first_seen_at, created_at)
     VALUES ($1, $2, $3, 'active', 'user', now(), now())`,
    [WALLET, '0x' + '1'.repeat(40), CHAIN_ID],
  );
});

after(async () => {
  if (skip) return;
  await db?.end();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally {
    await admin.end();
  }
});

const iso = (h: number, m = 0) =>
  `2026-11-27T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

function deposit(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    walletId: WALLET,
    intentId: null,
    asset: 'USDG' as const,
    assetAmount: '25000000',
    assetDecimals: 6,
    creditedUc: 25_000_000,
    rateUcPerWholeUnit: 1_000_000,
    rateSource: 'fixed:usdg',
    rateAt: iso(14),
    method: 'eip3009' as const,
    chainId: CHAIN_ID,
    txHash: `0x${id.replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64)}`,
    logIndex: 0,
    blockNumber: 100,
    confirmations: 0,
    authorizer: '0x' + '1'.repeat(40),
    authorizationNonce: '0x' + '2'.repeat(64),
    state: 'detected' as const,
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt: iso(14),
    confirmedAt: null,
    creditedAt: null,
    ...over,
  };
}

function payout(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    walletId: WALLET,
    asset: 'USDG' as const,
    amountUc: 10_000_000,
    networkFeeUc: 0,
    netUc: 10_000_000,
    assetAmount: '10000000',
    assetDecimals: 6,
    rateUcPerWholeUnit: 1_000_000,
    rateAt: iso(15),
    destinationAddress: '0x' + '1'.repeat(40),
    state: 'requested' as const,
    blockedReason: null,
    chainId: CHAIN_ID,
    txHash: null,
    blockNumber: null,
    confirmations: 0,
    holdId: null,
    ledgerEntryId: null,
    receiptId: null,
    requestedAt: iso(15),
    submittedAt: null,
    confirmedAt: null,
    failedAt: null,
    ...over,
  };
}

describe('the deposit adapter', { skip }, () => {
  test('round-trips a row, with money as an integer and not a string', async () => {
    const store = pgDepositStore(db);
    const inserted = await store.insert(deposit('dep_a'));
    assert.equal(inserted.creditedUc, 25_000_000);
    // `pg` returns `int8` as characters by default, and `'25000000' + 1` is
    // `'250000001'`. `installTypeParsers` prevents that.
    assert.equal(typeof inserted.creditedUc, 'number');
    assert.equal(inserted.creditedUc + 1, 25_000_001);

    const read = await store.findById('dep_a');
    assert.deepEqual(read, inserted, 'what comes back out is what went in');
  });

  test('finds by authorisation whatever case the address arrives in', async () => {
    // `deposits_authorization` is the replay guard, and an address that arrives
    // checksummed has to find the row a lowercased one wrote.
    const store = pgDepositStore(db);
    await store.insert(
      deposit('dep_case', {
        txHash: '0x' + '7'.repeat(64),
        authorizer: '0x' + 'ab'.repeat(20),
        authorizationNonce: '0x' + 'cd'.repeat(32),
      }),
    );
    const found = await store.findByAuthorization('0x' + 'AB'.repeat(20), '0x' + 'CD'.repeat(32));
    assert.equal(found?.id, 'dep_case');
  });

  test('a repeated log is a UniqueViolation naming deposits_log', async () => {
    // Named, because the handler branches on the name: `deposits_log` means the same
    // transfer arrived twice and can be answered with the existing deposit.
    const store = pgDepositStore(db);
    const tx = '0x' + 'e'.repeat(64);
    await store.insert(deposit('dep_log1', { txHash: tx, authorizationNonce: null, authorizer: null }));
    await assert.rejects(
      store.insert(deposit('dep_log2', { txHash: tx, authorizationNonce: null, authorizer: null })),
      (error: unknown) => {
        assert.ok(error instanceof UniqueViolation);
        assert.equal(error.constraint, 'deposits_log');
        return true;
      },
    );
  });

  test('listShallowCredited includes a credited deposit with no transaction at all', async () => {
    // `assertFinalityClearsPayout` depends on this: a credited deposit with no
    // transaction can never establish finality, so it must always appear in this list
    // and never be read as settled because `confirmations` happens to be 0.
    const store = pgDepositStore(db);
    await store.insert(
      deposit('dep_notx', {
        txHash: null,
        logIndex: null,
        authorizer: null,
        authorizationNonce: null,
        state: 'credited',
        creditedAt: iso(14),
      }),
    );
    const shallow = await store.listShallowCredited(WALLET, 12);
    assert.ok(shallow.some((d) => d.id === 'dep_notx'));
  });

  test('creditedAssets asks the database rather than scanning a page', async () => {
    // "Payouts return the asset that paid in" has to hold for a wallet whose one ETH
    // deposit is a thousand USDG top-ups ago, which a paged scan would get wrong.
    const store = pgDepositStore(db);
    await store.insert(
      deposit('dep_eth', {
        asset: 'ETH',
        assetDecimals: 18,
        assetAmount: '1000000000000000',
        rateSource: 'oracle:eth',
        txHash: '0x' + 'f'.repeat(64),
        authorizer: null,
        authorizationNonce: null,
        method: 'transfer',
        state: 'credited',
        creditedAt: iso(14),
      }),
    );
    assert.deepEqual(await store.creditedAssets(WALLET), ['ETH', 'USDG']);
  });

  test('a patch for a field with no column is refused, not ignored', async () => {
    // An ignored patch key is a write that silently did not happen. On a state machine
    // driven by `update`, a deposit would stay `detected` while every caller believed
    // it advanced.
    const store = pgDepositStore(db);
    await assert.rejects(
      store.update('dep_a', { walletId: 'wal_other' }),
      /no column for the patched field/,
    );
  });
});

describe('the payout adapter', { skip }, () => {
  test('one in flight per wallet, enforced by the index and not by the query', async () => {
    const store = pgPayoutStore(db);
    await store.insert(payout('pay_a'));
    assert.equal((await store.findInFlight(WALLET))?.id, 'pay_a');
    await assert.rejects(store.insert(payout('pay_b')), (error: unknown) => {
      assert.ok(error instanceof UniqueViolation);
      assert.equal(error.constraint, 'payouts_one_in_flight');
      return true;
    });
  });

  test('net_uc is computed and cannot be written, so it cannot disagree', async () => {
    // `GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED`. The adapter leaves it
    // out of the INSERT, and this asserts that the database enforces it: the amount the
    // user reads as what arrived cannot be written independently of the two it derives
    // from.
    await assert.rejects(
      db.query(
        `INSERT INTO payouts (id, wallet_id, asset, amount_uc, network_fee_uc, net_uc,
                              asset_amount, asset_decimals, rate_uc_per_whole_unit,
                              rate_at, destination_address, chain_id, requested_at)
         VALUES ('pay_gen', $1, 'USDG', 1000, 0, 999, '1000', 6, 1000000, now(), $2,
                 $3, now())`,
        [WALLET, '0x' + '1'.repeat(40), CHAIN_ID],
      ),
      /non-DEFAULT value into column "net_uc"/,
    );
  });

  test('a payout that nets to zero does not exist, by constraint', async () => {
    // §9.1's refusal is at the request edge. `pay_net_positive` enforces it in the
    // schema as well: even a direct INSERT cannot create a payout with nothing to send.
    await assert.rejects(
      db.query(
        `INSERT INTO payouts (id, wallet_id, asset, amount_uc, network_fee_uc,
                              asset_amount, asset_decimals, rate_uc_per_whole_unit,
                              rate_at, destination_address, chain_id, requested_at)
         VALUES ('pay_zero', $1, 'USDG', 5000, 5000, '0', 6, 1000000, now(), $2, $3, now())`,
        [WALLET, '0x' + '1'.repeat(40), CHAIN_ID],
      ),
      /pay_net_positive/,
    );
  });

  test('a confirmed payout is no longer in flight, so the next one can be made', async () => {
    const store = pgPayoutStore(db);
    await store.update('pay_a', { state: 'confirmed', confirmedAt: iso(16) });
    assert.equal(await store.findInFlight(WALLET), null);
    const next = await store.insert(payout('pay_c'));
    assert.equal(next.state, 'requested');
  });
});

describe('the receipt and seal adapters', { skip }, () => {
  const line = (id: string) => ({
    v: 1,
    receipt_id: id,
    wallet: '0x' + '1'.repeat(40),
    kind: 'machine',
    what: 'rtx 4090 · 9s',
    hour: '2026-11-27T14',
    from: iso(14, 2),
    to: iso(14, 3),
    metered_seconds: 9,
    amount_uc: 525,
    basis: { rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 9, unit: 'second' },
  });

  async function seedReceipt(id: string, over: Record<string, unknown> = {}) {
    await db.query(
      `INSERT INTO receipts (id, wallet_id, kind, ref_type, ref_id, hour, amount_uc,
                             provider_cost_uc, entry_count, direction, state, line,
                             leaf_hash, opened_at, finalized_at)
       VALUES ($1,$2,'machine','instance','ins_1',$3,525,300,1,'debit_user',$4,$5,$6,$7,$8)`,
      [
        id,
        WALLET,
        (over['hour'] as string) ?? '2026-11-27T14',
        (over['state'] as string) ?? 'final',
        JSON.stringify(line(id)),
        '0x' + 'b'.repeat(64),
        iso(14, 2),
        iso(14, 3),
      ],
    );
  }

  test('listSealableAt returns the backlog, not just the hour, in leaf order', async () => {
    // A receipt that finalised just after 14:00's root went on chain cannot join that
    // root, so it joins 15:00's. Sealing only `hour = :hour` would leave it `final`
    // with `seal_hour` null and its proof answering `seal_not_written` permanently.
    await seedReceipt('rcp_h13', { hour: '2026-11-27T13' });
    await seedReceipt('rcp_h14', { hour: '2026-11-27T14' });
    await seedReceipt('rcp_h15', { hour: '2026-11-27T15' });

    const sealable = await pgReceiptStore(db).listSealableAt('2026-11-27T14');
    assert.deepEqual(sealable.map((r) => r.id).sort(), ['rcp_h13', 'rcp_h14']);
    assert.ok(sealable.every((r) => r.state === 'final' && r.sealHour === null));
  });

  test('the stored line comes back as it was written, key order and all', async () => {
    // `line` is what gets hashed. `jsonb` does not preserve key order, so
    // `canonicalJson` imposes §7.1's fixed order at hashing time.
    const row = await pgReceiptStore(db).findById('rcp_h14');
    assert.equal(row?.line.what, 'rtx 4090 · 9s');
    assert.equal(row?.line.amount_uc, 525);
    assert.equal(row?.line.basis?.['rate_uc_per_hour'], 210_000);
  });

  test('a seal assigns leaves, marks its receipts, and un-marks them on a reorg', async () => {
    const receipts = pgReceiptStore(db);
    const seals = pgSealStore(db);
    const root = '0x' + 'c'.repeat(64);
    await seals.insert({
      hour: '2026-11-27T14',
      merkleRoot: root,
      leafCount: 2,
      payload: `watt:receipts:v1:2026-11-27T14:${root}`,
      state: 'pending',
      txHash: null,
      blockNumber: null,
      confirmations: 0,
      submittedAt: null,
      confirmedAt: null,
      supersededBy: null,
    });
    await receipts.assignLeaves('2026-11-27T14', [
      { id: 'rcp_h13', leafIndex: 0 },
      { id: 'rcp_h14', leafIndex: 1 },
    ]);
    await receipts.markSealed('2026-11-27T14', iso(15));

    const sealed = await receipts.listBySealHour('2026-11-27T14');
    assert.deepEqual(sealed.map((r) => r.leafIndex), [0, 1], 'ordered by leaf_index');
    assert.ok(sealed.every((r) => r.state === 'sealed'));

    // Reorged out: the claim is withdrawn, the leaves are kept. The root is a function
    // of immutable receipts, so the same one is resubmitted, and reassigning leaves
    // would change every proof needlessly.
    await receipts.unmarkSealed('2026-11-27T14');
    const after = await receipts.listBySealHour('2026-11-27T14');
    assert.ok(after.every((r) => r.state === 'final' && r.sealedAt === null));
    assert.deepEqual(after.map((r) => r.leafIndex), [0, 1], 'leaves survive the reorg');
  });

  test('a confirmed seal stays in the watch while its block is shallow', async () => {
    // Dropping a root from the watch at confirmation would let a reorged seal leave its
    // receipts saying `sealed` with nothing to detect it.
    const seals = pgSealStore(db);
    await seals.update('2026-11-27T14', {
      state: 'confirmed',
      blockNumber: 500,
      confirmations: 12,
      confirmedAt: iso(15),
    });
    assert.equal((await seals.listPending({ reorgWatchFromBlock: 450 })).length, 1);
    assert.equal((await seals.listPending({ reorgWatchFromBlock: 600 })).length, 0);
  });
});

describe('the topup intent adapter', { skip }, () => {
  function intent(id: string, over: Record<string, unknown> = {}) {
    return {
      id,
      walletId: WALLET,
      asset: 'USDG' as const,
      requestedUc: 25_000_000,
      assetAmount: '25000000',
      assetDecimals: 6,
      toSign: {
        /* `Global Dollar`, not `USDG`: the symbol is not the EIP-712 domain name. This
         * fixture only round-trips a row, but it uses the correct constant so it is safe
         * to copy. See `src/chain/domain.test.ts`. */
        domain: { name: USDG_DOMAIN_NAME, version: '1', chainId: CHAIN_ID },
        primaryType: 'TransferWithAuthorization',
        message: { value: '25000000' },
      },
      authorizationNonce: `0x${'3'.repeat(64)}`,
      validAfter: iso(14),
      validBefore: iso(15),
      state: 'open' as const,
      depositId: null,
      expiresAt: iso(15),
      createdAt: iso(14),
      ...over,
    };
  }

  test('the typed data comes back verbatim, because the signature covers it', async () => {
    // `to_sign` is what the user's wallet signed. A reconstruction differing in any
    // field hashes to a different digest and verifies against nothing, so this asserts
    // the round trip.
    const store = pgTopupIntentStore(db);
    const inserted = await store.insert(intent('ti_a'));
    const read = await store.findById('ti_a');
    assert.deepEqual(read?.toSign, inserted.toSign);
    assert.equal((read?.toSign['message'] as Record<string, unknown>)['value'], '25000000');
    assert.equal(read?.requestedUc, 25_000_000);
  });

  test('an ETH intent has no requested_uc, and that is not zero', async () => {
    // `ti_usdg_has_uc` requires it for USDG and leaves it unset for ETH, because an ETH
    // top-up is priced when the transfer confirms. `ucOrNull` keeps null distinct from
    // zero on the way out.
    const store = pgTopupIntentStore(db);
    await store.insert(
      intent('ti_eth', {
        asset: 'ETH',
        requestedUc: null,
        assetDecimals: 18,
        assetAmount: '10000000000000000',
        authorizationNonce: null,
      }),
    );
    const read = await store.findById('ti_eth');
    assert.equal(read?.requestedUc, null);
    assert.notEqual(read?.requestedUc, 0);
  });

  test('findOpenForTransfer matches exact base units and nothing else', async () => {
    // An ETH transfer has no authorisation to look up, so it is attributed by
    // `(wallet, asset, amount)` alone. A transfer one wei off must not land on an intent
    // that asked for another amount.
    const store = pgTopupIntentStore(db);
    const now = iso(14, 30);
    const found = await store.findOpenForTransfer({
      walletId: WALLET,
      asset: 'ETH',
      assetAmount: '10000000000000000',
      nowIso: now,
    });
    assert.equal(found?.id, 'ti_eth');

    const offByOne = await store.findOpenForTransfer({
      walletId: WALLET,
      asset: 'ETH',
      assetAmount: '10000000000000001',
      nowIso: now,
    });
    assert.equal(offByOne, null, 'one wei off is a different transfer');
  });

  test('an intent already spoken for is not a match', async () => {
    // One intent funds one deposit. Attributing a second transfer of the same amount to
    // an intent that already settled one would overwrite that deposit.
    const store = pgTopupIntentStore(db);
    await store.update('ti_eth', { state: 'settled', depositId: 'dep_a' });
    const found = await store.findOpenForTransfer({
      walletId: WALLET,
      asset: 'ETH',
      assetAmount: '10000000000000000',
      nowIso: iso(14, 30),
    });
    assert.equal(found, null);
  });

  test('an expired intent is not a match either', async () => {
    const store = pgTopupIntentStore(db);
    const found = await store.findOpenForTransfer({
      walletId: WALLET,
      asset: 'USDG',
      assetAmount: '25000000',
      nowIso: iso(16), // past ti_a's expires_at
    });
    assert.equal(found, null);
  });

  test('the $5–$1,000 band is a constraint, not only a request check', async () => {
    // `ti_range`. The API refuses it first with its own code; the constraint enforces
    // the band in the schema as well.
    await assert.rejects(
      db.query(
        `INSERT INTO topup_intents (id, wallet_id, asset, requested_uc, asset_amount,
                                    asset_decimals, to_sign, expires_at)
         VALUES ('ti_small', $1, 'USDG', 1000, '1000', 6, '{}'::jsonb, now())`,
        [WALLET],
      ),
      /ti_range/,
    );
  });
});

describe('the screener writes sanctions_status on the real table', { skip }, () => {
  /**
   * End to end: a real screener, a real provider, a real PostgreSQL row, and the
   * determination landing in `wallets.sanctions_status`, the column the ledger reads.
   * Without this write the column stays at its `'unchecked'` default and every check
   * that reads it is ineffective.
   */
  test('a blocked address is screened and the determination is persisted', async () => {
    const provider = new DenylistProvider({
      blocked: ['0x' + '9'.repeat(40)],
      flagged: [],
      listVersion: 'test-1',
      clock: { nowMs: () => Date.parse(iso(14)) },
    });
    const screener = settlementScreener({
      pool: db,
      provider,
      incidents: new InMemoryIncidentStore({ nowMs: () => Date.parse(iso(14)) }),
      clock: { nowMs: () => Date.parse(iso(14)) },
    });

    const before = await db.query('SELECT sanctions_status, sanctions_checked_at FROM wallets WHERE id = $1', [WALLET]);
    assert.equal(before.rows[0]?.['sanctions_status'], 'unchecked', 'the schema default');
    assert.equal(before.rows[0]?.['sanctions_checked_at'], null);

    const outcome = await screener.check('0x' + '9'.repeat(40), 'payout', WALLET);
    assert.equal(outcome.allowed, false, 'a listed address cannot take value out');
    assert.equal(outcome.errorCode, 'wallet_sanctioned');

    // The decision reached the column, not only the screener's return value.
    const after = await db.query('SELECT sanctions_status, sanctions_checked_at FROM wallets WHERE id = $1', [WALLET]);
    assert.equal(after.rows[0]?.['sanctions_status'], 'blocked');
    assert.ok(after.rows[0]?.['sanctions_checked_at'] !== null, 'and when it was taken');
  });

  test('an unchecked outcome is not written, so an outage cannot erase a determination', async () => {
    // `'unchecked'` records a failure to screen, not a finding about the address, and
    // writing it would replace the `blocked` above with the record of a vendor outage.
    // The matrix still refuses the movement (fail-closed) without overwriting what was
    // established.
    const failing = new ScriptedSanctionsProvider({ nowMs: () => Date.parse(iso(15)) });
    failing.fail('vendor 503');
    const screener = settlementScreener({
      pool: db,
      provider: failing,
      incidents: new InMemoryIncidentStore({ nowMs: () => Date.parse(iso(15)) }),
      clock: { nowMs: () => Date.parse(iso(15)) },
    });

    const outcome = await screener.check('0x' + '9'.repeat(40), 'payout', WALLET);
    assert.equal(outcome.allowed, false, 'fail-closed');
    assert.equal(outcome.finding.status, 'unchecked');

    const after = await db.query('SELECT sanctions_status FROM wallets WHERE id = $1', [WALLET]);
    assert.equal(after.rows[0]?.['sanctions_status'], 'blocked', 'the outage did not erase it');
  });
})
