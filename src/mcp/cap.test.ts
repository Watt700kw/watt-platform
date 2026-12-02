/**
 * The spend cap, end to end.
 *
 * An agent with a $1 daily cap tries to spend $5 and ends the day having spent exactly
 * $1, with no partial charge and no charge on any refused call.
 *
 * The scenario runs twice against the same upstream, once in each pre-flight mode:
 *
 * - `preflight: 'off'`: every attempt is sent and the server refuses. This tests the
 *   server-side guarantee.
 * - `preflight: 'cap'`: the gateway refuses once it knows the budget is gone. This shows
 *   the optimisation changes the number of round trips and not the money outcome.
 *
 * Both must end on the same figures. A pre-flight check that changed what was spent
 * would be a second source of truth about money, which `spec/ledger.md` rule 6 forbids.
 *
 * The upstream is `testing/cap-ledger.ts`, which implements `spec/ledger.md` §7.1
 * steps 6–10 and §9.1 step 7. `test/harness/mock.ts` cannot be used because it has no
 * ledger.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { validate, explain } from '../../test/harness/jsonschema.ts';
import { contract, operation } from '../../test/harness/contract.ts';

import { WattClient } from './client.ts';
import { textOf } from './protocol.ts';
import { resetModelCache, toolHost } from './tools.ts';
import { formatUc } from './format.ts';
import type { PreflightMode } from './config.ts';
import { startCapLedger, type CapLedger } from './testing/cap-ledger.ts';

const DOLLAR = 1_000_000;
const NOW = new Date('2026-11-27T14:02:20.118Z');

/** `clip · 5s` at five units: 40_000 uc each, so $0.20 an output. */
const PRICE_PER_OUTPUT_UC = 200_000;
/** Twenty attempts of $0.20 is $5.00 of intent against a $1.00 cap. */
const ATTEMPTS = 25;

type Run = {
  ledger: CapLedger;
  succeeded: number;
  refused: number;
  statuses: number[];
  codes: Array<string | null>;
};

async function spendFiveDollarsAgainstAOneDollarCap(preflight: PreflightMode): Promise<Run> {
  resetModelCache();
  const ledger = await startCapLedger({
    dailyCapUc: 1 * DOLLAR,
    balanceUc: 10 * DOLLAR, // Ample balance, so the cap is the only limit.
    now: () => NOW,
  });

  const host = toolHost({
    client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
    preflight,
    signer: null,
    x402MaxPriceUc: null,
    now: () => NOW,
  });

  let succeeded = 0;
  let refused = 0;
  const statuses: number[] = [];
  const codes: Array<string | null> = [];

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const result = await host.call('watt_make_output', {
      model: 'clip-5s',
      prompt: `a short clip, number ${attempt}`,
      unit_count: 5,
      max_price_uc: PRICE_PER_OUTPUT_UC,
    });

    if (result.isError === true) {
      refused += 1;
      statuses.push(result.structuredContent?.['http_status'] as number);
      codes.push((result.structuredContent?.['error'] as { code: string }).code);
    } else {
      succeeded += 1;
      statuses.push(201);
      codes.push(null);
    }
  }

  return { ledger, succeeded, refused, statuses, codes };
}

