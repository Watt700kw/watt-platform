/**
 * The table-driven test `spec/errors.md` §12.4 asks for.
 *
 * "A table-driven test asserts, for every code in this document, that the status matches
 * column 2. That test is what keeps this file true."
 *
 * So it reads the document, in both directions: a code in `errors.md` that is missing
 * from `ERROR_SPECS` fails, and a code in `ERROR_SPECS` that the document does not
 * define fails too.
 *
 * It also reads the Ledger column of §2. A code marked `none` is a promise that zero
 * postings were written. Four cases are asserted individually so that a change to one
 * of them fails with its own name rather than inside a loop.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ERROR_CODES,
  ERROR_SPECS,
  FIELD_CODES,
  WattError,
  apiKeyDisabled,
  errors,
  fieldInvalid,
  idempotencyInFlight,
  idempotencyKeyReuse,
  insufficientBalance,
  internalError,
  isWattError,
  ledgerGuaranteeFor,
  notAnInteger,
  rateLimited,
  scopeInsufficient,
  sessionRequired,
  spendCapExceeded,
  statusFor,
  validationFailed,
  walletFrozen,
  type ErrorCode,
  type LedgerGuarantee,
} from './errors.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const errorsMd = readFileSync(join(repoRoot, 'spec', 'errors.md'), 'utf8');

type DocumentedCode = { code: string; status: number; ledger: LedgerGuarantee };

/** The `| \`code\` | 401 | none | ... |` rows of §3 onward. */
function documentedCodes(): DocumentedCode[] {
  const rows: DocumentedCode[] = [];
  const pattern = /^\|\s*`([a-z][a-z0-9_]*)`\s*\|\s*(\d{3})\s*\|\s*([^|]+?)\s*\|/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(errorsMd)) !== null) {
    const ledgerText = match[3]!.replace(/\*\*/g, '').trim();
    const ledger: LedgerGuarantee =
      ledgerText === 'none' || ledgerText === 'charged' || ledgerText === 'reversed'
        ? ledgerText
        : 'unspecified';
    rows.push({ code: match[1]!, status: Number(match[2]!), ledger });
  }
  return rows;
}

const documented = documentedCodes();

describe('every code in spec/errors.md is in this module, with its status', () => {
  test('the document defines the codes this test thinks it does', () => {
    // If the table format in errors.md changes and this regex matches nothing, every
    // test below would pass vacuously.
    assert.ok(documented.length >= 70, `only found ${documented.length} codes in errors.md`);
    assert.ok(documented.some((row) => row.code === 'spend_cap_exceeded'));
    assert.ok(documented.some((row) => row.code === 'internal_error'));
  });

  for (const row of documented) {
    test(`${row.code} is ${row.status}`, () => {
      assert.ok(
        (ERROR_CODES as string[]).includes(row.code),
        `spec/errors.md defines ${row.code} and src/api/errors.ts does not`,
      );
      assert.equal(
        statusFor(row.code as ErrorCode),
        row.status,
        `${row.code} must be ${row.status}, per column 2 of spec/errors.md`,
      );
    });
  }

  test('no code here is absent from the document', () => {
    const inDocument = new Set(documented.map((row) => row.code));
    const extra = ERROR_CODES.filter((code) => !inDocument.has(code));
    assert.deepEqual(extra, [], 'this server can return codes the contract does not name');
  });

  test('every code matches the shape openapi.yaml validates against', () => {
    for (const code of ERROR_CODES) {
      assert.match(code, /^[a-z][a-z0-9_]{2,63}$/, `${code} does not match the ErrorCode pattern`);
    }
  });

  test('every status is one spec/errors.md §11 permits', () => {
    const permitted = new Set([
      400, 401, 402, 403, 404, 405, 409, 410, 412, 413, 415, 422, 429, 451, 500, 501, 502, 503,
    ]);
    for (const code of ERROR_CODES) {
      assert.ok(permitted.has(statusFor(code)), `${code} is ${statusFor(code)}, which §11 does not list`);
    }
  });
});

describe('the money guarantee in §2 holds for every code', () => {
  for (const row of documented) {
    test(`${row.code} leaves the ledger ${row.ledger}`, () => {
      assert.equal(
        ledgerGuaranteeFor(row.code as ErrorCode),
        row.ledger,
        `the Ledger column of spec/errors.md says ${row.code} is ${row.ledger}`,
      );
    });
  }

  // Asserted by name, so a regression says which promise broke.
  test('spend_cap_exceeded charges nothing', () => {
    assert.equal(ledgerGuaranteeFor('spend_cap_exceeded'), 'none');
  });

  test('insufficient_balance charges nothing', () => {
    assert.equal(ledgerGuaranteeFor('insufficient_balance'), 'none');
  });

  test('instance_start_failed charges nothing', () => {
    assert.equal(ledgerGuaranteeFor('instance_start_failed'), 'none');
  });

  test('output_failed is reversed, because outputs charge at quote time', () => {
    assert.equal(ledgerGuaranteeFor('output_failed'), 'reversed');
    assert.equal(ledgerGuaranteeFor('output_blocked'), 'reversed');
  });

  test('an output read too early is charged, because it is not a failure', () => {
    assert.equal(ledgerGuaranteeFor('output_not_ready'), 'charged');
    assert.equal(ledgerGuaranteeFor('output_expired'), 'charged');
  });
});

