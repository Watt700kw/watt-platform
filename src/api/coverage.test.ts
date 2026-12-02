/**
 * Every operation in the contract is either served or declared unserved, with an owner.
 *
 * This file compares `spec/openapi.yaml`'s operations with the route table every time
 * the suite runs, so that a handler cannot exist without a route that reaches it:
 *
 *   1. Every operation is accounted for: routed, or in `PENDING` with an owner and a
 *      reason.
 *   2. Nothing is routed that the contract does not declare.
 *   3. No operation is both, which would mean a stale `PENDING` entry.
 *   4. A handler factory that exists must be routed or named in `PENDING`. `PENDING`
 *      names the module and export that implements each operation, and the tests check
 *      both directions.
 *
 * The served and unserved totals are printed by the last test, derived from the two
 * lists.
 *
 * It does not assert that an operation works. `contract.test.ts` and the conformance
 * suite do that against a running server. This only asks whether a request for the
 * operation would reach a handler.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { operations } from '../../test/harness/contract.ts';
import { buildRoutes } from './routes.ts';
import { Pool } from '../ledger/db.ts';

/**
 * An operation the contract declares and this server does not serve yet.
 *
 * `handler` names where it will come from. Null means no handler exists for it yet.
 */
type Pending = {
  operationId: string;
  owner: 'compute' | 'outputs' | 'payments' | 'agents' | 'dashboard' | 'books';
  handler: { module: string; export: string } | null;
  why: string;
};

/**
 * The operations `routes.ts` does not serve, and which part of the system each belongs
 * to. The count is printed by the last test in this file.
 *
 * The settlement write paths are listed with their handlers because the handlers exist.
 * Mounting them needs a full `SettlementContext`, and several of its ports have no
 * production implementation in this repository: a real `ChainClient`, `RateOracle`,
 * `SignatureVerifier` and `TreasurySigner`, and Postgres adapters for the stores that
 * currently exist only in memory in `src/payments/testing/stores.ts`.
 */
const PENDING: readonly Pending[] = [
  /* ---- Payments: the write paths, each waiting on a port --------------------------- */
  //
  // Every settlement read is mounted. What is left is write paths, and each waits on a
  // port that needs something outside this repository: a KMS, an RPC endpoint, a gas
  // source.
  { operationId: 'createTopupIntent', owner: 'payments',
    handler: { module: '../payments/topups.ts', export: 'createTopupIntentHandler' },
    why: 'needs ChainClient and FeeOracle; settlementContext throws until they exist' },
  { operationId: 'submitTopupAuthorization', owner: 'payments',
    handler: { module: '../payments/topups.ts', export: 'submitTopupAuthorizationHandler' },
    why: 'SignatureVerifier is implementable now via src/auth/eip712.ts; still needs ChainClient to settle' },
  { operationId: 'createPayout', owner: 'payments',
    handler: { module: '../payments/payouts.ts', export: 'createPayoutHandler' },
    why: 'needs TreasurySigner, ChainClient and FeeOracle' },

  /* Machines and outputs: `buildRoutes` composes `buildComputeRoutes` and
     `buildOutputRoutes`, so all of their operations are served. */

  /* ---- The public pages. ---------------------------------------------------------- */
  { operationId: 'getPublicMeter', owner: 'dashboard', handler: null, why: 'served with the dashboard' },
  { operationId: 'getBooksSummary', owner: 'books', handler: null, why: 'part of the public books' },
  { operationId: 'getBooksTimeseries', owner: 'books', handler: null, why: 'part of the public books' },
  { operationId: 'getBooksProductLines', owner: 'books', handler: null, why: 'part of the public books' },
  { operationId: 'listBuybacks', owner: 'books', handler: null, why: 'part of the public books' },
  { operationId: 'getSupply', owner: 'books', handler: null, why: 'part of the public books' },
];

/**
 * Handlers that exist, are not routed, and should not be.
 *
 * Empty. Receipts are read by `routes.ts` and by nothing else. The list stays as a
 * mechanism: a duplicate handler kept for a reason is declared here, and the test below
 * fails if an entry outlives the handler it names.
 */
const SUPERSEDED: readonly { export: string; module: string; why: string }[] = [];

/**
 * One comparable key for a route and for a contract operation.
 *
 * The contract templates a parameter as `{key_id}` where a route writes `:key_id`, and
 * `openapi.yaml` spells a method lowercase where a route spells it `GET`. Both are
 * normalised here.
 */
function key(method: string, path: string): string {
  return `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`;
}

function servedRoutes(): Set<string> {
  // The handlers are never called here, so the pool is never used. It is built without
  // connecting, which keeps this test independent of a database.
  const pool = Pool.fromUrl('postgresql://unused:unused@127.0.0.1:1/unused', { max: 1 });
  const routes = buildRoutes({ pool, auth: { ipSalt: 'coverage' } });
  return new Set(routes.map((route) => key(route.method, route.pattern)));
}

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

const served = servedRoutes();
const contract = operations();
const pendingById = new Map(PENDING.map((entry) => [entry.operationId, entry]));