for (const preflight of ['off', 'cap'] as const) {
  describe(`a $1 daily cap, trying to spend $5 (preflight: ${preflight})`, () => {
    it('ends the day having spent exactly $1', async () => {
      const run = await spendFiveDollarsAgainstAOneDollarCap(preflight);
      try {
        const spent = run.ledger.spentTodayUc();

        // Exactly $1, not approximately.
        assert.equal(spent, 1 * DOLLAR, `spent ${formatUc(spent)}, expected $1.0000`);
        assert.equal(formatUc(spent, 4), '$1.0000');

        // $5.00 of intent went in.
        assert.equal(ATTEMPTS * PRICE_PER_OUTPUT_UC, 5 * DOLLAR);

        // Five outputs at $0.20 is the whole dollar; the other twenty were refused.
        assert.equal(run.succeeded, 5);
        assert.equal(run.refused, 20);

        // Every refusal was the money code, at the money status.
        assert.deepEqual(
          [...new Set(run.codes.filter((c) => c !== null))],
          ['spend_cap_exceeded'],
        );
        assert.deepEqual([...new Set(run.statuses)], [201, 402]);

        // Never a 429: that would tell a well-behaved agent to wait and retry, which
        // against a daily cap means retrying until midnight.
        assert.ok(!run.statuses.includes(429), 'a cap must never be reported as a rate limit');
        assert.ok(
          !run.ledger.requests.some((r) => r.status === 429),
          'the server never rate-limited either',
        );
      } finally {
        await run.ledger.stop();
      }
    });

    it('writes no posting for a refused call', async () => {
      const run = await spendFiveDollarsAgainstAOneDollarCap(preflight);
      try {
        // No posting at all, rather than a charge and a refund. The cap check runs
        // inside the charge transaction, before any posting. spec/errors.md §2.
        const charges = run.ledger.postings.filter((p) => p.kind === 'charge');
        const refunds = run.ledger.postings.filter((p) => p.kind === 'refund');
        assert.equal(charges.length, 5);
        assert.equal(refunds.length, 0);
        assert.equal(run.ledger.postings.length, 5);

        const total = charges.reduce((sum, p) => sum + p.amount_uc, 0);
        assert.equal(total, 1 * DOLLAR);
        for (const posting of charges) assert.equal(posting.amount_uc, PRICE_PER_OUTPUT_UC);
      } finally {
        await run.ledger.stop();
      }
    });

    it('leaves the balance down by exactly $1', async () => {
      const run = await spendFiveDollarsAgainstAOneDollarCap(preflight);
      try {
        assert.equal(run.ledger.balanceUc(), 10 * DOLLAR - 1 * DOLLAR);
      } finally {
        await run.ledger.stop();
      }
    });

    it('never lets the day’s spend pass the cap', async () => {
      const run = await spendFiveDollarsAgainstAOneDollarCap(preflight);
      try {
        // Invariant I9 from spec/ledger.md §11, as this layer can observe it: no key is
        // ever charged past its cap within one UTC day, under any interleaving.
        for (const posting of run.ledger.postings) {
          assert.ok(
            posting.spent_after_uc <= run.ledger.dailyCapUc(),
            `spend reached ${posting.spent_after_uc} against a cap of ${run.ledger.dailyCapUc()}`,
          );
        }
        // The spend is also monotonic: a decrease would mean a refund gave budget back.
        const spends = run.ledger.postings.map((p) => p.spent_after_uc);
        for (let i = 1; i < spends.length; i += 1) {
          assert.ok(spends[i]! >= spends[i - 1]!, 'the day’s spend went backwards');
        }
      } finally {
        await run.ledger.stop();
      }
    });
  });
}

describe('the pre-flight check', () => {
  it('reaches the same money outcome either way, with fewer round trips', async () => {
    const withCheck = await spendFiveDollarsAgainstAOneDollarCap('cap');
    const without = await spendFiveDollarsAgainstAOneDollarCap('off');
    try {
      assert.equal(withCheck.ledger.spentTodayUc(), without.ledger.spentTodayUc());
      assert.equal(withCheck.ledger.balanceUc(), without.ledger.balanceUc());
      assert.equal(withCheck.succeeded, without.succeeded);
      assert.equal(withCheck.refused, without.refused);

      const postsWith = withCheck.ledger.requests.filter(
        (r) => r.method === 'POST' && r.path === '/v1/outputs',
      ).length;
      const postsWithout = without.ledger.requests.filter(
        (r) => r.method === 'POST' && r.path === '/v1/outputs',
      ).length;

      assert.equal(postsWithout, ATTEMPTS, 'with no pre-flight, every attempt is sent');
      assert.ok(
        postsWith < postsWithout,
        `the pre-flight check should save round trips: ${postsWith} vs ${postsWithout}`,
      );
      // Only the five attempts that spend are sent. Once the pre-flight check has read
      // the budget and found it gone, attempts 6 to 25 are refused without being sent,
      // so the 402 the agent sees for them must be identical to the server's.
      assert.equal(postsWith, 5);
    } finally {
      await withCheck.ledger.stop();
      await without.ledger.stop();
    }
  });
});