describe('spend_cap_exceeded is 402, never 429', () => {
  test('so an agent can tell "out of budget" from "slow down"', () => {
    assert.equal(statusFor('spend_cap_exceeded'), 402);
    assert.notEqual(statusFor('spend_cap_exceeded'), statusFor('rate_limited'));
    assert.equal(statusFor('rate_limited'), 429);
  });

  test('it carries no Retry-After', () => {
    const error = spendCapExceeded({
      apiKeyId: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      dailyCapUc: 1000000,
      spentTodayUc: 940000,
      requestedUc: 120000,
      resetsAt: '2026-11-28T00:00:00.000Z',
    });
    assert.equal(error.retryAfterSeconds, null);
    assert.equal(error.status, 402);
    assert.deepEqual(error.details, {
      api_key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      daily_cap_uc: 1000000,
      spent_today_uc: 940000,
      requested_uc: 120000,
      remaining_uc: 60000,
      resets_at: '2026-11-28T00:00:00.000Z',
    });
  });

  test('its message says the budget does not come back', () => {
    const error = spendCapExceeded({
      apiKeyId: 'key_x',
      dailyCapUc: 1000000,
      spentTodayUc: 1000000,
      requestedUc: 1,
      resetsAt: '2026-11-28T00:00:00.000Z',
    });
    assert.match(error.message, /balance comes back, the day's budget does not/);
  });
});

describe('the envelope', () => {
  test('carries code, message, details, request_id, retry_after_seconds and docs', () => {
    const error = insufficientBalance({ balanceUc: 420000, heldUc: 0, requiredUc: 2162000 });
    const body = error.toBody('req_01JDPQ7W8Z4X0V9M3K2YT6B5AC');
    assert.deepEqual(body, {
      error: {
        code: 'insufficient_balance',
        message: 'Your balance is $0.4200 and this costs $2.1620.',
        details: {
          balance_uc: 420000,
          held_uc: 0,
          available_uc: 420000,
          required_uc: 2162000,
        },
        request_id: 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        retry_after_seconds: null,
        docs: 'https://watt.locker/docs/errors#insufficient_balance',
      },
    });
  });

  test('available_uc is balance minus held, which is what can be spent', () => {
    const error = insufficientBalance({ balanceUc: 4199475, heldUc: 60000, requiredUc: 5000000 });
    assert.equal(error.details?.['available_uc'], 4139475);
  });

  test('a message is truncated to 240 characters rather than sent long', () => {
    const error = errors.bad_request('x'.repeat(400));
    assert.equal(error.toBody('req_x').error.message.length, 240);
  });

  test('internal_error carries no details and never the cause', () => {
    const cause = new Error('connect ECONNREFUSED 10.0.0.5:5432');
    const error = internalError(cause);
    assert.equal(error.cause, cause, 'the cause is kept for the log');
    const body = error.toBody('req_x');
    assert.equal(body.error.details, null);
    assert.equal(body.error.message, 'Something went wrong on our side.');
    assert.ok(!JSON.stringify(body).includes('10.0.0.5'), 'the body must not leak an internal host');
  });

  test('even details handed to internal_error explicitly are dropped', () => {
    // §1.1 rule 5 is enforced at serialisation rather than at each call site.
    const error = new WattError('internal_error', 'oops', { details: { sql: 'SELECT 1' } });
    assert.equal(error.toBody('req_x').error.details, null);
  });

  test('display amounts truncate rather than round, like the ledger does', () => {
    // 1_999_999 uc is $1.9999, never $2.00. A message must not show a user more money
    // than they have (spec/ledger.md §12).
    const error = insufficientBalance({ balanceUc: 1999999, heldUc: 0, requiredUc: 2000000 });
    assert.match(error.message, /\$1\.9999/);
  });

  test('a large amount is grouped for a human', () => {
    const error = insufficientBalance({ balanceUc: 0, heldUc: 0, requiredUc: 1234567890 });
    assert.match(error.message, /\$1,234\.5678/);
  });
});

describe('the factories', () => {
  test('there is one per code, and it produces that code', () => {
    for (const code of ERROR_CODES) {
      const factory = errors[code];
      assert.equal(typeof factory, 'function', `no factory for ${code}`);
      const error = factory('message');
      assert.ok(isWattError(error));
      assert.equal(error.code, code);
      assert.equal(error.status, ERROR_SPECS[code].status);
    }
  });

  test('validation_failed is the only one that lists several problems', () => {
    const error = validationFailed([
      { path: 'amount_uc', code: 'below_minimum', message: 'at least $5', min: 5000000 },
      { path: 'asset', code: 'not_in_enum', message: 'USDG or ETH' },
    ]);
    assert.equal(error.status, 422);
    const fields = error.details?.['fields'] as unknown[];
    assert.equal(fields.length, 2);
    assert.deepEqual(fields[0], {
      path: 'amount_uc',
      code: 'below_minimum',
      message: 'at least $5',
      min: 5000000,
    });
  });

  test('a validation failure with no fields is a programming error, not a 422', () => {
    assert.throws(() => validationFailed([]), /at least one field problem/);
  });

  test('every field code is one of the fixed set in §4', () => {
    for (const code of FIELD_CODES) {
      const error = fieldInvalid('x', code, 'nope');
      const fields = error.details?.['fields'] as FieldProblemLike[];
      assert.equal(fields[0]?.code, code);
    }
  });

  test('not_an_integer is a field code', () => {
    const error = notAnInteger('amount_uc');
    assert.equal(error.status, 422);
    const fields = error.details?.['fields'] as FieldProblemLike[];
    assert.equal(fields[0]?.code, 'not_an_integer');
    assert.equal(fields[0]?.path, 'amount_uc');
  });

  test('a nested path survives, because that is how the edge walk reports one', () => {
    const fields = notAnInteger('items[2].amount_uc').details?.['fields'] as FieldProblemLike[];
    assert.equal(fields[0]?.path, 'items[2].amount_uc');
  });

  test('api_key_disabled is 403 and distinct from api_key_invalid', () => {
    const error = apiKeyDisabled('2026-11-27T14:03:00.000Z');
    assert.equal(error.code, 'api_key_disabled');
    assert.equal(error.status, 403);
    assert.equal(statusFor('api_key_invalid'), 401);
    assert.match(error.message, /switched off by its owner/);
  });

  test('a scope failure says what was needed and what was granted', () => {
    const error = scopeInsufficient('outputs:write', ['outputs:read']);
    assert.deepEqual(error.details, {
      required_scope: 'outputs:write',
      granted_scopes: ['outputs:read'],
    });
  });

  /**
   * `deepEqual` on the entire `details`, not a field at a time. A field-at-a-time
   * assertion passes when a field is added, and the field that would be added here is a
   * scope list. §3's row forbids both `required_scope` and `granted_scopes`.
   */
  test('session_required names no scope, neither needed nor held', () => {
    const error = sessionRequired('Creating an API key');
    assert.equal(error.code, 'session_required');
    assert.equal(error.status, 403);
    assert.deepEqual(error.details, { required_credential: 'session' });
    assert.match(error.message, /^Creating an API key needs a signed-in session\./);
  });

  test('idempotency_key_reuse does not return the stored response', () => {
    const error = idempotencyKeyReuse('2026-11-27T14:00:00.000Z', 'a'.repeat(64));
    assert.equal(error.status, 409);
    assert.equal(error.details?.['original_request_digest'], `sha256:${'a'.repeat(64)}`);
    assert.match(error.message, /Use a new key for new work/);
  });

  test('idempotency_request_in_flight asks for a retry in two seconds', () => {
    const error = idempotencyInFlight();
    assert.equal(error.retryAfterSeconds, 2);
    assert.equal(error.details?.['retry_after_seconds'], 2);
  });

  test('wallet_frozen carries the contact a user can act on', () => {
    const error = walletFrozen('2026-11-27T14:00:00.000Z');
    assert.equal(error.details?.['contact'], 'abuse@watt.locker');
    assert.equal(error.status, 403);
  });

  test('rate_limited mirrors its retry into both the body and the header value', () => {
    const error = rateLimited({ scope: 'api_key', limit: 60, windowSeconds: 60, retryAfterSeconds: 12 });
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 12);
    assert.equal(error.details?.['retry_after_seconds'], 12);
  });

  test('a message never contains a provider slug, SQL or an internal host', () => {
    // §1.1 rule 4, checked on every message this module can produce on its own.
    const produced = [
      insufficientBalance({ balanceUc: 1, heldUc: 0, requiredUc: 2 }),
      spendCapExceeded({
        apiKeyId: 'key_x',
        dailyCapUc: 1,
        spentTodayUc: 1,
        requestedUc: 1,
        resetsAt: 'x',
      }),
      internalError(new Error('SELECT * FROM balances')),
      apiKeyDisabled('x'),
      walletFrozen('x'),
      idempotencyInFlight(),
    ];
    for (const error of produced) {
      const serialised = JSON.stringify(error.toBody('req_x'));
      assert.ok(!/SELECT|INSERT|supplier-name|127\.0\.0\.1/i.test(serialised), serialised);
    }
  });
});

type FieldProblemLike = { path: string; code: string; message: string };
