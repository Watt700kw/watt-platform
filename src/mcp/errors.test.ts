/**
 * The error surface, checked against `spec/errors.md` rather than a copy of it. If the
 * spec's tables change, these tests fail.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import {
  chargedUcFor,
  errorFromResponse,
  freshAttemptWithSameKey,
  gatewayError,
  LEDGER_EFFECT,
  LOCAL_ERROR_STATUS,
  retryAdvice,
  WattError,
} from './errors.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Every `| `code` | <status> |` pair in the spec's tables.
 *
 * The document is read directly because a hand-maintained copy of eighty codes would
 * drift, and a wrong status for `spend_cap_exceeded` is a product bug.
 */
function statusesFromSpec(): Map<string, number> {
  const markdown = readFileSync(join(repoRoot, 'spec', 'errors.md'), 'utf8');
  const found = new Map<string, number>();
  for (const line of markdown.split('\n')) {
    if (!line.trimStart().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    for (let i = 0; i + 1 < cells.length; i += 1) {
      const code = /^`([a-z][a-z0-9_]{2,63})`$/.exec(cells[i] ?? '');
      const status = /^(\d{3})$/.exec(cells[i + 1] ?? '');
      if (code !== null && status !== null) found.set(code[1]!, Number(status[1]));
    }
  }
  return found;
}

describe('the status of every code this layer raises', () => {
  const spec = statusesFromSpec();

  it('finds status codes in the spec', () => {
    assert.ok(spec.size > 60, `only found ${spec.size} codes in spec/errors.md`);
  });

  it('agrees with spec/errors.md for every entry', () => {
    for (const [code, status] of Object.entries(LOCAL_ERROR_STATUS)) {
      const expected = spec.get(code);
      assert.notEqual(expected, undefined, `${code} is not in spec/errors.md`);
      assert.equal(status, expected, `${code}: this layer says ${status}, the spec says ${expected}`);
    }
  });

  it('refuses to raise a code it has no status for', () => {
    assert.throws(() => gatewayError('made_up_code', 'nope'), /spec\/errors\.md/);
  });

  it('has a status for every code the layer raises', () => {
    // `gatewayError` throws a plain Error for a code it has no status for, and a tool
    // handler reports that as `internal_error`, so a missing entry would turn a clear
    // `ssh_key_invalid` into a generic failure. Scanning the source for the literals
    // catches a missing entry here.
    const sources = readdirSync(join(repoRoot, 'src', 'mcp'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => readFileSync(join(repoRoot, 'src', 'mcp', f), 'utf8'));

    const raised = new Set<string>();
    for (const source of sources) {
      for (const match of source.matchAll(/gatewayError\(\s*'([a-z][a-z0-9_]{2,63})'/g)) {
        raised.add(match[1]!);
      }
    }

    assert.ok(raised.size > 10, `only found ${raised.size} raised codes; did the scan break?`);
    for (const code of raised) {
      assert.ok(
        code in LOCAL_ERROR_STATUS,
        `${code} is raised by this layer and has no entry in LOCAL_ERROR_STATUS`,
      );
    }
  });
});

/** Every `| `code` | <status> | <ledger> |` triple in the spec's tables. */
function ledgerEffectsFromSpec(): Map<string, string> {
  const markdown = readFileSync(join(repoRoot, 'spec', 'errors.md'), 'utf8');
  const found = new Map<string, string>();
  for (const line of markdown.split('\n')) {
    if (!line.trimStart().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    for (let i = 0; i + 2 < cells.length; i += 1) {
      const code = /^`([a-z][a-z0-9_]{2,63})`$/.exec(cells[i] ?? '');
      const status = /^(\d{3})$/.exec(cells[i + 1] ?? '');
      if (code === null || status === null) continue;
      found.set(code[1]!, (cells[i + 2] ?? '').replace(/\*/g, '').trim());
    }
  }
  return found;
}

describe('what the ledger did, per code', () => {
  const spec = ledgerEffectsFromSpec();

  it('agrees with the money guarantee table in spec/errors.md', () => {
    for (const [code, effect] of Object.entries(LEDGER_EFFECT)) {
      const declared = spec.get(code);
      assert.notEqual(declared, undefined, `${code} is not in spec/errors.md`);
      // "see below" is the spec's entry for internal_error: a 500 says nothing about the
      // ledger, and this layer reports that as `unknown` rather than zero.
      const expected = declared === 'see below' ? 'unknown' : declared;
      assert.equal(effect, expected, `${code}: this layer says ${effect}, the spec says ${declared}`);
    }
  });

  it('has the documented effect for the cap, the balance, a failed start and a failed output', () => {
    assert.equal(LEDGER_EFFECT['spend_cap_exceeded'], 'none');
    assert.equal(LEDGER_EFFECT['insufficient_balance'], 'none');
    assert.equal(LEDGER_EFFECT['instance_start_failed'], 'none');
    assert.equal(LEDGER_EFFECT['output_failed'], 'reversed');
  });

  it('reports a reversed charge as costing the caller nothing', () => {
    // The net to the user is zero. The provider cost stays and appears in the public
    // books. A status heuristic would call this 502 "charged".
    assert.equal(chargedUcFor('output_failed', 'api'), 0);
    assert.equal(chargedUcFor('output_blocked', 'api'), 0);
  });

  it('reports a 409 that charged nothing as charging nothing', () => {
    // instance_start_failed is a 409 where the machine never answered, so nothing was
    // charged and there is nothing to refund. A status heuristic gets this wrong too.
    assert.equal(chargedUcFor('instance_start_failed', 'api'), 0);
  });

  it('reports the cost of a 500 as unknown', () => {
    assert.equal(chargedUcFor('internal_error', 'api'), null);
  });

  it('always reports zero for a failure this layer raised itself', () => {
    // No request was sent, so nothing can have been charged, whatever the code.
    assert.equal(chargedUcFor('internal_error', 'gateway'), 0);
    assert.equal(chargedUcFor('output_not_ready', 'gateway'), 0);
  });

  it('has an entry for every code it can raise locally', () => {
    for (const code of Object.keys(LOCAL_ERROR_STATUS)) {
      assert.ok(code in LEDGER_EFFECT, `${code} has a status here but no ledger effect`);
    }
  });
});

describe('spend_cap_exceeded', () => {
  it('is 402 and not 429', () => {
    assert.equal(LOCAL_ERROR_STATUS['spend_cap_exceeded'], 402);
    assert.equal(statusesFromSpec().get('spend_cap_exceeded'), 402);
    assert.notEqual(LOCAL_ERROR_STATUS['spend_cap_exceeded'], 429);
  });

  it('is never retryable, so a well-behaved agent stops instead of waiting', () => {
    const advice = retryAdvice(402, 'spend_cap_exceeded');
    assert.equal(advice.retryable, false);
    assert.equal(advice.afterSeconds, null);
    assert.match(advice.reason, /not a rate limit/);
  });

  it('is told apart from rate_limited, which is retryable', () => {
    const limited = retryAdvice(429, 'rate_limited', 12);
    assert.equal(limited.retryable, true);
    assert.equal(limited.afterSeconds, 12);
  });

  it('carries the figures an agent needs to decide to stop', () => {
    const error = gatewayError('spend_cap_exceeded', 'out of budget', {
      daily_cap_uc: 1_000_000,
      spent_today_uc: 1_000_000,
      requested_uc: 40_000,
      remaining_uc: 0,
      resets_at: '2026-11-28T00:00:00.000Z',
    });
    assert.equal(error.status, 402);
    assert.equal(error.details?.['remaining_uc'], 0);
    assert.equal(error.origin, 'gateway');
  });
});

describe('insufficient_balance', () => {
  it('is 402 and not retryable', () => {
    assert.equal(LOCAL_ERROR_STATUS['insufficient_balance'], 402);
    assert.equal(retryAdvice(402, 'insufficient_balance').retryable, false);
  });
});

describe('retrying with the same idempotency key', () => {
  it('is a fresh attempt only for the statuses the ledger does not store', () => {
    // spec/ledger.md §6.3: >= 500 is not stored; 503 and 429 are likewise not stored.
    assert.equal(freshAttemptWithSameKey(500), true);
    assert.equal(freshAttemptWithSameKey(502), true);
    assert.equal(freshAttemptWithSameKey(503), true);
    assert.equal(freshAttemptWithSameKey(429), true);
    assert.equal(freshAttemptWithSameKey(422), false);
    assert.equal(freshAttemptWithSameKey(402), false);
    assert.equal(freshAttemptWithSameKey(409), false);
  });

  it('is required while the first attempt is in flight', () => {
    const advice = retryAdvice(409, 'idempotency_request_in_flight', null);
    assert.equal(advice.retryable, true);
    assert.equal(advice.sameIdempotencyKey, true);
    assert.equal(advice.afterSeconds, 2);
  });

  it('tells an agent to use a new key for a transient 409 that is stored', () => {
    const advice = retryAdvice(409, 'machine_unavailable', 60);
    assert.equal(advice.retryable, true);
    assert.equal(advice.sameIdempotencyKey, false);
    assert.match(advice.reason, /new Idempotency-Key/);
  });
});

describe('parsing a response', () => {
  const headers = (init: Record<string, string>): Headers => new Headers(init);

  it('reads the envelope', () => {
    const error = errorFromResponse(
      402,
      headers({ 'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC' }),
      JSON.stringify({
        error: {
          code: 'spend_cap_exceeded',
          message: 'out of budget',
          details: { remaining_uc: 0 },
          request_id: 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AD',
          retry_after_seconds: null,
        },
      }),
    );
    assert.equal(error.code, 'spend_cap_exceeded');
    assert.equal(error.status, 402);
    assert.equal(error.origin, 'api');
    // The id inside the body wins: on a replay it is the original request's, which is
    // the one a user should quote. spec/ledger.md §6.4.
    assert.equal(error.requestId, 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AD');
  });

  it('does not invent a meaning for a body that is not the envelope', () => {
    const error = errorFromResponse(500, headers({}), '<html>gateway timeout</html>');
    assert.equal(error.code, 'internal_error');
    assert.equal(error.details, null);
    assert.match(error.message, /not the WATT error envelope/);
  });

  it('ignores a Retry-After that is an HTTP date rather than seconds', () => {
    const error = errorFromResponse(
      429,
      headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }),
      JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }),
    );
    assert.equal(error.retryAfterSeconds, null);
  });

  it('prefers the integer in the body over the header', () => {
    const error = errorFromResponse(
      429,
      headers({ 'retry-after': '99' }),
      JSON.stringify({ error: { code: 'rate_limited', message: 'slow down', retry_after_seconds: 12 } }),
    );
    assert.equal(error.retryAfterSeconds, 12);
  });
});

describe('toBody', () => {
  it('round-trips the envelope so a tool result can hand over exactly what the API said', () => {
    const error = new WattError({
      code: 'output_failed',
      message: 'the provider broke it',
      status: 502,
      details: { output_id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC', refunded_uc: 3000 },
      requestId: 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    });
    assert.deepEqual(error.toBody().error.details, {
      output_id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      refunded_uc: 3000,
    });
  });
});