describe('a refund does not return the day’s budget', () => {
  /**
   * `spec/ledger.md` §9.1 step 7: if a refund gave budget back, a key with a $1 cap could
   * spend $5 by failing four outputs. The public wording is "your balance comes back,
   * the day's budget does not".
   */
  it('refuses a fifth output after four failed and refunded ones', async () => {
    resetModelCache();
    const ledger = await startCapLedger({
      dailyCapUc: 1 * DOLLAR,
      balanceUc: 10 * DOLLAR,
      now: () => NOW,
      // Every one of the four breaks after the charge, so every one is refunded.
      failPrompts: ['break 1', 'break 2', 'break 3', 'break 4'],
    });

    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => NOW,
      });

      // Four outputs at $0.25 each. All four fail and are refunded.
      for (let i = 1; i <= 4; i += 1) {
        const result = await host.call('watt_make_output', {
          model: 'clip-5s',
          prompt: `break ${i}`,
          unit_count: 6, // 240_000 uc
          max_price_uc: 240_000,
        });
        assert.equal(result.isError, true, `attempt ${i} should have failed at the provider`);
        assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'output_failed');
      }

      // The balance came back in full: 4 charges of 240_000, 4 refunds of 240_000.
      assert.equal(ledger.balanceUc(), 10 * DOLLAR);
      assert.equal(ledger.postings.filter((p) => p.kind === 'charge').length, 4);
      assert.equal(ledger.postings.filter((p) => p.kind === 'refund').length, 4);

      // The day's budget did not. 960_000 of 1_000_000 is spent and stays spent.
      assert.equal(ledger.spentTodayUc(), 960_000);

      // So a fifth output of $0.24 is refused, even though the balance is untouched.
      const fifth = await host.call('watt_make_output', {
        model: 'clip-5s',
        prompt: 'the fifth one',
        unit_count: 6,
        max_price_uc: 240_000,
      });
      assert.equal(fifth.isError, true);
      const error = fifth.structuredContent?.['error'] as { code: string; message: string };
      assert.equal(error.code, 'spend_cap_exceeded');
      assert.equal(fifth.structuredContent?.['http_status'], 402);
      assert.equal(ledger.spentTodayUc(), 960_000, 'the refused call must spend nothing');
      assert.equal(ledger.balanceUc(), 10 * DOLLAR, 'and must not touch the balance');

      // The remaining $0.04 of budget is still usable: a cheap output succeeds.
      const cheap = await host.call('watt_make_output', {
        model: 'clip-5s',
        prompt: 'one unit',
        unit_count: 1, // 40_000 uc, exactly the remainder
        max_price_uc: 40_000,
      });
      assert.notEqual(cheap.isError, true, textOf(cheap));
      assert.equal(ledger.spentTodayUc(), 1 * DOLLAR, 'and that lands exactly on the cap');
    } finally {
      await ledger.stop();
    }
  });

  it('tells the agent so in the fixed product wording', async () => {
    resetModelCache();
    const ledger = await startCapLedger({
      dailyCapUc: 1 * DOLLAR,
      balanceUc: 10 * DOLLAR,
      now: () => NOW,
    });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => NOW,
      });
      const budget = await host.call('watt_budget', {});
      assert.match(textOf(budget), /Your balance comes back\. The day.s budget does not\./);
      assert.equal(budget.structuredContent?.['refund_restores_budget'], false);
      assert.equal(budget.structuredContent?.['daily_cap_uc'], 1 * DOLLAR);
      assert.equal(budget.structuredContent?.['remaining_today_uc'], 1 * DOLLAR);
      assert.equal(budget.structuredContent?.['resets_at'], '2026-11-28T00:00:00.000Z');
    } finally {
      await ledger.stop();
    }
  });
});

