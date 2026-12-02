/**
 * A deposit reorged out twice, against a real PostgreSQL 16.
 *
 * The sequence is credit → reorg → re-confirm → reorg. `topups.test.ts` covers one
 * reorg taking an unspent credit back, and a reversed credit being credited again when
 * the transaction comes back. This file covers the second time the same deposit is
 * dropped.
 *
 * ## Why this runs against the database and not the in-memory ledger
 *
 * `testing/ledger.ts` replays on the idempotency key alone. The real ledger also compares
 * the request digest (`spec/ledger.md` §6.2: a different digest under a seen key is
 * `idempotency_key_reuse`, and the stored response is not returned). The two therefore
 * fail differently when a caller reuses a key for different work: a silent replay
 * against the stand-in, a thrown 409 in production.
 *
 * So the ledger here is the real one, bound to a throwaway database as `src/api` binds
 * it, while `deposits`, `wallets` and `incidents` stay in the in-memory stores. Every
 * step goes through the watcher functions in `src/chain/watcher.ts`, not the ledger
 * directly, because the keys under test are the ones the watcher builds.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { isWattError } from '../api/errors.ts';
import { CHAIN_ID, CONFIRMATION_DEPTH } from '../chain/constants.ts';
import type { ChainClient, ChainTransactionView } from '../chain/ports.ts';
import {
  advanceDeposit,
  checkForReorg,
  creditKeyFor,
  depositKey,
  ingestTransfer,
  pollReorgs,
  reversalKeyFor,
} from '../chain/watcher.ts';
import type { Pool } from '../ledger/db.ts';
import {
  balanceOf,
  charge,
  creditDeposit,
  debitPayout,
  grant,
  hold,
  refund,
  releaseHold,
  reverseDeposit,
  reversePayout,
} from '../ledger/index.ts';
import { createFixture, skipReason, type Fixture } from '../ledger/testing.ts';
import { settlementHarness, type SettlementHarness } from './testing/harness.ts';
import type { LedgerPort } from './ledger-port.ts';
import type { DepositRow } from './ports.ts';
import type { SettlementContext } from './context.ts';

const skip = skipReason();

const TWENTY_FIVE_DOLLARS = 25_000_000;
const FIVE_DOLLARS = 5_000_000;

/**
 * An hour of clock between steps, because of `spec/data-model.md` §8.1.
 *
 * A receipt is keyed on `(ref_type, ref_id, hour, kind)` and both settlement writes pass
 * `subjectEnded: true`, so a deposit's `deposit` receipt and its `adjustment` receipt are
 * `final` the moment they are written. A second credit or a second reversal of the same
 * deposit inside the same UTC hour lands on a receipt that is already immutable and is
 * refused with a `conflict`. That limitation of the re-credit path is separate from
 * what this file tests, so the clock is stepped to keep the steps in different hours.
 */
const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * The ledger's pool-level functions, bound to a test pool as `LedgerPort`.
 *
 * `src/api` does the same in production (see `ledger-port.ts`). This is used instead of
 * `FakeLedger` so the watcher runs against the real money code, in real transactions,
 * against the real `idempotency_keys` table.
 */
function poolLedger(db: Pool): LedgerPort {
  return {
    charge: (request) => charge(db, request),
    refund: (request) => refund(db, request),
    creditDeposit: (request) => creditDeposit(db, request),
    debitPayout: (request) => debitPayout(db, request),
    grant: (request) => grant(db, request),
    reversePayout: (request) => reversePayout(db, request),
    reverseDeposit: (request) => reverseDeposit(db, request),
    hold: (request) => hold(db, request),
    releaseHold: async (holdId) => {
      await releaseHold(db, { holdId });
    },
    balanceOf: async (walletId) => {
      const snapshot = await balanceOf(db, walletId);
      return {
        walletId,
        balanceUc: snapshot.balanceUc,
        heldUc: snapshot.heldUc,
        refundableUc: snapshot.refundableUc,
        version: snapshot.version,
      };
    },
  };
}

