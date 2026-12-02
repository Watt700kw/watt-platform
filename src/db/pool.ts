/**
 * The database: a pool, the transaction helper every money write runs inside, and the
 * decoding rules that keep money integral.
 *
 * This is an adapter over the `pg` driver. It does five things the driver does not do by
 * default, each of which is a money defect if it is missing.
 *
 * ## 1. `bigint` arrives as a string
 *
 * `pg`'s default parser for `int8` returns the characters, not a number, because a
 * 64-bit integer does not always fit in a JS double. `spec/ledger.md` §2.1 chooses
 * `number` anyway, because a `bigint` cannot be `JSON.stringify`'d, and guards the
 * choice. `decodeInteger` is that guard, installed as the parser for every integer OID,
 * so a value beyond `Number.MAX_SAFE_INTEGER` throws here rather than being rounded.
 *
 * Every money column in this schema is `bigint`, so without this the ledger would be
 * doing arithmetic on strings: `'100' + 25` is `'10025'`.
 *
 * ## 2. `double precision` arrives as a float
 *
 * `pg` parses `float4`/`float8` to a JS number and hands `numeric` back as a string.
 * `spec/data-model.md` §1.3 says no column in this schema has any of those types, and
 * `test/harness/schema.test.ts` asserts it against the live catalog. All three are forced
 * to strings here, so if one ever appears the next line of code fails loudly instead of
 * doing float arithmetic on money.
 *
 * ## 3. A timestamp arrives as a `Date`
 *
 * `pg` parses `date`, `timestamp` and `timestamptz` into JS `Date` objects. They are kept
 * as text here: `rows.ts`'s `timestamp()` asserts a string, and `toIso` normalises
 * PostgreSQL's `+00` into the `+00:00` that `Date.parse` accepts. `timestamptz(3)` values
 * decide a receipt's UTC hour bucket (§8.1) and are compared for equality on replay. Text
 * has one representation; a `Date` round-trip has several.
 *
 * ## 4. A non-integer parameter must be refused, not rounded
 *
 * PostgreSQL stores `2.5` into a `bigint NOT NULL CHECK (>= 0)` as 3, silently, rounding
 * away from zero, which is the direction §3 forbids (§2.2). A column type will not catch
 * it and the request-edge walk cannot see a value computed in process, so every parameter
 * is checked before it is sent.
 *
 * ## 5. `release()` does not roll back
 *
 * Returning a connection to the pool sends nothing and inspects nothing, so whatever
 * transaction state a caller left behind is inherited by the next caller to draw that
 * connection. One body that opened a transaction and threw would leave a pool that
 * reports healthy connections and answers every statement with
 * `25P02 current transaction is aborted`. `withConnection` makes that safe; see its
 * comment.
 *
 * ## What the spec fixes
 *
 * §5: one call to `charge()` or `refund()` is one transaction containing all of its
 * writes, or none of them happened. §5.1: the isolation level, the three-attempt retry
 * budget, and the lock order `balances` → `api_key_daily_spend` → `holds` → everything
 * else. `lockBalance()` is the only way to take the first lock.
 */

import { DatabaseError, Pool as DriverPool, types, type PoolClient } from 'pg';

export type Row = Record<string, unknown>;

export type QueryResult<T extends Row = Row> = {
  readonly rows: T[];
  /** Rows affected, as the server reported them. `null` when it reported nothing. */
  readonly rowCount: number | null;
  /** `INSERT`, `UPDATE`, `BEGIN` … as the CommandComplete tag names it. */
  readonly command: string;
};

/** A database error, with `code` carrying the SQLSTATE. */
export { DatabaseError as PgError };

export class PgDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PgDecodeError';
  }
}

/* ------------------------------------------------------------------ decoding */

/** The type OIDs this product's schema actually produces. */
const OID = {
  int8: 20,
  int2: 21,
  int4: 23,
  float4: 700,
  float8: 701,
  date: 1082,
  timestamp: 1114,
  timestamptz: 1184,
  numeric: 1700,
} as const;

/**
 * An integer column, as a safe JS integer.
 *
 * §2.1 chooses `number` over `bigint` and pays for it with a hard guard. This is that
 * guard, at the one place every row passes through.
 */
