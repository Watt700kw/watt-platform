/**
 * Payments and on-chain settlement.
 *
 * Top-ups in USDG and ETH, payouts, x402, and the read side of receipts, deposits and
 * seals.
 *
 * ## What this module does not do
 *
 * It does not move money. Under `spec/ledger.md` rule 6 the ledger's operations are the
 * only paths money moves through, and nothing in here writes `ledger_entries`,
 * `ledger_postings` or `balances`. Every amount goes through `LedgerPort`, which the
 * ledger implements; see `ledger-port.ts`.
 *
 * It does not route. Handlers are plain functions over a `Caller` and a parsed body,
 * returning a status and a value, and `src/api` mounts them.
 *
 * It does not read a clock, an environment variable, a database or an RPC of its own.
 * All four are fields on `SettlementContext`, so a test can arrange a reorg, a replay
 * or a twelve-block confirmation directly.
 *
 * `testing/` is test support and is not exported from here.
 */

export * from './errors.ts';
export * from './money.ts';
export * from './ledger-port.ts';
export * from './ports.ts';
export * from './context.ts';
export * from './guards.ts';
export * from './idempotency.ts';
export * from './views.ts';
export * from './topups.ts';
export * from './payouts.ts';
export * from './x402.ts';
export * from './receipts-api.ts';
// The PostgreSQL adapters and the composition root `createApp` calls.
export * from './pg/stores.ts';
export * from './pg/context.ts';