/**
 * A chain whose answer to "is this transaction there" a test sets directly.
 *
 * `ChainStub.reorg()` drops a transaction and cannot put it back, because a re-mined
 * transaction keeps its hash on a real chain while the stub derives one from a counter.
 * `topups.test.ts` overrides the two reads that matter for one hash. This object does
 * the same, because this file drops and re-includes one transaction several times.
 */
type ScriptedChain = {
  client: ChainClient;
  /** Put the transaction on the canonical chain, in this block, at this depth. */
  include(blockNumber: number, confirmations: number): void;
  /** Take it off, as a reorg does: gone, and zero confirmations. */
  drop(): void;
};

function scriptedChain(base: ChainClient, tx: ChainTransactionView): ScriptedChain {
  let present = true;
  let blockNumber = tx.blockNumber;
  let confirmations = CONFIRMATION_DEPTH;

  return {
    client: {
      ...base,
      chainId: base.chainId,
      head: () => blockNumber + confirmations - 1,
      getTransaction: (hash) =>
        hash === tx.hash ? (present ? { ...tx, blockNumber } : null) : base.getTransaction(hash),
      confirmations: (hash) => (hash === tx.hash ? (present ? confirmations : 0) : 0),
    },
    include(nextBlock, nextConfirmations) {
      present = true;
      blockNumber = nextBlock;
      confirmations = nextConfirmations;
    },
    drop() {
      present = false;
    },
  };
}

type World = {
  h: SettlementHarness;
  ctx: SettlementContext;
  chain: ScriptedChain;
  pool: Pool;
  walletId: string;
  depositId: string;
  tx: ChainTransactionView;
  /** The deposit row as the store holds it now; the watcher rewrites it as it goes. */
  row(): DepositRow;
  /** `balance_uc`, `refundable_uc` and `balance_uc − refundable_uc`, from `balances`. */
  figures(): Promise<{ balanceUc: number; refundableUc: number; grantedUc: number }>;
  /** `kind:direction:amount_uc` for every entry this wallet has, oldest first. */
  entryShapes(): Promise<string[]>;
  /** Every posting of the wallet's entries, summed per `account/account_ref`. */
  accountTotals(): Promise<Record<string, number>>;
  /** Rule 2 of §1, per entry: a wallet total of zero can hide two wrong entries. */
  assertEveryEntryBalances(): Promise<void>;
  close(): Promise<void>;
};

/**
 * A USDG top-up waiting at depth, with the ledger on its own throwaway database.
 *
 * One database per test, not one per file, because the harness's id factory is seeded
 * and every harness mints the same wallet id: two tests sharing a database would share
 * a `balances` row. The wallet is inserted into the real `wallets` as well, since
 * `creditDeposit` reads it for the receipt's address and refuses a sanctioned one.
 */
