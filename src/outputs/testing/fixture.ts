/**
 * Fixtures for the output tests.
 *
 * Two builders, because the gates need different things:
 *
 *   - `outputsServer()` needs no database. `GATES.md` G-19 requires that the
 *     open-endpoint probe "needs only a base URL — no vendor key, no database, no
 *     funded wallet", and a fixture that needed PostgreSQL would make the
 *     launch-blocking gate skippable on a developer's machine. The unauthenticated
 *     path is served by a context whose pool throws if anything touches it, so a
 *     query that runs before the gate refuses fails the test.
 *   - `outputsFixture()` creates a throwaway database, applies the migrations and
 *     seeds a wallet, a provider and the catalog's models. Skipped when `DATABASE_URL`
 *     is unset, which CI always sets.
 *
 * This lives under `src/outputs`, next to the code it supports, as
 * `src/ledger/testing.ts` does.
 */

import { randomBytes } from 'node:crypto';

import { testClock } from '#harness/clock';
import { Pool, transaction, type Queryable } from '../../ledger/db.ts';
import { creditDeposit } from '../../ledger/index.ts';
import { migrate } from '../../db/migrate.ts';
import { withDatabase } from '../../db/pool.ts';
import { newId } from '../../ledger/ids.ts';
import { digest } from '../../auth/sessions.ts';
import { newApiKeySecret } from '../../auth/keys.ts';
import { DbModelRegistry, StaticModelRegistry, type ModelRecord } from '../../models/index.ts';
import { seedModelRecords } from '../../models/testing.ts';
import {
  InMemoryIncidentStore,
  type IncidentStore,
} from '../../safety/incidents.ts';
import { createScreener, type Screener } from '../../safety/screening/pipeline.ts';
import { ScriptedScreeningProvider } from '../../safety/screening/stub-provider.ts';
import { DEFAULT_LIMITS } from '../../safety/ratelimit/limits.ts';
import { InMemoryLimitStore, Limiter } from '../../safety/ratelimit/limiter.ts';
import { GENERATION_TIMEOUT_MS, type OutputsContext } from '../context.ts';
import { MemoryObjectStore, MemoryQuarantineStore } from '../store.ts';
import { buildOutputRoutes } from '../routes.ts';
import { createWattServer, type WattServer } from '../../api/http.ts';
import { errors } from '../../api/errors.ts';
import type { OutputsClock } from '../ports.ts';
import type { X402Port } from '../x402.ts';
import { ScriptedModelProvider } from './provider.ts';

/** Sixteen characters minimum: `digestIp` refuses a short salt as reversible. */
export const TEST_IP_SALT = 'outputs-test-salt-0123456789';

export const TEST_CHAIN_ID = 4663;

let addressSeq = 0x1000;

export function skipReason(): string | false {
  return (process.env['DATABASE_URL'] ?? '') === '' ? 'DATABASE_URL is not set' : false;
}

/** A clock fixed at the hour the rest of the repository's fixtures use. */
export function outputsClock(startIso = '2026-11-27T14:02:14.000Z'): OutputsClock & {
  advance: (ms: number) => void;
} {
  const clock = testClock(startIso);
  return {
    nowMs: () => clock.nowMs(),
    nowIso: () => new Date(clock.nowMs()).toISOString(),
    advance: (ms: number) => clock.advance(ms),
  };
}

/**
 * A pool that throws on any use.
 *
 * It exists for one property: a call with no credential and no payment must be
 * answered before the database is touched, and making a query fatal is how that is
 * checked. A permissive stub would let a server that queried first and refused second
 * pass a test about the order of the checks (`spec/errors.md` §5.1).
 *
 * The full probe does not run against it. A junk bearer token can be known to be junk
 * only by looking it up, so `notFoundPool()` is the stub for that case.
 */
export function refusingPool(): Pool {
  const refuse = (): never => {
    throw new Error(
      'the database was touched on a path that must refuse before it does. ' +
        'See src/outputs/testing/fixture.ts.',
    );
  };
  return {
    query: refuse,
    one: refuse,
    end: async () => undefined,
  } as unknown as Pool;
}

/**
 * A pool where nothing exists, with the queries counted.
 *
 * Every lookup finds no row, so every credential is unknown and every credentialed
 * probe gets its `401`. `queries` is exposed so that a test can still assert that the
 * anonymous path ran no query.
 */