function decodeInteger(text: string): number {
  if (!/^-?\d+$/.test(text)) {
    throw new PgDecodeError(`an integer column arrived as "${text}"`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new PgDecodeError(
      `a column holds ${text}, which is outside the safe integer range; ` +
        'spec/ledger.md §2 caps every quantity at Number.MAX_SAFE_INTEGER',
    );
  }
  return value;
}

/** Leaves the text alone. See notes 2 and 3 in the header. */
function keepAsText(text: string): string {
  return text;
}

/**
 * Installs the parsers above.
 *
 * `setTypeParser` is process-global in the driver, so the guarantee holds for every
 * connection, including ones this module did not open. `pool.test.ts` asserts each
 * parser, because a missing one is silent: the ledger would concatenate strings or round
 * floats and no type would complain.
 */
export function installTypeParsers(): void {
  types.setTypeParser(OID.int2, decodeInteger);
  types.setTypeParser(OID.int4, decodeInteger);
  types.setTypeParser(OID.int8, decodeInteger);
  types.setTypeParser(OID.float4, keepAsText);
  types.setTypeParser(OID.float8, keepAsText);
  types.setTypeParser(OID.numeric, keepAsText);
  types.setTypeParser(OID.date, keepAsText);
  types.setTypeParser(OID.timestamp, keepAsText);
  types.setTypeParser(OID.timestamptz, keepAsText);
}

installTypeParsers();

/**
 * Refuses a parameter the schema cannot hold exactly.
 *
 * Only `number` is checked, because it is the only type that can be silently wrong: a
 * string goes to a text column as itself, a `Date` and a Buffer are the driver's to
 * serialise, and an object becomes `jsonb`. See note 4 in the header.
 */
function assertParams(params: readonly unknown[]): readonly unknown[] {
  for (const [index, value] of params.entries()) {
    if (typeof value !== 'number') continue;
    if (!Number.isFinite(value)) {
      throw new PgDecodeError(`parameter $${index + 1} is ${String(value)}`);
    }
    if (!Number.isInteger(value)) {
      throw new PgDecodeError(
        `parameter $${index + 1} is ${value}, and this schema has no fractional column; ` +
          'PostgreSQL would round it into a bigint rather than refuse it (spec/ledger.md §2.2)',
      );
    }
  }
  return params;
}

/* ------------------------------------------------------------- SQLSTATE codes */

/** The SQLSTATEs this product reasons about. */
export const SQLSTATE = {
  /** Serialisation failure. Retried with jitter — `spec/ledger.md` §5.1. */
  serializationFailure: '40001',
  /** Deadlock detected. Retried on the same terms. */
  deadlockDetected: '40P01',
  /** Unique violation. The replay guards are built on this. */
  uniqueViolation: '23505',
  /** A `CHECK` refused the row. `balances_nonneg` and friends arrive this way. */
  checkViolation: '23514',
  foreignKeyViolation: '23503',
  notNullViolation: '23502',
  undefinedTable: '42P01',
  /** Raised by the append-only trigger on `ledger_entries`. */
  raiseException: 'P0001',
  /** A row lock not granted within `lock_timeout`, or at once under `NOWAIT`. */
  lockNotAvailable: '55P03',
} as const;

/**
 * Whether retrying the whole transaction could succeed.
 *
 * §5.1 fixes the retry budget at three attempts, and a retry is safe because the
 * idempotency key makes the whole call replay-safe. Only the two codes that mean the
 * database aborted the transaction are retryable. A check violation or a unique
 * violation means the data is wrong, and retrying it would loop.
 */
export function isRetryable(error: unknown): boolean {
  if (!(error instanceof DatabaseError)) return false;
  return (
    error.code === SQLSTATE.serializationFailure || error.code === SQLSTATE.deadlockDetected
  );
}

/* ----------------------------------------------------------------- queryables */

/** What a statement runs against. A pool, a pooled connection and a transaction all fit. */
export type Queryable = {
  query<T extends Row = Row>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>>;
  one<T extends Row = Row>(sql: string, params?: readonly unknown[]): Promise<T | null>;
};

async function runQuery<T extends Row>(
  client: { query: (config: { text: string; values: unknown[] }) => Promise<unknown> },
  sql: string,
  params: readonly unknown[],
): Promise<QueryResult<T>> {
  const result = (await client.query({
    text: sql,
    values: [...assertParams(params)],
  })) as { rows: T[]; rowCount: number | null; command: string };
  return { rows: result.rows, rowCount: result.rowCount, command: result.command };
}

async function runOne<T extends Row>(
  client: { query: (config: { text: string; values: unknown[] }) => Promise<unknown> },
  sql: string,
  params: readonly unknown[],
): Promise<T | null> {
  const result = await runQuery<T>(client, sql, params);
  if (result.rows.length > 1) {
    throw new Error(`pg: expected at most one row, got ${result.rows.length}`);
  }
  return result.rows[0] ?? null;
}

export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

export type TransactionOptions = {
  /** Defaults to `read committed`. See MONEY_ISOLATION for why that is the money level. */
  readonly isolation?: IsolationLevel;
  /** Attempts after the first. Defaults to 3, per `spec/ledger.md` §5.1. */
  readonly retries?: number;
  readonly readOnly?: boolean;
};

/**
 * The isolation level every money transaction runs at.
 *
 * `spec/ledger.md` §5.1 offers two configurations, `SERIALIZABLE` or `REPEATABLE READ`
 * plus `SELECT … FOR UPDATE`, to satisfy one requirement: two concurrent charges must not
 * both read the same balance and both succeed. This uses a third configuration that
 * satisfies it, `READ COMMITTED` plus `SELECT … FOR UPDATE`.
 *
 * Under `REPEATABLE READ`, a `SELECT … FOR UPDATE` against a row a concurrent transaction
 * has just committed does not wait and re-read; it aborts with `40001` (`pool.test.ts`,
 * "repeatable read turns the same contention into 40001"). The aborted attempt writes
 * nothing, so correctness holds, but contention on one wallet becomes serialisation
 * failures, and §5.1 fixes the retry budget at three. Sixteen concurrent charges on one
 * wallet, an ordinary meter tick racing an output, exhaust that budget and return an
 * error to a caller whose charge was valid.
 *
 * Under `READ COMMITTED`, the same `FOR UPDATE` blocks until the lock is free and then
 * re-reads the committed row, so the charges queue instead of failing. The requirement
 * holds because every money path takes the `balances` row lock first (§5.1's lock order):
 * all money movement for one wallet is serialised behind that one lock, and every read
 * after it sees the latest committed state.
 *
 * The retry policy stays as §5.1 writes it. `READ COMMITTED` does not remove deadlocks,
 * and a retry is still safe because the idempotency key makes the whole call replay-safe.
 */
export const MONEY_ISOLATION: IsolationLevel = 'read committed';

/**
 * A transaction handle.
 *
 * It is a `Queryable` and nothing more. There is no `commit()` or `rollback()`:
 * `transaction()` decides both, so a caller cannot commit a half-written money change.
 */
export class Transaction implements Queryable {
  readonly #client: PoolClient;
  #finished = false;

  constructor(client: PoolClient) {
    this.#client = client;
  }

  async query<T extends Row = Row>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    // Rejects rather than throws, so a caller's `.catch` sees the failure.
    if (this.#finished) throw new Error('pg: this transaction has already finished');
    return runQuery<T>(this.#client, sql, params);
  }

  async one<T extends Row = Row>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
    if (this.#finished) throw new Error('pg: this transaction has already finished');
    return runOne<T>(this.#client, sql, params);
  }

  /** @internal Called by `transaction()` once the outcome is decided. */
  finish(): void {
    this.#finished = true;
  }
}

/** A checked-out connection, for the one caller that needs statements off a transaction. */
export type Connection = Queryable;

export type PoolOptions = {
  readonly connectionString: string;
  /** Maximum live connections. The property test wants many; a server has a limit. */
  readonly max?: number;
  /** Milliseconds to wait for a free connection before giving up. */
  readonly acquireTimeoutMs?: number;
  /**
   * Where a failure that belongs to no query is reported, almost always a connection
   * that died while idle in the pool. Defaults to a throttled `console.error`. A sink
   * that throws is swallowed, because it runs inside an EventEmitter's `error` handler.
   */
  readonly onConnectionError?: (error: Error) => void;
};

/** At most one idle-connection failure is printed per window, with a count of the rest. */
const CONNECTION_ERROR_WINDOW_MS = 10_000;

/**
 * The default destination for an idle-connection failure.
 *
 * The `[db]` prefix follows the `[safety]` prefix `src/safety/ratelimit/limiter.ts` uses,
 * so each subsystem has one string to search a log for.
 */
function reportConnectionError(error: Error, suppressed: number): void {
  const rest =
    suppressed === 0
      ? ''
      : ` (and ${suppressed} more in the last ${CONNECTION_ERROR_WINDOW_MS}ms, not printed)`;
  console.error(`[db] a pooled connection failed outside any query${rest}: ${error.message}`);
}

/**
 * Wraps a sink so a flapping database cannot flood the log, without losing the fact that
 * it is flapping.
 *
 * A database restarting in a loop produces one failure per reconnect per connection.
 * The first failure in a window is reported immediately; the rest are counted, and the
 * count is included in the next line that is printed.
 *
 * `now` is an argument so tests do not sleep.
 */
export function throttleReports(
  sink: (error: Error, suppressed: number) => void,
  options: { readonly windowMs?: number; readonly now?: () => number } = {},
): (error: Error) => void {
  const windowMs = options.windowMs ?? CONNECTION_ERROR_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  let reportedAt: number | null = null;
  let suppressed = 0;

  return (error: Error): void => {
    const at = now();
    if (reportedAt !== null && at - reportedAt < windowMs) {
      suppressed += 1;
      return;
    }
    reportedAt = at;
    const dropped = suppressed;
    suppressed = 0;
    sink(error, dropped);
  };
}

/**
 * Wraps a sink so its own failure cannot escape.
 *
 * The listener this guards runs on an EventEmitter's `error` event, where a throw from
 * the handler becomes the uncaught exception the handler exists to prevent. There is
 * nowhere to report a failed reporter, so the failure is swallowed.
 */
export function neverThrows(sink: (error: Error) => void): (error: Error) => void {
  return (error: Error): void => {
    try {
      sink(error);
    } catch {
      // Deliberately empty. See the function comment.
    }
  };
}

/**
 * The backend's transaction status as it reports it with every `ReadyForQuery`.
 *
 * `I` idle, `T` inside a transaction block, `E` inside one that has failed and will
 * refuse every statement but `ROLLBACK`.
 */
export const TX_STATUS = { idle: 'I', open: 'T', failed: 'E' } as const;

/**
 * What the backend last said about this session's transaction status, or `null` when the
 * driver did not say in a form this understands.
 *
 * `pg` keeps the byte on the client as `_txStatus` and offers no public accessor, so this
 * reads a private field. An unrecognised value is reported as unknown, and every caller
 * below treats unknown as dirty, so a `pg` release that renames the field costs a
 * redundant `ROLLBACK` rather than a poisoned connection. `connection.test.ts` asserts
 * the field still carries these three values.
 *
 * The value is only trusted after a statement that succeeded. `pg` settles a successful
 * query from inside its own `ReadyForQuery` handler, after it stores the status, so the
 * status is current. It settles a rejected query when the `ErrorResponse` arrives, and
 * the `ReadyForQuery` carrying the new status may still be on the wire: after `BEGIN` and
 * a failing statement the field can still read `T` while the session is in `E`. The
 * failure path in `withConnection` therefore does not consult it.
 */
export function transactionStatus(client: PoolClient): string | null {
  const status = (client as unknown as { _txStatus?: unknown })._txStatus;
  return status === TX_STATUS.idle || status === TX_STATUS.open || status === TX_STATUS.failed
    ? status
    : null;
}

/**
 * Which way a `withConnection` body ended.
 *
 * Both outcomes are held rather than acted on, because the connection has to be cleaned
 * up and returned before either a value or an error leaves the function, and the cleanup
 * needs to know which way the body went.
 */
type Outcome<T> =
  | { readonly returned: true; readonly value: T }
  | { readonly returned: false; readonly error: unknown };

export class Pool implements Queryable {
  readonly #driver: DriverPool;

  constructor(options: PoolOptions) {
    this.#driver = new DriverPool({
      connectionString: options.connectionString,
      max: options.max ?? 10,
      connectionTimeoutMillis: options.acquireTimeoutMs ?? 30_000,
      // Set on every session. Timestamps cross this boundary as text: `toIso` parses
      // `2026-11-27 14:45:00+00` and §8.1 buckets receipts by UTC hour, so both settings
      // are required for correctness.
      //
      // `TimeZone`: a server in another zone renders the same instant as
      // `2026-11-27 11:45:00-03`. The instant is unchanged, but the hour bucket a receipt
      // lands in is read off this text.
      //
      // `DateStyle`: a non-default setting (`SQL`, `German`, `Postgres`) renders
      // `27/11/2026 14:45:00+00`, and `toIso` throws on the first timestamp read.
      //
      // Setting them here means the product does not depend on server configuration.
      options: '-c TimeZone=UTC -c DateStyle=ISO,MDY',
    });
    // A failure that belongs to no query arrives here: the database restarted, a
    // firewall dropped an idle socket, an operator cancelled a backend. Without a
    // listener Node turns an 'error' event into an uncaught exception and the process
    // exits.
    //
    // The listener reports the driver's message, so a connection that died in the pool
    // leaves a trace an operator can tie to latency and reconnects. It cannot throw
    // (`neverThrows`) and the default sink cannot flood (`throttleReports`). A caller
    // that supplies `onConnectionError` controls its own volume.
    this.#driver.on(
      'error',
      neverThrows(options.onConnectionError ?? throttleReports(reportConnectionError)),
    );
  }

  static fromUrl(url: string, extra: Omit<Partial<PoolOptions>, 'connectionString'> = {}): Pool {
    return new Pool({ connectionString: url, ...extra });
  }

  get size(): number {
    return this.#driver.totalCount;
  }

  get idleCount(): number {
    return this.#driver.idleCount;
  }

  async query<T extends Row = Row>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    return runQuery<T>(this.#driver, sql, params);
  }

  async one<T extends Row = Row>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
    return runOne<T>(this.#driver, sql, params);
  }

  /**
   * Runs `body` on one connection, outside any transaction.
   *
   * The session is idle before the client is released, whichever way the body went. The
   * driver does not ensure this: `pg`'s `release()` returns the client to the idle set
   * without inspecting the session and without sending `ROLLBACK` or `DISCARD`.
   *
   * A body that ran `BEGIN` and then threw would otherwise release a client inside an
   * aborted transaction, and PostgreSQL answers every statement on such a session with
   * `25P02 current transaction is aborted`. The pool would report healthy connections and
   * refuse all work until the process restarted. On the `max: 1` pool `migrateTo` builds,
   * or the server's own pool in `src/api/index.ts`, one failing migration would be enough.
   *
   * A body that opened a transaction and returned normally would release a client with
   * that transaction still open. The next caller's statements would join it: reading
   * uncommitted rows, holding its locks, and liable to be rolled back by whoever ended
   * the block.
   *
   * Returning while a transaction is open is also a contract violation, since
   * `transaction()` is for work that needs one, so that case rolls back and fails.
   * Rolling back and returning the value would report success for discarded work; the
   * migration runner would then record a migration whose DDL was rolled back.
   */
  async withConnection<T>(body: (connection: Connection) => Promise<T>): Promise<T> {
    const client = await this.#driver.connect();

    let outcome: Outcome<T>;
    try {
      outcome = {
        returned: true,
        value: await body({
          query: (sql, params = []) => runQuery(client, sql, params),
          one: (sql, params = []) => runOne(client, sql, params),
        } as Connection),
      };
    } catch (error: unknown) {
      outcome = { returned: false, error };
    }

    // A body that threw is always rolled back, because after a rejected query the
    // status on the client can still be the one from before the failure; see
    // `transactionStatus`. If no transaction was open, the cost is a
    // `WARNING: there is no transaction in progress` in the server log. On the success
    // path the status is exact, so the common case adds no round trip.
    const dirty = outcome.returned ? transactionStatus(client) !== TX_STATUS.idle : true;

    if (dirty) {
      try {
        await client.query('ROLLBACK');
        client.release();
      } catch (rollbackError: unknown) {
        // The connection is unusable and must not go back to the idle set, as on the
        // rollback path in `transaction()`.
        client.release(rollbackError as Error);
      }
    } else {
      client.release();
    }

    // The body's own error takes precedence over the contract error below: it is the
    // cause, and masking it would hide why the transaction was still open.
    if (!outcome.returned) throw outcome.error;
    if (dirty) {
      throw new Error(
        'pg: the withConnection body returned with a transaction still open on the ' +
          'connection, and it has been rolled back — so nothing it did after BEGIN ' +
          'survives, and this call fails rather than report success for discarded work. ' +
          'withConnection runs statements outside a transaction; use transaction() for ' +
          'work that needs one, or COMMIT inside the body.',
      );
    }
    return outcome.value;
  }

  /** @internal For `transaction()`, which needs the same client across statements. */
  async acquire(): Promise<PoolClient> {
    return this.#driver.connect();
  }

  async end(): Promise<void> {
    await this.#driver.end();
  }
}