describe('every operation in the contract is served or owned', () => {
  test('nothing is unaccounted for', () => {
    const orphans = contract
      .filter((op) => !served.has(key(op.method, op.path)))
      .filter((op) => !pendingById.has(op.operationId))
      .map((op) => `${op.operationId} (${op.method} ${op.path})`);

    assert.deepEqual(
      orphans,
      [],
      'these operations have no route and no owner — add a route, or a PENDING entry ' +
        'naming the session whose they are:\n  ' + orphans.join('\n  '),
    );
  });

  test('nothing is served that the contract does not declare', () => {
    const declared = new Set(contract.map((op) => key(op.method, op.path)));
    const undeclared = [...served].filter((route) => !declared.has(route));
    assert.deepEqual(
      undeclared,
      [],
      'a route serving no operation is a surface nobody agreed to',
    );
  });

  test('no operation is both served and pending', () => {
    const stale = PENDING.filter((entry) => {
      const op = contract.find((candidate) => candidate.operationId === entry.operationId);
      return op !== undefined && served.has(key(op.method, op.path));
    }).map((entry) => entry.operationId);

    assert.deepEqual(stale, [], 'these are routed now; delete their PENDING entries');
  });

  test('every PENDING entry names an operation that exists', () => {
    const unknown = PENDING.filter(
      (entry) => !contract.some((op) => op.operationId === entry.operationId),
    ).map((entry) => entry.operationId);
    assert.deepEqual(unknown, [], 'a PENDING entry for an operation the contract dropped');
  });

  test('every PENDING entry says whose it is and why', () => {
    for (const entry of PENDING) {
      assert.match(entry.owner, /^[a-z]+$/, `${entry.operationId} needs an owner`);
      assert.ok(entry.why.trim().length > 10, `${entry.operationId} needs a reason`);
    }
  });
});

describe('a handler with no route is a failure', () => {
  /**
   * The subject is the inventory. Every exported handler factory in the subsystems is
   * either referenced by a file that mounts routes or declared in `PENDING` with an
   * owner and a reason. A new handler that is neither fails this test.
   *
   * It reads source text rather than importing, so a handler is counted whether or not
   * its module can be loaded, and nothing here has an import side effect.
   */
  const SUBSYSTEMS = ['payments', 'chain', 'receipts', 'machines', 'outputs', 'agents'];

  function exportedHandlers(): { name: string; file: string }[] {
    const found: { name: string; file: string }[] = [];
    for (const subsystem of SUBSYSTEMS) {
      const dir = join(SRC, subsystem);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
        const text = readFileSync(join(dir, file), 'utf8');
        for (const match of text.matchAll(/^export (?:async )?function (\w*Handler)\b/gm)) {
          found.push({ name: match[1]!, file: `${subsystem}/${file}` });
        }
      }
    }
    return found;
  }

  const declared = new Set([
    ...PENDING.filter((entry) => entry.handler !== null).map((entry) => entry.handler!.export),
    ...SUPERSEDED.map((entry) => entry.export),
  ]);
  /**
   * Every file that mounts routes, not just `routes.ts`: a subsystem that owns routes
   * exports its own builder and `routes.ts` spreads it.
   *
   * This is a text search, so it cannot tell a name in a comment from a use.
   */
  const ROUTE_SOURCES = [
    join(SRC, 'api', 'routes.ts'),
    join(SRC, 'outputs', 'routes.ts'),
  ].filter((file) => existsSync(file));
  const routesSource = ROUTE_SOURCES.map((file) => readFileSync(file, 'utf8')).join('\n');

  test('every handler is either routed or declared pending, with an owner', () => {
    const stranded = exportedHandlers()
      .filter((handler) => !routesSource.includes(handler.name))
      .filter((handler) => !declared.has(handler.name))
      .map((handler) => `${handler.name} (src/${handler.file})`);

    assert.deepEqual(
      stranded,
      [],
      'these handlers are merged and nothing can reach them. Add a route in routes.ts, ' +
        'or a PENDING entry naming the session whose they are and why it is not mounted ' +
        'yet:\n  ' + stranded.join('\n  '),
    );
  });

  test('every declared handler still exists', () => {
    // The other direction: a PENDING entry naming an export that is gone is stale.
    const missing: string[] = [];
    for (const entry of PENDING) {
      if (entry.handler === null) continue;
      const file = join(SRC, entry.handler.module.replace(/^\.\.\//, ''));
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      if (!text.includes(`export function ${entry.handler.export}`)) {
        missing.push(`${entry.operationId} -> ${entry.handler.export} in ${entry.handler.module}`);
      }
    }
    assert.deepEqual(missing, [], 'PENDING names handlers that no longer exist');
  });

  test('every superseded handler still exists', () => {
    // An entry whose handler has been removed is stale and should be removed with it.
    const gone = SUPERSEDED.filter((entry) => {
      const file = join(SRC, entry.module.replace(/^\.\.\//, ''));
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      return !text.includes(`export function ${entry.export}`);
    }).map((entry) => entry.export);
    assert.deepEqual(gone, [], 'these handlers are gone; delete their SUPERSEDED entries');
  });

  test('prints the declared gap and covers every pending entry', () => {
    // The numbers are counted, not typed.
    const byOwner = new Map<string, string[]>();
    for (const entry of PENDING) {
      const merged = entry.handler === null ? '' : ' [merged]';
      byOwner.set(entry.owner, [
        ...(byOwner.get(entry.owner) ?? []),
        `${entry.operationId}${merged}`,
      ]);
    }
    const lines = [...byOwner.entries()]
      .sort()
      .map(([owner, ids]) => `  ${owner}: ${ids.join(', ')}`)
      .join('\n');
    const merged = PENDING.filter((entry) => entry.handler !== null).length;
    const servedOps = contract.filter((op) => served.has(key(op.method, op.path))).length;
    console.log(
      `${servedOps} of ${contract.length} operations in spec/openapi.yaml are served. ` +
        `${PENDING.length} are not (${merged} merged and unreachable), by owner:\n${lines}`,
    );

    // The report has to cover the inventory. A grouping bug that dropped an owner would
    // understate the gap.
    for (const entry of PENDING) {
      assert.ok(
        lines.includes(entry.operationId),
        `${entry.operationId} is missing from the printed inventory`,
      );
    }
  });
});