export function notFoundPool(): Pool & { readonly queries: string[] } {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
    async one(sql: string) {
      queries.push(sql);
      return null;
    },
    async end() {
      return undefined;
    },
    queries,
  };
  return pool as unknown as Pool & { readonly queries: string[] };
}

export type ScreenerHarness = {
  readonly screener: Screener;
  readonly provider: ScriptedScreeningProvider;
  readonly incidents: IncidentStore & { readonly all?: unknown };
  /** Every call, so a test can prove that both gates ran and in which order. */
  readonly calls: { gate: 'prompt' | 'result'; modality: string }[];
};

/**
 * The safety screening pipeline, wired to a scripted vendor, with the calls recorded.
 *
 * The recording wrapper delegates every decision: it classifies nothing and changes no
 * outcome. `GATES.md` G-3 forbids re-implementing screening, and that applies to a
 * test double as well.
 */
export function screenerHarness(options: { clock?: OutputsClock } = {}): ScreenerHarness {
  const clock = options.clock ?? outputsClock();
  const provider = new ScriptedScreeningProvider().script({ scores: {} });
  const incidents = new InMemoryIncidentStore();
  const inner = createScreener({ provider, incidents, clock, timeoutMs: 4_000 });
  const calls: { gate: 'prompt' | 'result'; modality: string }[] = [];

  const screener: Screener = {
    screenPrompt: (subject, context) => {
      calls.push({ gate: 'prompt', modality: subject.modality });
      return inner.screenPrompt(subject, context);
    },
    screenResult: (subject, context) => {
      calls.push({ gate: 'result', modality: subject.modality });
      return inner.screenResult(subject, context);
    },
  };

  return { screener, provider, incidents, calls };
}

export function limiterFor(clock: OutputsClock): Limiter {
  return new Limiter({
    store: new InMemoryLimitStore(),
    clock,
    table: DEFAULT_LIMITS,
    storeMayFail: false,
    onStoreError: () => undefined,
  });
}

export type ServerHarness = {
  readonly url: string;
  readonly server: WattServer;
  readonly ctx: OutputsContext;
  readonly screening: ScreenerHarness;
  readonly provider: ScriptedModelProvider;
  readonly store: MemoryObjectStore;
  readonly quarantine: MemoryQuarantineStore;
  readonly stop: () => Promise<void>;
};

/**
 * A listening server with the output routes and no database.
 *
 * Everything an anonymous caller can reach is served; anything beyond the gate would
 * touch `refusingPool()` and throw. That is the property G-19 requires.
 */
export async function outputsServer(
  options: {
    models?: readonly ModelRecord[];
    x402?: X402Port | null;
    pool?: Pool;
  } = {},
): Promise<ServerHarness> {
  const clock = outputsClock();
  const screening = screenerHarness({ clock });
  const provider = new ScriptedModelProvider();
  const store = new MemoryObjectStore();
  const quarantine = new MemoryQuarantineStore();

  const ctx: OutputsContext = {
    pool: options.pool ?? notFoundPool(),
    registry: new StaticModelRegistry(options.models ?? seedModelRecords()),
    screener: screening.screener,
    provider,
    store,
    quarantine,
    limiter: limiterFor(clock),
    x402: options.x402 === undefined ? stubX402Port() : options.x402,
    clock,
    ipSalt: TEST_IP_SALT,
    generationTimeoutMs: GENERATION_TIMEOUT_MS,
  };

  const server = createWattServer({ routes: buildOutputRoutes(ctx), log: () => undefined });
  const port = await server.listen(0);

  return {
    url: `http://127.0.0.1:${String(port)}`,
    server,
    ctx,
    screening,
    provider,
    store,
    quarantine,
    stop: () => server.close(),
  };
}

/**
 * An `X402Port` that challenges and refuses every payment.
 *
 * Enough for the probe: the challenge carries a price, an `accepts` array and the
 * `WWW-Authenticate` header the API middleware attaches to `payment_required`, and a
 * presented payment is `payment_invalid` whatever it contains, as an unverified
 * payment should be.
 */