const BEGIN: Record<IsolationLevel, string> = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

/** How long to wait before attempt `n`. Full jitter, so retries do not convoy. */
function backoffMs(attempt: number, jitter: () => number): number {
  const ceiling = 5 * 2 ** Math.min(attempt, 6);
  return Math.floor(jitter() * ceiling) + 1;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * Runs `body` inside one transaction, retrying a serialisation failure.
 *
 * `body` either returns, in which case the transaction commits, or throws, in which case
 * it rolls back. A caller cannot commit half of it: `spec/ledger.md` §5 says "if any of
 * those fails, none of them happened".
 *
 * A retried attempt runs `body` again from the top. That is safe because every money
 * call carries an idempotency key and re-reads its own state inside the transaction
 * (§5.1). A body must not keep state between attempts, which is why it takes the
 * transaction as an argument rather than closing over one.
 */
export async function transaction<T>(
  pool: Pool,
  body: (tx: Transaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const isolation = options.isolation ?? MONEY_ISOLATION;
  const retries = options.retries ?? 3;
  const jitter = () => Math.random();

  let lastError: unknown = new Error('pg: transaction never ran');

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const client = await pool.acquire();
    const tx = new Transaction(client);
    let began = false;
    try {
      const begin = options.readOnly === true ? `${BEGIN[isolation]} READ ONLY` : BEGIN[isolation];
      await client.query(begin);
      began = true;
      const value = await body(tx);
      await client.query('COMMIT');
      tx.finish();
      client.release();
      return value;
    } catch (error: unknown) {
      tx.finish();
      lastError = error;
      if (began) {
        try {
          await client.query('ROLLBACK');
          client.release();
        } catch (rollbackError: unknown) {
          // The connection is unusable. `release(error)` tells the driver to discard it
          // rather than return a connection stuck inside an aborted transaction to the
          // idle set.
          client.release(rollbackError as Error);
        }
      } else {
        client.release();
      }

      if (isRetryable(error) && attempt < retries) {
        await sleep(backoffMs(attempt, jitter));
        continue;
      }
      throw error;
    }
  }

  throw lastError;
}

/**
 * Takes the first lock in the global order: the wallet's `balances` row.
 *
 * Every money path starts here, which is how the lock order in §5.1 is enforced.
 * Creating the row at zero when it is absent is part of `charge()`'s step 4 and is done
 * with an upsert so two concurrent first charges cannot both insert.
 */
export async function lockBalance(tx: Queryable, walletId: string): Promise<BalanceRow> {
  await tx.query(
    `INSERT INTO balances (wallet_id) VALUES ($1) ON CONFLICT (wallet_id) DO NOTHING`,
    [walletId],
  );
  const row = await tx.one<BalanceRow>(
    `SELECT wallet_id, balance_uc, held_uc, refundable_uc,
            lifetime_charged_uc, lifetime_credited_uc, version
       FROM balances
      WHERE wallet_id = $1
      FOR UPDATE`,
    [walletId],
  );
  if (row === null) {
    throw new Error(`pg: the balances row for ${walletId} vanished between insert and lock`);
  }
  return row;
}

export type BalanceRow = {
  wallet_id: string;
  balance_uc: number;
  held_uc: number;
  refundable_uc: number;
  lifetime_charged_uc: number;
  lifetime_credited_uc: number;
  version: number;
};

/** The same URL pointing at a different database. For throwaway test databases. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}