async function world(name: string): Promise<World> {
  const fixture: Fixture = await createFixture(`reorg_${name}`, { max: 4 });
  const pool = fixture.pool;
  const h = settlementHarness();
  const { caller, wallet } = h.user({ label: name, usdg: '25000000' });

  await pool.query(
    `INSERT INTO wallets (id, address, chain_id, status, sanctions_status, first_seen_at)
     VALUES ($1, $2, $3, 'active', 'clear', now())`,
    [caller.walletId, wallet.address, CHAIN_ID],
  );

  const firstBlock = 1_900_000;
  const tx: ChainTransactionView = {
    hash: `0x${'ab'.repeat(32)}`,
    blockNumber: firstBlock,
    logIndex: 0,
    from: wallet.address,
    to: h.ctx.treasury.address,
    asset: 'USDG',
    value: '25000000',
    kind: 'transfer_with_authorization',
    payload: null,
    reverted: false,
  };

  // A relayed authorisation already has its row by the time anything is observed, so
  // this is inserted, not ingested: `ingestTransfer` creates a row only for the ETH
  // path. `confirming` is where the watcher picks it up.
  const detectedAt = h.clock.nowIso();
  const deposit = await h.deposits.insert({
    id: h.ctx.ids.deposit(),
    walletId: caller.walletId,
    intentId: null,
    asset: 'USDG',
    assetAmount: '25000000',
    assetDecimals: 6,
    creditedUc: TWENTY_FIVE_DOLLARS,
    rateUcPerWholeUnit: 1_000_000,
    rateSource: 'fixed:usdg',
    rateAt: detectedAt,
    method: 'eip3009',
    chainId: CHAIN_ID,
    txHash: tx.hash,
    logIndex: tx.logIndex,
    blockNumber: firstBlock,
    confirmations: CONFIRMATION_DEPTH,
    authorizer: wallet.address,
    authorizationNonce: `0x${'cd'.repeat(32)}`,
    state: 'confirming',
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt,
    confirmedAt: null,
    creditedAt: null,
  });

  const chain = scriptedChain(h.ctx.chain, tx);
  const walletId = caller.walletId;

  return {
    h,
    ctx: { ...h.ctx, ledger: poolLedger(pool), chain: chain.client },
    chain,
    pool,
    walletId,
    depositId: deposit.id,
    tx,
    row: () => h.deposits.rows.get(deposit.id)!,
    figures: async () => {
      const snapshot = await balanceOf(pool, walletId);
      return {
        balanceUc: snapshot.balanceUc,
        refundableUc: snapshot.refundableUc,
        grantedUc: snapshot.grantedUc,
      };
    },
    entryShapes: async () => {
      const result = await pool.query<{ kind: string; direction: string; amount_uc: number }>(
        `SELECT kind, direction, amount_uc FROM ledger_entries
          WHERE wallet_id = $1 ORDER BY occurred_at, id`,
        [walletId],
      );
      return result.rows.map((row) => `${row.kind}:${row.direction}:${Number(row.amount_uc)}`);
    },
    accountTotals: async () => {
      const result = await pool.query<{
        account: string;
        account_ref: string | null;
        total: number;
      }>(
        `SELECT p.account, p.account_ref, SUM(p.amount_uc)::bigint AS total
           FROM ledger_postings p
           JOIN ledger_entries e ON e.id = p.entry_id
          WHERE e.wallet_id = $1
          GROUP BY p.account, p.account_ref`,
        [walletId],
      );
      const totals: Record<string, number> = {};
      for (const row of result.rows) {
        totals[`${row.account}/${row.account_ref ?? '-'}`] = Number(row.total);
      }
      return totals;
    },
    assertEveryEntryBalances: async () => {
      const result = await pool.query<{ entry_id: string; total: number }>(
        `SELECT p.entry_id, SUM(p.amount_uc)::bigint AS total
           FROM ledger_postings p
           JOIN ledger_entries e ON e.id = p.entry_id
          WHERE e.wallet_id = $1
          GROUP BY p.entry_id`,
        [walletId],
      );
      for (const row of result.rows) {
        assert.equal(Number(row.total), 0, `entry ${row.entry_id} does not sum to zero`);
      }
    },
    close: () => fixture.close(),
  };
}