export function stubX402Port(): X402Port {
  return {
    challengeFor: (quote) => {
      return errors.payment_required(`This output costs ${formatPrice(quote.quoteUc)}. Pay and retry.`, {
        details: {
          accepts: [
            {
              scheme: 'exact',
              network: 'eip155:4663',
              asset: 'USDG',
              asset_address: '0x0000000000000000000000000000000000000001',
              amount: String(quote.quoteUc),
              amount_decimals: 6,
              pay_to: '0x0000000000000000000000000000000000000002',
              resource: quote.resource,
              description: quote.description,
              max_timeout_seconds: 120,
              nonce: `0x${'1'.padStart(64, '0')}`,
              quote_uc: quote.quoteUc,
              expires_at: new Date(Date.now() + 120_000).toISOString(),
            },
          ],
        },
      });
    },
    settle: () => {
      throw errors.payment_invalid('That payment did not check out.', {
        details: { reason: 'not_verified' },
      });
    },
  };
}

function formatPrice(uc: number): string {
  const whole = Math.floor(uc / 1_000_000);
  const frac = String(uc % 1_000_000).padStart(6, '0').replace(/0+$/, '') || '0';
  return `$${String(whole)}.${frac}`;
}

/* ----------------------------------------------------------- the database fixture */

export type Fixture = {
  readonly pool: Pool;
  readonly databaseName: string;
  readonly walletId: string;
  readonly address: string;
  readonly providerId: string;
  readonly models: readonly ModelRecord[];
  readonly close: () => Promise<void>;
};

function baseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') throw new Error('DATABASE_URL is not set');
  return url;
}

