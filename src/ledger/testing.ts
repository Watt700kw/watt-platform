/**
 * Database fixtures for the ledger's own tests.
 *
 * This is not a mock. It creates a throwaway PostgreSQL database, applies the migrations
 * in `src/db/migrations` to it, and seeds the few rows a money test needs. Every test in
 * this directory runs against the real engine, as `spec/ledger.md` §5.2 requires: "a
 * property test against an engine production does not use proves nothing about
 * production."
 *
 * It lives in `src/ledger`, so it is held to the same float ban as the ledger itself.
 */

import { createHash, randomUUID } from 'node:crypto';

import { Pool, transaction } from './db.ts';
import { withDatabase } from '../db/pool.ts';
import { migrate } from '../db/migrate.ts';
import { newId } from './ids.ts';

export const TEST_CHAIN_ID = 4663;

export type Fixture = {
  pool: Pool;
  databaseName: string;
  /** Drops the database and closes the pool. */
  close: () => Promise<void>;
};

/** `true` when there is no database to test against, for a `{ skip }` option. */
export function skipReason(): string | false {
  return (process.env['DATABASE_URL'] ?? '') === '' ? 'DATABASE_URL is not set' : false;
}

function baseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') throw new Error('DATABASE_URL is not set');
  return url;
}

/**
 * A migrated, empty database.
 *
 * `max` is the pool size. The property test sets it high, because it needs real
 * concurrency on one `balances` row and a pool of one would serialise it.
 */