describe('a deposit reorged out twice', () => {
  test('credit → reorg → re-confirm → reorg nets to zero', { skip }, async (t) => {
    const w = await world('twice');
    t.after(() => w.close());

    // ── 1. Credited at depth: one `deposit` entry, and $25 the wallet may take back.
    assert.equal((await advanceDeposit(w.ctx, w.row())).kind, 'credited');
    const firstEntryId = w.row().ledgerEntryId;
    assert.ok(firstEntryId !== null);
    assert.deepEqual(await w.figures(), {
      balanceUc: TWENTY_FIVE_DOLLARS,
      refundableUc: TWENTY_FIVE_DOLLARS,
      grantedUc: 0,
    });
    assert.deepEqual(await w.entryShapes(), ['deposit:credit_user:25000000']);

    // ── 2. Reorged out: the credit comes off, and `refundable_uc` with it.
    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    assert.equal((await pollReorgs(w.ctx))[0]?.kind, 'reversed');
    const firstReversalId = w.row().reversalEntryId;
    assert.ok(firstReversalId !== null);
    assert.deepEqual(await w.figures(), { balanceUc: 0, refundableUc: 0, grantedUc: 0 });
    assert.deepEqual(await w.entryShapes(), [
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
    ]);

    // ── 3. Re-included in a different block and credited again. The hash identifies the
    //       deposit, so this is the same row and the same log. The money is in the
    //       treasury again, so the user is owed again.
    w.h.clock.advance(ONE_HOUR_MS);
    const reminedBlock = w.tx.blockNumber + 40;
    w.chain.include(reminedBlock, CONFIRMATION_DEPTH);
    assert.equal(
      (await ingestTransfer(w.ctx, { ...w.tx, blockNumber: reminedBlock })).kind,
      'recredited',
    );
    const secondEntryId = w.row().ledgerEntryId;
    assert.notEqual(secondEntryId, firstEntryId, 'a second credit, not a replayed first');
    assert.deepEqual(await w.figures(), {
      balanceUc: TWENTY_FIVE_DOLLARS,
      refundableUc: TWENTY_FIVE_DOLLARS,
      grantedUc: 0,
    });

    // ── 4. Reorged out a second time.
    //
    // The reversal key carries the credit entry it reverses. A key on the deposit alone
    // would be one the ledger had already completed for the first reversal: PostgreSQL
    // would answer `idempotency_key_reuse` (§6.2) and stop `pollReorgs` for the whole
    // batch, and a ledger that replays on the key alone would return the first
    // reversal's entry id and write no posting, leaving the wallet $25 the chain no
    // longer backs.
    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    assert.equal((await pollReorgs(w.ctx))[0]?.kind, 'reversed', 'the second reorg reverses too');
    assert.notEqual(
      w.row().reversalEntryId,
      firstReversalId,
      'through a second reversal entry, not the first one replayed',
    );

    // ── 5. It nets to zero. Two credits in, two reversals out, nothing stranded.
    assert.deepEqual(
      await w.figures(),
      { balanceUc: 0, refundableUc: 0, grantedUc: 0 },
      'the wallet keeps nothing the chain does not back',
    );
    assert.deepEqual(await w.entryShapes(), [
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
    ]);

    // The public books are read from these two events, so each has to name its own
    // reversal.
    const reorgedEvents = w.h.bus.all('deposit.reorged');
    assert.equal(reorgedEvents.length, 2, 'two reorgs, two events');
    assert.deepEqual(
      reorgedEvents.map((event) => event.payload['reversal_entry_id']),
      [firstReversalId, w.row().reversalEntryId],
    );
    assert.deepEqual(
      reorgedEvents.map((event) => event.payload['balance_after_uc']),
      [0, 0],
      'and each says the credit went away',
    );

    const totals = await w.accountTotals();
    assert.equal(totals[`user_balance/${w.walletId}`], 0, 'the user holds nothing');
    assert.equal(totals['deposits_clearing/USDG'], 0, 'and the clearing account is flat');
    assert.equal(totals['revenue/machine'], undefined, 'a reorg is not a sale being undone');
    await w.assertEveryEntryBalances();

    // Each reversal mirrors its own credit, so each pair nets to zero.
    const reversals = await w.pool.query<{ reverses_entry_id: string }>(
      `SELECT reverses_entry_id FROM ledger_entries
        WHERE wallet_id = $1 AND kind = 'payment_reversal' ORDER BY occurred_at, id`,
      [w.walletId],
    );
    assert.deepEqual(
      reversals.rows.map((row) => row.reverses_entry_id),
      [firstEntryId, secondEntryId],
      'the second reversal reverses the second credit, not the first one again',
    );
  });

  test('re-reading a deposit already reversed reverses it once, not twice', { skip }, async (t) => {
    // The key is built from `ledger_entry_id`, not from a counter: it has to change when
    // the credit being reversed changes and stay the same when it does not, or a poller
    // re-reading a reorged deposit would debit the wallet again.
    const w = await world('replay');
    t.after(() => w.close());

    await advanceDeposit(w.ctx, w.row());
    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    assert.equal((await checkForReorg(w.ctx, w.row())).kind, 'reversed');
    const reversalEntryId = w.row().reversalEntryId;

    // Asked again, an hour later, from the row as it now stands: a retried poll, or a
    // caller holding a row it already reversed.
    w.h.clock.advance(ONE_HOUR_MS);
    const again = await checkForReorg(w.ctx, w.row());
    assert.equal(again.kind, 'reversed');
    assert.equal(w.row().reversalEntryId, reversalEntryId, 'the reversal it already has');
    assert.deepEqual(await w.figures(), { balanceUc: 0, refundableUc: 0, grantedUc: 0 });
    assert.deepEqual(await w.entryShapes(), [
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
    ]);
    assert.equal(
      w.h.bus.all('deposit.reorged').length,
      1,
      'and one reorg is one event, so the public books do not record the same reversal twice',
    );
    await w.assertEveryEntryBalances();
  });

  /**
   * A stale row must not be taken as proof that the current credit is reversed.
   *
   * `reversal_entry_id` says a reversal happened, not which credit it reversed. A
   * snapshot taken before a re-credit still reads `reorged` with the first reversal's
   * id while a second credit sits on the balance. `reverseReorgedDeposit` re-reads the
   * row and lets the ledger decide.
   *
   * `rows.get()` in the memory store returns the live object, so `w.row()` after a
   * re-credit is already the updated row. This test snapshots with a spread to get a
   * stale one.
   */
  test('a stale row does not excuse the credit it does not describe', { skip }, async (t) => {
    const w = await world('stale');
    t.after(() => w.close());

    assert.equal((await advanceDeposit(w.ctx, w.row())).kind, 'credited');
    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    assert.equal((await pollReorgs(w.ctx))[0]?.kind, 'reversed');

    /* Taken now, while it is true, and kept across the re-credit. A caller that read a
     * row and then awaited anything holds one of these. */
    const stale = { ...w.row() };
    assert.equal(stale.state, 'reorged');
    assert.ok(stale.reversalEntryId !== null);

    w.h.clock.advance(ONE_HOUR_MS);
    const reminedBlock = w.tx.blockNumber + 40;
    w.chain.include(reminedBlock, CONFIRMATION_DEPTH);
    assert.equal(
      (await ingestTransfer(w.ctx, { ...w.tx, blockNumber: reminedBlock })).kind,
      'recredited',
    );
    assert.deepEqual(await w.figures(), {
      balanceUc: TWENTY_FIVE_DOLLARS,
      refundableUc: TWENTY_FIVE_DOLLARS,
      grantedUc: 0,
    });

    // Reorged again, and asked through the stale row.
    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    const outcome = await checkForReorg(w.ctx, stale);
    assert.equal(outcome.kind, 'reversed');

    assert.deepEqual(
      await w.figures(),
      { balanceUc: 0, refundableUc: 0, grantedUc: 0 },
      'the second credit was left on the balance, unbacked by any chain',
    );
    assert.deepEqual(await w.entryShapes(), [
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
      'deposit:credit_user:25000000',
      'payment_reversal:debit_user:25000000',
    ]);
    await w.assertEveryEntryBalances();
  });

  test('no number of reorgs makes granted credit withdrawable', { skip }, async (t) => {
    // Refundable is capped by deposits in minus payouts out (`src/ledger/refund.ts`). A
    // reorg must leave a wallet unable to pay out credit the chain took back, and must
    // neither make granted credit withdrawable nor claw it back: `spec/data-model.md`
    // §8.3, "granted credit never leaves".
    const w = await world('bound');
    t.after(() => w.close());

    await grant(w.pool, {
      idempotencyKey: `grant:reorg-bound:${w.depositId}`,
      walletId: w.walletId,
      grantId: w.h.ctx.ids.deposit(),
      campaign: 'launch',
      amountUc: FIVE_DOLLARS,
      receiptWhat: 'credit · launch',
      occurredAt: w.h.clock.nowIso(),
    });

    await advanceDeposit(w.ctx, w.row());
    assert.deepEqual(await w.figures(), {
      balanceUc: TWENTY_FIVE_DOLLARS + FIVE_DOLLARS,
      refundableUc: TWENTY_FIVE_DOLLARS,
      grantedUc: FIVE_DOLLARS,
    });

    for (const pass of [1, 2]) {
      w.h.clock.advance(ONE_HOUR_MS);
      w.chain.drop();
      assert.equal((await checkForReorg(w.ctx, w.row())).kind, 'reversed', `reorg ${pass}`);
      assert.deepEqual(
        await w.figures(),
        { balanceUc: FIVE_DOLLARS, refundableUc: 0, grantedUc: FIVE_DOLLARS },
        'the grant survives, and no part of it became withdrawable',
      );

      if (pass === 1) {
        w.h.clock.advance(ONE_HOUR_MS);
        const reminedBlock = w.tx.blockNumber + 40;
        w.chain.include(reminedBlock, CONFIRMATION_DEPTH);
        assert.equal(
          (await ingestTransfer(w.ctx, { ...w.tx, blockNumber: reminedBlock })).kind,
          'recredited',
        );
        assert.deepEqual(await w.figures(), {
          balanceUc: TWENTY_FIVE_DOLLARS + FIVE_DOLLARS,
          refundableUc: TWENTY_FIVE_DOLLARS,
          grantedUc: FIVE_DOLLARS,
        });
      }
    }

    // What the wallet can take off the platform is what it deposited and kept: nothing.
    await assert.rejects(
      () =>
        debitPayout(w.pool, {
          idempotencyKey: `payout:reorg-bound:${w.depositId}`,
          walletId: w.walletId,
          payoutId: w.h.ctx.ids.deposit(),
          asset: 'USDG',
          amountUc: 1,
          receiptWhat: 'payout · USDG',
          receiptWindow: { from: w.h.clock.nowIso(), to: w.h.clock.nowIso() },
          occurredAt: w.h.clock.nowIso(),
        }),
      (error: unknown) => isWattError(error) && error.code === 'payout_exceeds_refundable',
      'granted credit never leaves, however often the deposit came and went',
    );
    await w.assertEveryEntryBalances();
  });

  test('the two keys say what they identify', { skip }, async (t) => {
    // A deposit is identified by its log, `(chain_id, tx_hash, log_index)`. No block
    // hash appears in it, so re-inclusion in a different block is the same deposit and
    // the same row. A credit of that deposit is identified by the log plus the reversal
    // it follows, and a reversal by the credit entry it takes back. This test fails if
    // either of those two keys stops changing.
    const w = await world('keys');
    t.after(() => w.close());
    const base = depositKey(w.row());

    assert.equal(creditKeyFor(w.row()), base, 'the first credit is keyed on the log alone');
    assert.equal(
      reversalKeyFor(w.row()),
      `deposit-reversal:${w.depositId}`,
      'and an uncredited deposit has no credit entry to name',
    );

    await advanceDeposit(w.ctx, w.row());
    const credited = w.row();
    assert.equal(
      reversalKeyFor(credited),
      `deposit-reversal:${w.depositId}:of:${credited.ledgerEntryId}`,
      'a reversal is keyed on the credit it reverses',
    );

    w.h.clock.advance(ONE_HOUR_MS);
    w.chain.drop();
    await checkForReorg(w.ctx, w.row());
    const reorged = w.row();
    assert.equal(
      reversalKeyFor(reorged),
      `deposit-reversal:${w.depositId}:of:${credited.ledgerEntryId}`,
      'and does not move once that reversal lands, so a retry replays rather than reuses',
    );
    assert.equal(
      creditKeyFor(reorged),
      `${base}:after:${reorged.reversalEntryId}`,
      'while the next credit is keyed past the reversal',
    );

    // The same transaction hash in a different block: one deposit, one row, one log.
    w.h.clock.advance(ONE_HOUR_MS);
    const reminedBlock = w.tx.blockNumber + 40;
    w.chain.include(reminedBlock, CONFIRMATION_DEPTH);
    await ingestTransfer(w.ctx, { ...w.tx, blockNumber: reminedBlock });
    const recredited = w.row();
    assert.equal(recredited.blockNumber, reminedBlock, 'a new block');
    assert.equal(recredited.txHash, w.tx.hash, 'the same transaction');
    assert.equal(depositKey(recredited), base, 'so the deposit is the same deposit');
    assert.equal(
      reversalKeyFor(recredited),
      `deposit-reversal:${w.depositId}:of:${recredited.ledgerEntryId}`,
      'and the reversal that follows is keyed on the second credit',
    );
  });
});