describe('the kill switch', () => {
  it('stops every tool with api_key_disabled, not api_key_invalid', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 1 * DOLLAR, balanceUc: 10 * DOLLAR, now: () => NOW });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => NOW,
      });

      const before = await host.call('watt_make_output', {
        model: 'clip-5s',
        prompt: 'before the switch',
        max_price_uc: 40_000,
      });
      assert.notEqual(before.isError, true);

      ledger.setEnabled(false);

      for (const [tool, args] of [
        ['watt_budget', {}],
        ['watt_balance', {}],
        ['watt_make_output', { model: 'clip-5s', prompt: 'after the switch', max_price_uc: 40_000 }],
      ] as const) {
        const result = await host.call(tool, args as Record<string, unknown>);
        assert.equal(result.isError, true, tool);
        const error = result.structuredContent?.['error'] as { code: string };
        // `api_key_disabled`, not `api_key_invalid`: an agent operator needs to tell a
        // wrong key from a key a human has switched off. spec/errors.md §3.
        assert.equal(error.code, 'api_key_disabled', tool);
        assert.equal(result.structuredContent?.['http_status'], 403, tool);
        assert.equal(
          (result.structuredContent?.['retry'] as { retryable: boolean }).retryable,
          false,
          `${tool}: a pulled switch is not a transient condition`,
        );
      }

      // No money moved while the key was disabled.
      assert.equal(ledger.spentTodayUc(), 40_000);
    } finally {
      await ledger.stop();
    }
  });
});

describe('the cap-ledger fixture answers what the contract declares', () => {
  /**
   * The fixture is a test double. These tests check that it answers only what the
   * contract allows, so the tests above do not pass against a shape no real server
   * sends.
   */
  const root = contract();

  async function check(path: string, operationId: string, status: string, init?: RequestInit): Promise<void> {
    const ledger = await startCapLedger({ dailyCapUc: 1 * DOLLAR, balanceUc: 10 * DOLLAR, now: () => NOW });
    try {
      const response = await fetch(`${ledger.url}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${ledger.apiKey}`, ...(init?.headers ?? {}) },
      });
      assert.equal(String(response.status), status, `${operationId} returned ${response.status}`);
      assert.ok(response.headers.get('x-request-id') !== null, 'every response carries X-Request-Id');

      const schema = operation(operationId).responses[status]?.schema ?? null;
      assert.ok(schema !== null, `the contract declares no ${status} body for ${operationId}`);
      const body: unknown = await response.json();
      const violations = validate(body, schema, { root });
      assert.deepEqual(violations, [], `${operationId} ${status}: ${explain(violations)}`);
    } finally {
      await ledger.stop();
    }
  }

  it('serves a conformant /v1/models', () => check('/v1/models', 'listModels', '200'));
  it('serves a conformant /v1/me', () => check('/v1/me', 'getMe', '200'));
  it('serves a conformant /v1/balance', () => check('/v1/balance', 'getBalance', '200'));
  it('serves a conformant key usage', () =>
    check('/v1/keys/key_01JDPQ7W8Z4X0V9M3K2YT6B5AC/usage', 'getApiKeyUsage', '200'));

  it('serves a conformant 201 and a conformant 402', async () => {
    const ledger = await startCapLedger({ dailyCapUc: 200_000, balanceUc: 10 * DOLLAR, now: () => NOW });
    try {
      const body = JSON.stringify({ model: 'clip-5s', prompt: 'a clip', unit_count: 5 });
      const headers = {
        authorization: `Bearer ${ledger.apiKey}`,
        'content-type': 'application/json',
      };

      const createdSchema = operation('createOutput').responses['201']?.schema;
      const refusedSchema = operation('createOutput').responses['402']?.schema;
      assert.ok(createdSchema != null && refusedSchema != null, 'the contract declares both bodies');

      const created = await fetch(`${ledger.url}/v1/outputs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'conformance-first-0001' },
        body,
      });
      assert.equal(created.status, 201);
      assert.deepEqual(validate(await created.json(), createdSchema, { root }), []);

      // The cap is now fully spent, so the next call is the 402.
      const refused = await fetch(`${ledger.url}/v1/outputs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'conformance-second-002' },
        body,
      });
      assert.equal(refused.status, 402);
      const violations = validate(await refused.json(), refusedSchema, { root });
      assert.deepEqual(violations, [], explain(violations));
    } finally {
      await ledger.stop();
    }
  });
});