export async function createFixture(
  name: string,
  options: { readonly max?: number } = {},
): Promise<Fixture> {
  const base = baseUrl();
  const databaseName = `watt_${name}_${process.pid}`;

  const admin = Pool.fromUrl(base, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  const pool = Pool.fromUrl(withDatabase(base, databaseName), {
    max: options.max ?? 8,
    acquireTimeoutMs: 60_000,
  });
  await migrate(pool);

  return {
    pool,
    databaseName,
    close: async () => {
      await pool.end();
      const cleanup = Pool.fromUrl(base, { max: 1 });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

export type SeededWorld = {
  walletId: string;
  address: string;
  providerId: string;
  machineClassId: string;
  modelId: string;
};

let addressCounter = 0;

/** A lowercase EVM address, distinct per call. `wallets_address_fmt` requires the shape. */
export function nextAddress(): string {
  addressCounter += 1;
  return `0x${addressCounter.toString(16).padStart(40, '0')}`;
}

/** A wallet, with no balances row: `charge()` creates that on first use. */
export async function seedWallet(
  pool: Pool,
  options: { readonly status?: 'active' | 'frozen'; readonly sanctions?: string } = {},
): Promise<{ walletId: string; address: string }> {
  const walletId = newId('wallet');
  const address = nextAddress();
  await pool.query(
    `INSERT INTO wallets (id, address, chain_id, status, sanctions_status, frozen_at, first_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [
      walletId,
      address,
      TEST_CHAIN_ID,
      options.status ?? 'active',
      options.sanctions ?? 'clear',
      options.status === 'frozen' ? new Date().toISOString() : null,
    ],
  );
  return { walletId, address };
}

/** The provider, machine class and model a charge needs to reference. */
export async function seedCatalog(pool: Pool): Promise<{
  providerId: string;
  machineClassId: string;
  modelId: string;
}> {
  const providerId = newId('provider');
  const machineClassId = newId('machineClass');
  const modelId = newId('model');

  await pool.query(
    `INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, $2, 'Harness provider', 'compute')`,
    [providerId, `fake-${providerId.slice(-6).toLowerCase()}`],
  );
  await pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
     VALUES ($1, $2, 'rtx 4090', 24, 8, 48, 200, 210000, 146853, now())`,
    [machineClassId, `rtx4090-${machineClassId.slice(-6).toLowerCase()}`],
  );
  await pool.query(
    `INSERT INTO models
       (id, slug, display_name, kind, what_you_get, unit, price_uc_per_unit,
        provider_cost_uc_per_unit, provider_id, provider_model_ref, output_content_type)
     VALUES ($1, $2, 'picture · wide', 'image', 'one image, 1344 x 768', 'image',
             3000, 2097, $3, 'fake/image-v1', 'image/png')`,
    [modelId, `picture-wide-${modelId.slice(-6).toLowerCase()}`, providerId],
  );

  return { providerId, machineClassId, modelId };
}

/** A wallet plus the catalog, which is what most tests want. */
export async function seedWorld(pool: Pool): Promise<SeededWorld> {
  const wallet = await seedWallet(pool);
  const catalog = await seedCatalog(pool);
  return { ...wallet, ...catalog };
}

/**
 * An API key with a daily cap.
 *
 * `scopes` is a sorted comma-separated list and may never contain `keys:write` or
 * `payouts:write` — `spec/data-model.md` §2.4. `api_keys_cap_range` caps `daily_cap_uc`
 * at $1,000.
 */
export async function seedApiKey(
  pool: Pool,
  args: {
    walletId: string;
    dailyCapUc: number;
    enabled?: boolean;
    scopes?: readonly string[];
  },
): Promise<string> {
  const apiKeyId = newId('apiKey');
  const scopes = [...(args.scopes ?? ['outputs:write', 'balance:read'])].sort().join(',');
  await pool.query(
    `INSERT INTO api_keys
       (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc, enabled, disabled_at)
     VALUES ($1, $2, 'test key', $3, $4, $5, $6, $7, $8)`,
    [
      apiKeyId,
      args.walletId,
      `wk_${apiKeyId.slice(-8).toLowerCase()}`,
      // `api_keys_digest` is unique, so the fixture needs a real digest rather than a
      // pattern built from the id, which would collide.
      createHash('sha256').update(`${apiKeyId}:${randomUUID()}`).digest('hex'),
      scopes,
      args.dailyCapUc,
      args.enabled ?? true,
      args.enabled === false ? new Date().toISOString() : null,
    ],
  );
  return apiKeyId;
}

/**
 * Puts credit on a wallet so a test has something to spend.
 *
 * Goes through the ledger's own deposit path rather than an `UPDATE balances`. Rule 6
 * has no exception for a test fixture, and a fixture that wrote `balances` directly
 * would test against a state the product cannot reach.
 */
export async function topUp(
  pool: Pool,
  args: { walletId: string; amountUc: number; occurredAt?: string },
): Promise<{ depositId: string; entryId: string }> {
  const { creditDepositInTransaction } = await import('./settlement.ts');
  const depositId = newId('deposit');
  const occurredAt = args.occurredAt ?? new Date().toISOString();
  const result = await transaction(pool, (tx) =>
    creditDepositInTransaction(tx, {
      idempotencyKey: `deposit:test:${depositId}`,
      walletId: args.walletId,
      depositId,
      asset: 'USDG',
      creditedUc: args.amountUc,
      receiptWhat: 'top-up · USDG',
      receiptWindow: { from: occurredAt, to: occurredAt },
      occurredAt,
    }),
  );
  // The ids come back so a test can reorg this deposit out again. Callers that only want
  // credit on a wallet ignore them.
  return { depositId, entryId: result.entryId };
}

/** Grants promotional credit, which is never refundable. For the payout-cap tests. */
export async function grantCredit(
  pool: Pool,
  args: { walletId: string; amountUc: number; occurredAt?: string },
): Promise<void> {
  const { grantInTransaction } = await import('./settlement.ts');
  const occurredAt = args.occurredAt ?? new Date().toISOString();
  await transaction(pool, (tx) =>
    grantInTransaction(tx, {
      idempotencyKey: `grant:test:${newId('ledgerEntry')}`,
      walletId: args.walletId,
      grantId: newId('ledgerEntry'),
      campaign: 'launch',
      amountUc: args.amountUc,
      receiptWhat: 'credit · launch',
      occurredAt,
    }),
  );
}

/** A running instance, so the low-balance thresholds in §10.1 have a rate to use. */
export async function seedRunningInstance(
  pool: Pool,
  args: { walletId: string; machineClassId: string; rateUcPerHour: number },
): Promise<string> {
  const instanceId = newId('instance');
  await pool.query(
    `INSERT INTO instances
       (id, wallet_id, machine_class_id, requested, state, rate_uc_per_hour,
        requested_at, answered_at)
     VALUES ($1, $2, $3, '{"class":"rtx4090-24"}'::jsonb, 'running', $4, now(), now())`,
    [instanceId, args.walletId, args.machineClassId, args.rateUcPerHour],
  );
  return instanceId;
}

/** The events the outbox holds, oldest first. */
export async function eventsOf(
  pool: Pool,
  walletId?: string,
): Promise<{ name: string; payload: Record<string, unknown>; refType: string; refId: string }[]> {
  const result =
    walletId === undefined
      ? await pool.query('SELECT name, payload, ref_type, ref_id FROM event_outbox ORDER BY id')
      : await pool.query(
          'SELECT name, payload, ref_type, ref_id FROM event_outbox WHERE wallet_id = $1 ORDER BY id',
          [walletId],
        );
  return result.rows.map((row) => ({
    name: row['name'] as string,
    payload: row['payload'] as Record<string, unknown>,
    refType: row['ref_type'] as string,
    refId: row['ref_id'] as string,
  }));
}

/**
 * A charge request with sensible defaults, so a test states only what it is about.
 *
 * The default `costBasis` describes the default `amountUc` and nothing else. Overriding
 * the amount without overriding the basis yields `{ unit: 'none' }`.
 * `spec/data-model.md` §2f: either a basis determines `amount_uc` and the line proves
 * it, or the basis is `{ "unit": "none" }` and claims nothing. `assertLineArithmetic`
 * refuses to hash a line whose basis disagrees with its amount, and a fixture is not
 * exempt. Tests about metering set both the amount and the basis.
 */
export function chargeRequest(overrides: Record<string, unknown>): Record<string, unknown> {
  const occurredAt = (overrides['occurredAt'] as string | undefined) ?? '2026-11-27T14:02:20.118Z';
  const HERO_UC = 525;
  const amountUc = (overrides['amountUc'] as number | undefined) ?? HERO_UC;
  return {
    idempotencyKey: `test-${newId('ledgerEntry')}`,
    apiKeyId: null,
    kind: 'machine_meter',
    amountUc: HERO_UC,
    providerCostUc: 0,
    providerId: null,
    costBasis:
      amountUc === HERO_UC
        ? { unit: 'second', rate_uc_per_hour: 210000, seconds_from: 0, seconds_to: 9 }
        : { unit: 'none' },
    providerCostBasis: 'estimated',
    receiptWhat: 'rtx 4090 · 9s',
    receiptWindow: { from: '2026-11-27T14:02:11.004Z', to: occurredAt },
    productLine: 'machine',
    source: 'balance',
    bookingId: null,
    occurredAt,
    ...overrides,
  };
}
