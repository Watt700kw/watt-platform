#!/usr/bin/env node
/**
 * Grant promotional credit to a wallet, by address.
 *
 *     DATABASE_URL=... node scripts/grant-credit.ts 0x1e28…9463 500000
 *
 * Promotional credit, not a deposit. `balances.refundable_uc` does not move, so none of
 * this can be withdrawn: `spec/ledger.md` §8.3, "granted credit never leaves". A refund
 * of a grant-funded charge does not raise `refundable_uc` either; the bound is deposits
 * in minus payouts out.
 *
 * A deployment with no chain configured has no deposits, so this is its only path to a
 * non-zero balance.
 *
 * Refuses under `WATT_ENV=production`. Free credit on a real deployment is a decision
 * with a budget attached and is not reachable through this script.
 */

import { Pool } from '../src/ledger/db.ts';
import { grant } from '../src/ledger/index.ts';
import { newId } from '../src/ledger/ids.ts';

async function main(): Promise<number> {
  const env = (process.env['WATT_ENV'] ?? '').toLowerCase();
  if (['production', 'prod', 'staging'].includes(env)) {
    console.error(`grant-credit: refusing with WATT_ENV=${env}. Free credit is a budget decision.`);
    return 1;
  }
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    console.error('grant-credit: DATABASE_URL is not set.');
    return 1;
  }

  const [addressRaw, amountRaw] = process.argv.slice(2);
  if (addressRaw === undefined || amountRaw === undefined) {
    console.error('usage: node scripts/grant-credit.ts <wallet-address> <micro-credits>');
    console.error('   eg: node scripts/grant-credit.ts 0x1e28…9463 500000      # $0.50');
    return 1;
  }
  const amountUc = Number(amountRaw);
  if (!Number.isInteger(amountUc) || amountUc <= 0) {
    console.error(`grant-credit: "${amountRaw}" is not a positive whole number of micro-credits.`);
    return 1;
  }

  const pool = Pool.fromUrl(url, { max: 2 });
  try {
    const wallet = await pool.one<{ id: string }>(
      `SELECT id FROM wallets WHERE lower(address) = lower($1)`,
      [addressRaw],
    );
    if (wallet === null) {
      console.error(`grant-credit: no wallet with address ${addressRaw}. Sign in once first.`);
      return 1;
    }
    const result = await grant(pool, {
      idempotencyKey: `grant-cli-${newId('ledgerEntry')}`,
      walletId: wallet.id,
      grantId: newId('ledgerEntry').replace(/^led_/, 'grt_'),
      campaign: 'cli',
      amountUc,
      receiptWhat: 'credit · cli',
      occurredAt: new Date().toISOString(),
    });
    console.log(
      `grant-credit: ${amountUc} uc to ${wallet.id}. ` +
        `balance now ${result.balanceAfterUc} uc, refundable unchanged — granted credit never leaves.`,
    );
    return 0;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
