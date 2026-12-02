/**
 * The ledger's view of the database.
 *
 * A one-file re-export so that nothing in `src/ledger` imports a connection, a socket or
 * a pool directly. `charge()` takes a `Queryable` and never opens anything: that is what
 * makes `spec/ledger.md` §7.2's "it does not call a provider, an RPC, an HTTP endpoint or
 * a clock" true of the database too, and it is what lets the property test hand the same
 * function sixty connections at once.
 */

export type { Queryable, Transaction, BalanceRow, Row, QueryResult } from '../db/pool.ts';
export { Pool, transaction, lockBalance, MONEY_ISOLATION } from '../db/pool.ts';
export { PgError, SQLSTATE, isRetryable } from '../db/pool.ts';