/** A migrated database with a wallet, a provider and every catalog model. */
export async function outputsFixture(name: string): Promise<Fixture> {
  const base = baseUrl();
  const databaseName = `watt_out_${name}_${String(process.pid)}`;

  const admin = Pool.fromUrl(base, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  const pool = Pool.fromUrl(withDatabase(base, databaseName), { max: 6, acquireTimeoutMs: 60_000 });
  await migrate(pool);

  const walletId = newId('wallet');
  const address = `0x${'a'.repeat(40)}`;
  const providerId = newId('provider');

  await pool.query(
    `INSERT INTO wallets (id, address, chain_id, status, sanctions_status, first_seen_at)
     VALUES ($1, $2, $3, 'active', 'clear', now())`,
    [walletId, address, TEST_CHAIN_ID],
  );
  await pool.query(
    `INSERT INTO providers (id, slug, display_name, kind)
     VALUES ($1, 'fake-models', 'Harness models', 'model')`,
    [providerId],
  );

  const models = seedModelRecords().map((model) => ({ ...model, providerId }));
  for (const model of models) {
    await pool.query(
      `INSERT INTO models
         (id, slug, display_name, kind, what_you_get, unit, price_uc_per_unit,
          provider_cost_uc_per_unit, provider_id, provider_model_ref, max_prompt_chars,
          min_unit_count, max_unit_count, params_schema, output_content_type, state, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        model.id,
        model.slug,
        model.displayName,
        model.kind,
        model.whatYouGet,
        model.unit,
        model.priceUcPerUnit,
        model.providerCostUcPerUnit,
        providerId,
        model.providerModelRef,
        model.maxPromptChars,
        model.minUnitCount,
        model.maxUnitCount,
        JSON.stringify(model.paramsSchema),
        model.outputContentType,
        model.state,
        model.sortOrder,
      ],
    );
  }

  return {
    pool,
    databaseName,
    walletId,
    address,
    providerId,
    models,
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

/**
 * Puts credits on a wallet, through the ledger and nothing else.
 *
 * Money moves only through `charge()`, `refund()` and the settlement primitives. No
 * test here writes `balances` directly, because that would test the output path
 * against a balance the ledger does not agree with.
 */
export async function topUp(
  fixture: Fixture,
  amountUc: number,
  atIso: string,
  walletId: string = fixture.walletId,
): Promise<void> {
  const depositId = newId('deposit');
  await creditDeposit(fixture.pool, {
    idempotencyKey: `deposit:${TEST_CHAIN_ID}:${depositId}:0`,
    walletId,
    depositId,
    asset: 'USDG',
    creditedUc: amountUc,
    receiptWhat: 'top-up',
    receiptWindow: { from: atIso, to: atIso },
    occurredAt: atIso,
  });
}

/**
 * A session token for a wallet.
 *
 * The digest goes through the auth module's `digest()` rather than a local `sha256`,
 * so a change to how a token is hashed cannot leave this fixture minting tokens the
 * real authenticator does not recognise.
 */
export async function sessionFor(fixture: Fixture, walletId: string): Promise<string> {
  const secret = `st_${randomBytes(24).toString('hex')}`;
  await fixture.pool.query(
    `INSERT INTO sessions (id, wallet_id, token_digest, issued_at, expires_at, last_used_at)
     VALUES ($1, $2, $3, now(), now() + interval '1 day', now())`,
    [newId('session'), walletId, digest(secret)],
  );
  return secret;
}

/** An API key on a wallet, with the scopes and cap a test needs. */
export async function apiKeyFor(
  fixture: Fixture,
  walletId: string,
  options: { scopes?: readonly string[]; dailyCapUc?: number } = {},
): Promise<{ secret: string; apiKeyId: string }> {
  // Through the auth module's generator: an API key is Crockford base32 and the
  // authenticator refuses anything else by shape, so a hex key would read as invalid.
  const secret = newApiKeySecret();
  const apiKeyId = newId('apiKey');
  await fixture.pool.query(
    `INSERT INTO api_keys (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc, enabled)
     VALUES ($1, $2, 'fixture', $3, $4, $5, $6, true)`,
    [
      apiKeyId,
      walletId,
      secret.slice(0, 11),
      digest(secret),
      [...(options.scopes ?? ['outputs:write', 'outputs:read'])].toSorted().join(','),
      options.dailyCapUc ?? 1_000_000_000,
    ],
  );
  return { secret, apiKeyId };
}

/** Seeds an extra wallet, for the x402-payer tests. */
export async function seedWallet(
  fixture: Fixture,
  options: { kind?: string; address?: string } = {},
): Promise<{ walletId: string; address: string }> {
  const walletId = newId('wallet');
  addressSeq += 1;
  // `wallets_address_fmt` is `0x` plus 40 lowercase hex. A ULID is not hex, so the id
  // cannot be reused as an address.
  const address = options.address ?? `0x${addressSeq.toString(16).padStart(40, '0')}`;
  await fixture.pool.query(
    `INSERT INTO wallets (id, address, chain_id, kind, status, sanctions_status, first_seen_at)
     VALUES ($1, $2, $3, $4, 'active', 'clear', now())`,
    [walletId, address, TEST_CHAIN_ID, options.kind ?? 'user'],
  );
  return { walletId, address };
}

/** A context over the database fixture. */
export function dbContext(
  fixture: Fixture,
  options: {
    clock?: OutputsClock & { advance: (ms: number) => void };
    screening?: ScreenerHarness;
    provider?: ScriptedModelProvider;
    store?: MemoryObjectStore;
    quarantine?: MemoryQuarantineStore;
    x402?: X402Port | null;
  } = {},
): {
  ctx: OutputsContext;
  screening: ScreenerHarness;
  provider: ScriptedModelProvider;
  store: MemoryObjectStore;
  quarantine: MemoryQuarantineStore;
  clock: OutputsClock & { advance: (ms: number) => void };
} {
  const clock = options.clock ?? outputsClock();
  const screening = options.screening ?? screenerHarness({ clock });
  const provider = options.provider ?? new ScriptedModelProvider();
  const store = options.store ?? new MemoryObjectStore();
  const quarantine = options.quarantine ?? new MemoryQuarantineStore();

  return {
    ctx: {
      pool: fixture.pool,
      registry: new DbModelRegistry(fixture.pool),
      screener: screening.screener,
      provider,
      store,
      quarantine,
      limiter: limiterFor(clock),
      x402: options.x402 === undefined ? stubX402Port() : options.x402,
      clock,
      ipSalt: TEST_IP_SALT,
      generationTimeoutMs: GENERATION_TIMEOUT_MS,
    },
    screening,
    provider,
    store,
    quarantine,
    clock,
  };
}

/** Counts the postings on a wallet. The prompt half of G-24 asserts that this is zero. */
export async function postingCount(db: Queryable, walletId: string): Promise<number> {
  const row = await db.one(
    `SELECT count(*)::int AS n
       FROM ledger_postings p
       JOIN ledger_entries e ON e.id = p.entry_id
      WHERE e.wallet_id = $1`,
    [walletId],
  );
  const n = row === null ? 0 : row['n'];
  return typeof n === 'number' ? n : 0;
}

export { transaction };
