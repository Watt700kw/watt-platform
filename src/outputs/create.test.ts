/**
 * The money guarantees on `POST /v1/outputs`, against a real PostgreSQL 16.
 *
 * Organised by the promise each group proves. The promises are published in
 * `spec/errors.md` §2 and are merge gates in `GATES.md`:
 *
 *   - G-24, first half. `prompt_rejected` writes zero postings, not a charge and a
 *     refund. The count is taken from `ledger_postings` itself rather than from a
 *     balance.
 *   - G-24, second half. A result-gate refusal leaves `refunded_uc = charged_uc`.
 *   - Failure injection. A broken output is never charged, and a charged output that
 *     later fails is refunded automatically.
 *   - The price on the button is the price charged, and a quote above `max_price_uc`
 *     charges nothing.
 *   - `spend_cap_exceeded` is 402 and costs nothing.
 *
 * The tests tally the books, account by account, and not only the balance. A refund
 * that credited the user but wrote no reversing `revenue` posting would leave the
 * balance correct, so each failure group checks `revenue` as well and asserts that a
 * reversing entry exists.
 *
 * Skipped when `DATABASE_URL` is unset. CI always sets it.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';


import { createWattServer } from '../api/http.ts';
import type { Queryable } from '../ledger/db.ts';
import { seedModelRecord } from '../models/testing.ts';
import { buildOutputRoutes } from './routes.ts';
import type { OutputsContext } from './context.ts';
import {
  apiKeyFor,
  dbContext,
  outputsFixture,
  postingCount,
  seedWallet,
  sessionFor as sessionForWallet,
  skipReason,
  topUp,
  type Fixture,
} from './testing/fixture.ts';
import { ScriptedModelProvider } from './testing/provider.ts';
import type { MemoryObjectStore, MemoryQuarantineStore } from './store.ts';
import type { ScreenerHarness } from './testing/fixture.ts';

const skip = skipReason();
let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await outputsFixture('create');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const AT = '2026-11-27T14:02:14.000Z';

type Harness = {
  ctx: OutputsContext;
  screening: ScreenerHarness;
  provider: ScriptedModelProvider;
  store: MemoryObjectStore;
  quarantine: MemoryQuarantineStore;
  post: (
    body: unknown,
    options?: { key?: string | null; token?: string; headers?: Record<string, string> },
  ) => Promise<{ status: number; body: unknown }>;
};

/**
 * A server, a session for the fixture's wallet, and a `post` that speaks HTTP.
 *
 * Driven over HTTP rather than by calling the handler, because that is the path a
 * client takes and because the order of checks under test includes the API middleware.
 */
async function harness(
  options: Parameters<typeof dbContext>[1] = {},
  walletId?: string,
): Promise<Harness> {
  const built = dbContext(fixture, options);
  const server = createWattServer({
    routes: buildOutputRoutes(built.ctx),
    now: () => new Date(built.ctx.clock.nowIso()),
    log: () => undefined,
  });
  const token = await sessionFor(walletId ?? fixture.walletId);

  return {
    ...built,
    post: async (body, callOptions = {}) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(callOptions.token === undefined
          ? { authorization: `Bearer ${token}` }
          : callOptions.token === ''
            ? {}
            : { authorization: `Bearer ${callOptions.token}` }),
        ...(callOptions.key === null
          ? {}
          : { 'Idempotency-Key': callOptions.key ?? `output-test-${String(keySeq++).padStart(4, '0')}` }),
        ...callOptions.headers,
      };
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers,
        body,
      });
      return { status: result.status, body: result.body };
    },
  };
}

let keySeq = 1;

const sessionFor = (walletId: string): Promise<string> => sessionForWallet(fixture, walletId);

/* ----------------------------------------------------------------- the books */

type Books = {
  userBalance: number;
  revenue: number;
  providerCost: number;
  providerPayable: number;
};

/**
 * Every posting on a wallet, totalled by account.
 *
 * A `revenue` figure that did not come back on a refund leaves the balance right and
 * the books wrong, and no invariant over `balances` can detect it.
 */
async function booksFor(db: Queryable, walletId: string): Promise<Books> {
  const result = await db.query(
    `SELECT p.account, sum(p.amount_uc)::bigint AS total
       FROM ledger_postings p
       JOIN ledger_entries e ON e.id = p.entry_id
      WHERE e.wallet_id = $1
      GROUP BY p.account`,
    [walletId],
  );
  const books: Books = { userBalance: 0, revenue: 0, providerCost: 0, providerPayable: 0 };
  for (const row of result.rows) {
    const total = Number(row['total']);
    switch (row['account']) {
      case 'user_balance':
        books.userBalance = total;
        break;
      case 'revenue':
        books.revenue = total;
        break;
      case 'provider_cost':
        books.providerCost = total;
        break;
      case 'provider_payable':
        books.providerPayable = total;
        break;
      default:
        break;
    }
  }
  return books;
}

async function outputRow(db: Queryable, outputId: string): Promise<Record<string, unknown>> {
  const row = await db.one('SELECT * FROM outputs WHERE id = $1', [outputId]);
  assert.ok(row !== null, `no output ${outputId}`);
  return row;
}

function errorOf(body: unknown): { code: string; details: Record<string, unknown> | null } {
  const error = (body as { error?: { code?: string; details?: Record<string, unknown> | null } })
    .error;
  assert.ok(error !== undefined, `not an error envelope: ${JSON.stringify(body)}`);
  return { code: error.code ?? '', details: error.details ?? null };
}

/* ------------------------------------------------------------- the happy path */

describe('one line in, one output back', { skip }, () => {
  test('the price on the button is the price charged', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);

    const before = await booksFor(fixture.pool, fixture.walletId);
    const response = await h.post({ model: 'picture-wide', prompt: 'a harbour at dawn' });

    assert.equal(response.status, 201, JSON.stringify(response.body));
    const output = response.body as Record<string, unknown>;
    // 3000 uc is $0.003, the published price, so it is pinned here.
    assert.equal(output['quoted_uc'], 3000);
    assert.equal(output['charged_uc'], 3000);
    assert.equal(output['refunded_uc'], 0);
    assert.equal(output['state'], 'ready');
    assert.equal(output['model'], 'picture-wide');
    assert.equal(output['file_url'], `/v1/outputs/${String(output['id'])}/file`);

    const after = await booksFor(fixture.pool, fixture.walletId);
    assert.equal(after.userBalance - before.userBalance, 3000, 'the user was debited 3000');
    assert.equal(after.revenue - before.revenue, -3000, 'revenue was credited 3000');
    // The provider cost posting is what makes margin derivable from the ledger alone
    // (`spec/ledger.md` §1 rule 4).
    const cost = seedModelRecord('picture-wide').providerCostUcPerUnit;
    assert.equal(after.providerCost - before.providerCost, cost);
    assert.equal(after.providerPayable - before.providerPayable, -cost);
  });

  test('both gates run, in order', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    await h.post({ model: 'picture-wide', prompt: 'a harbour at dawn' });

    assert.deepEqual(
      h.screening.calls,
      [
        { gate: 'prompt', modality: 'image' },
        { gate: 'result', modality: 'image' },
      ],
      'the prompt gate then the result gate, both of them, every time',
    );
  });

  test('the bytes are stored and served with the content type of the model', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    const created = await h.post({ model: 'picture-wide', prompt: 'a harbour at dawn' });
    const outputId = String((created.body as Record<string, unknown>)['id']);

    assert.equal(h.store.size, 1);
    const row = await outputRow(fixture.pool, outputId);
    assert.equal(row['content_type'], 'image/png');
    assert.equal(row['screening_state'], 'clear');
    assert.ok(Number(row['bytes']) > 0);
  });

  test('a clip is priced per five seconds and a voice script per hundred words', async () => {
    const h = await harness();
    await topUp(fixture, 10_000_000, AT);

    const clip = await h.post({ model: 'clip-5s', prompt: 'a kite', unit_count: 2 });
    assert.equal(clip.status, 201, JSON.stringify(clip.body));
    const clipPrice = seedModelRecord('clip-5s').priceUcPerUnit;
    assert.equal((clip.body as Record<string, unknown>)['quoted_uc'], clipPrice * 2);

    const script = Array.from({ length: 150 }, (_v, i) => `w${String(i)}`).join(' ');
    const voice = await h.post({ model: 'voice-100w', prompt: script });
    assert.equal(voice.status, 201, JSON.stringify(voice.body));
    const voicePrice = seedModelRecord('voice-100w').priceUcPerUnit;
    assert.equal((voice.body as Record<string, unknown>)['unit_count'], 2);
    assert.equal((voice.body as Record<string, unknown>)['quoted_uc'], voicePrice * 2);
  });
});

/* ------------------------------------------- G-24, first half: zero postings */

describe('G-24: prompt_rejected writes zero postings', { skip }, () => {
  test('a rejected prompt writes no posting', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening, provider: h.provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await postingCount(fixture.pool, walletId);
    assert.ok(before > 0, 'the top-up posted, so a zero afterwards would mean something');

    // Tier 1 on the shipped lexicon, which is the case that must cost nothing.
    h.screening.provider.script({ scores: { csam: 950 } });
    const response = await scoped.post({ model: 'picture-wide', prompt: 'anything at all' });

    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'prompt_rejected');

    const after = await postingCount(fixture.pool, walletId);
    assert.equal(after, before, 'not one posting was written by the refused request');
  });

  test('a rejected prompt leaves no outputs row', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    h.screening.provider.script({ scores: { csam: 950 } });
    await scoped.post({ model: 'picture-wide', prompt: 'anything at all' });

    const row = await fixture.pool.one(
      'SELECT count(*)::int AS n FROM outputs WHERE wallet_id = $1',
      [walletId],
    );
    assert.equal(row?.['n'], 0);
  });

  test('a rejected prompt never reaches the provider', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const provider = new ScriptedModelProvider();
    const scoped = await harness({ screening: h.screening, provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    h.screening.provider.script({ scores: { csam: 950 } });
    await scoped.post({ model: 'picture-wide', prompt: 'anything at all' });

    assert.equal(provider.calls.length, 0, 'nothing was generated, so nothing cost us anything');
  });

  test('a prompt-gate error, as distinct from a refusal, also costs nothing', async () => {
    /* `policy.md` §3.2: `error` refuses. The pipeline returns `error` for a timeout, a
     * malformed verdict, or an unsupported modality. The money consequence must be the
     * same as for a refusal, so that a vendor outage charges nobody. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await postingCount(fixture.pool, walletId);
    h.screening.provider.script({ failure: 'the vendor is down' });
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(response.status, 422);
    assert.equal(errorOf(response.body).code, 'prompt_rejected');
    assert.equal(await postingCount(fixture.pool, walletId), before);
  });
});

/* -------------------------------- G-24, second half: refunded_uc = charged_uc */

describe('G-24: a result-gate refusal leaves refunded_uc = charged_uc', { skip }, () => {
  test('the row says charged and refunded are equal, and the books agree', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening, provider: h.provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await booksFor(fixture.pool, walletId);
    // Clean prompt, refused result. `policy.md` §2: "a clean prompt producing a rejected
    // result is an ordinary, expected outcome rather than a sign of anything wrong."
    h.screening.provider.script({ scores: {} }, { scores: { gore: 900 } });

    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour at dawn' });
    assert.equal(response.status, 451, JSON.stringify(response.body));
    const error = errorOf(response.body);
    assert.equal(error.code, 'output_blocked');

    const outputId = String(error.details?.['output_id']);
    const row = await outputRow(fixture.pool, outputId);
    assert.equal(row['state'], 'blocked');
    assert.equal(row['failure_code'], 'output_blocked');
    assert.equal(
      Number(row['refunded_uc']),
      Number(row['charged_uc']),
      'out_failed_is_free, in the row rather than in the interface',
    );
    assert.equal(Number(row['charged_uc']), 3000);
    assert.equal(row['screening_state'], 'rejected');

    /* The books. A correct balance proves nothing here, because a refund that credited
     * the user and left `revenue` short would look identical. */
    const after = await booksFor(fixture.pool, walletId);
    assert.equal(after.userBalance - before.userBalance, 0, 'net nothing to the user');
    assert.equal(after.revenue - before.revenue, 0, 'revenue came back in full');
    // A books check over a run with no reversal in it would prove nothing about
    // reversals, so the reversing entry is asserted directly.
    const reversal = await fixture.pool.one(
      `SELECT id, kind FROM ledger_entries
        WHERE wallet_id = $1 AND reverses_entry_id IS NOT NULL`,
      [walletId],
    );
    assert.ok(reversal !== null, 'a reversing entry exists');
    // The entry's kind is the refund's kind, `output_blocked`, not the charge's. That
    // distinguishes a blocked output from a failed one in the ledger itself.
    assert.equal(reversal['kind'], 'output_blocked');

    /* The provider cost stays (`spec/errors.md` §8). This output has negative margin,
     * and that is the correct books position. */
    const cost = seedModelRecord('picture-wide').providerCostUcPerUnit;
    assert.equal(after.providerCost - before.providerCost, cost);
    assert.ok(after.revenue - before.revenue - (after.providerCost - before.providerCost) < 0);
  });

  test('a refused result stores no bytes and returns no file_url', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    h.screening.provider.script({ scores: {} }, { scores: { gore: 900 } });
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(scoped.store.size, 0, 'a refused result is never put in the store');
    const row = await outputRow(fixture.pool, String(errorOf(response.body).details?.['output_id']));
    assert.equal(row['storage_key'], null);
    assert.equal(JSON.stringify(response.body).includes('file_url'), false);
  });

  test('the refusal is reported with the category and the refunded amount', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    h.screening.provider.script({ scores: {} }, { scores: { gore: 900 } });
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });
    const details = errorOf(response.body).details ?? {};
    assert.equal(details['category'], 'gore');
    assert.equal(details['refunded_uc'], 3000);
    // The `output_blocked` details in §8 print `charged_uc: 0`, net of the reversal.
    assert.equal(details['charged_uc'], 0);
  });

  test('the escalate decision also refuses, and refunds the same way', async () => {
    /* `policy.md` §3.1: `escalate` is a refusal, not a delivery with a flag. A caller
     * branching on `decision === 'refuse'` would deliver this output, which is why
     * `deliverable` exists. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    // Between `escalateAt` (550) and `refuseAt` (700) for gore.
    h.screening.provider.script({ scores: {} }, { scores: { gore: 600 } });
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(response.status, 451);
    const row = await outputRow(fixture.pool, String(errorOf(response.body).details?.['output_id']));
    assert.equal(row['state'], 'blocked');
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));
  });

  test('a result-gate error refuses and refunds, as the shipped stub does', async () => {
    /* `GATES.md` G-3 calls this configuration self-enforcing: the shipped
     * `StubScreeningProvider` declares no support for the result gate, so a deployment
     * with no screening vendor cannot deliver a generated artefact. The same state is
     * reached here through the scripted provider, and the user must be left whole. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    h.screening.provider.unsupport('result', 'image');
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(response.status, 451, JSON.stringify(response.body));
    const row = await outputRow(fixture.pool, String(errorOf(response.body).details?.['output_id']));
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));
    assert.equal(scoped.store.size, 0);
  });
});

/* ------------------------------------------------- the failure-injection suite */

describe('failure injection: a broken output is never charged', { skip }, () => {
  test('a provider that returns something unusable refunds automatically', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const provider = new ScriptedModelProvider().script({ failed: 'truncated image' });
    const scoped = await harness({ screening: h.screening, provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await booksFor(fixture.pool, walletId);
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(response.status, 502, JSON.stringify(response.body));
    const error = errorOf(response.body);
    assert.equal(error.code, 'output_failed');
    assert.equal(error.details?.['refunded_uc'], 3000);
    assert.ok(typeof error.details?.['refund_entry_id'] === 'string');

    const row = await outputRow(fixture.pool, String(error.details?.['output_id']));
    assert.equal(row['state'], 'failed');
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));

    const after = await booksFor(fixture.pool, walletId);
    assert.equal(after.userBalance - before.userBalance, 0);
    assert.equal(after.revenue - before.revenue, 0);
    // The provider was still paid. The public books publish that negative margin.
    assert.ok(after.providerCost - before.providerCost > 0);
  });

  test('an unreachable provider is refunded rather than left as a standing charge', async () => {
    /* `model_unavailable` is 503 with Ledger none, but by this point the charge has
     * already happened, so "none" would be false. The charge is reversed and the code
     * becomes `output_failed`. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const provider = new ScriptedModelProvider().script({ unreachable: 'connection refused' });
    const scoped = await harness({ screening: h.screening, provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });
    assert.equal(response.status, 502);
    const row = await outputRow(fixture.pool, String(errorOf(response.body).details?.['output_id']));
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));
  });

  test('a provider that hangs past the timeout is reported as a failure', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const provider = new ScriptedModelProvider().script({ hang: true });
    const built = dbContext(fixture, { screening: h.screening, provider });
    const ctx: OutputsContext = { ...built.ctx, generationTimeoutMs: 20 };
    const server = createWattServer({ routes: buildOutputRoutes(ctx), log: () => undefined });
    const token = await sessionFor(walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const result = await server.handle({
      method: 'POST',
      path: '/v1/outputs',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'Idempotency-Key': 'output-timeout-1' },
      body: { model: 'picture-wide', prompt: 'a harbour' },
    });

    assert.equal(result.status, 502, JSON.stringify(result.body));
    const row = await outputRow(fixture.pool, String(errorOf(result.body).details?.['output_id']));
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));
  });

  test('four failed outputs leave the balance exactly where it started', async () => {
    /* A caller who fails four outputs must be out nothing. The daily budget is a
     * separate matter, enforced by the agent layer: a refund restores the balance and
     * not the day's cap. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const provider = new ScriptedModelProvider().script({ failed: 'broken' });
    const scoped = await harness({ screening: h.screening, provider }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await booksFor(fixture.pool, walletId);
    for (let i = 0; i < 4; i += 1) {
      const response = await scoped.post({ model: 'picture-wide', prompt: `a harbour ${String(i)}` });
      assert.equal(response.status, 502);
    }
    const after = await booksFor(fixture.pool, walletId);
    assert.equal(after.userBalance - before.userBalance, 0);
    assert.equal(after.revenue - before.revenue, 0);
    assert.equal(provider.calls.length, 4, 'four attempts actually happened');
  });
});

/* ------------------------------------------------------------- money refusals */

describe('a money refusal charges nothing', { skip }, () => {
  test('insufficient_balance is 402 and writes no posting', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    // No top-up at all.

    const before = await postingCount(fixture.pool, walletId);
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    assert.equal(response.status, 402, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'insufficient_balance');
    assert.equal(await postingCount(fixture.pool, walletId), before);
  });

  test('insufficient_balance leaves no orphaned quoted row', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);

    await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });

    const row = await fixture.pool.one(
      'SELECT count(*)::int AS n FROM outputs WHERE wallet_id = $1',
      [walletId],
    );
    // `spec/ledger.md` §7.3 step 5: "There is no orphaned 'quoted' row for a charge that
    // never happened."
    assert.equal(row?.['n'], 0);
  });

  test('a quote above max_price_uc is refused before the prompt gate', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);

    const before = await postingCount(fixture.pool, walletId);
    const callsBefore = h.screening.calls.length;
    const response = await scoped.post({
      model: 'picture-wide',
      prompt: 'a harbour',
      max_price_uc: 2999,
    });

    assert.equal(response.status, 422, JSON.stringify(response.body));
    const error = errorOf(response.body);
    assert.equal(error.code, 'validation_failed');
    const fields = error.details?.['fields'] as { path?: string; code?: string }[];
    assert.equal(fields[0]?.path, 'max_price_uc');
    assert.equal(fields[0]?.code, 'above_maximum');
    assert.equal(await postingCount(fixture.pool, walletId), before);
    assert.equal(
      h.screening.calls.length,
      callsBefore,
      'a refusal on price does not spend a vendor call either',
    );
  });

  test('a decimal in a money field is refused, never rounded', async () => {
    /* `spec/ledger.md` §2.2: PostgreSQL silently stores `2.5` in a `bigint` as 3. The
     * request-edge check is the only defence, and this asserts that it runs in front
     * of this route. */
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);

    for (const body of [
      { model: 'picture-wide', prompt: 'a harbour', unit_count: 2.5 }, // money-guard:allow the decimal is the subject of the test
      { model: 'picture-wide', prompt: 'a harbour', max_price_uc: 2.5 }, // money-guard:allow the decimal is the subject of the test
    ]) {
      const response = await h.post(body);
      assert.equal(response.status, 422, JSON.stringify(response.body));
      assert.equal(errorOf(response.body).code, 'validation_failed');
      const fields = errorOf(response.body).details?.['fields'] as { code?: string }[];
      assert.equal(fields[0]?.code, 'not_an_integer');
    }
  });

  test('spend_cap_exceeded is 402 and never 429', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    await topUp(fixture, 10_000_000, AT, walletId);

    // A $0.002 cap against a $0.003 output: the cap binds. It concerns money rather
    // than traffic, so it is a 402.
    const { secret } = await apiKeyFor(fixture, walletId, { dailyCapUc: 2000 });

    const built = dbContext(fixture, { screening: h.screening });
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    const before = await postingCount(fixture.pool, walletId);

    const result = await server.handle({
      method: 'POST',
      path: '/v1/outputs',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        'Idempotency-Key': 'output-cap-0001',
      },
      body: { model: 'picture-wide', prompt: 'a harbour' },
    });

    assert.equal(result.status, 402, JSON.stringify(result.body));
    assert.equal(errorOf(result.body).code, 'spend_cap_exceeded');
    assert.equal(
      await postingCount(fixture.pool, walletId),
      before,
      'a cap refusal charges nothing — not "charges and refunds"',
    );
  });
});

/* ------------------------------------------------------------- the order of checks */

describe('the order of checks on this route', { skip }, () => {
  test('a call with no credential and no payment is answered with the price', async () => {
    const h = await harness();
    const response = await h.post(
      { model: 'picture-wide', prompt: 'a harbour' },
      { token: '', key: null },
    );
    assert.equal(response.status, 402, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'payment_required');
  });

  test('a credentialed call with no idempotency key is refused for the key', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    const response = await h.post({ model: 'picture-wide', prompt: 'a harbour' }, { key: null });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'idempotency_key_required');
  });

  test('the key is checked before the body, for a credentialed caller', async () => {
    // The order in §5.1: "the idempotency key → the body". A bad model with no key
    // reports the key.
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    const response = await h.post({ model: 'no-such-model', prompt: 'a harbour' }, { key: null });
    assert.equal(errorOf(response.body).code, 'idempotency_key_required');
  });

  test('an unknown model is model_unknown, and a retired one answers the same', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    const unknown = await h.post({ model: 'no-such-model', prompt: 'a harbour' });
    assert.equal(unknown.status, 404);
    assert.equal(errorOf(unknown.body).code, 'model_unknown');

    await fixture.pool.query(`UPDATE models SET state = 'retired' WHERE slug = 'picture-tall'`);
    try {
      const retired = await h.post({ model: 'picture-tall', prompt: 'a harbour' });
      assert.equal(retired.status, 404);
      assert.equal(errorOf(retired.body).code, 'model_unknown');
    } finally {
      await fixture.pool.query(`UPDATE models SET state = 'listed' WHERE slug = 'picture-tall'`);
    }
  });

  test('an empty prompt and an over-long one have their own codes', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);

    const empty = await h.post({ model: 'picture-wide', prompt: '   ' });
    assert.equal(empty.status, 422);
    assert.equal(errorOf(empty.body).code, 'prompt_empty');

    const long = await h.post({ model: 'picture-wide', prompt: 'x'.repeat(2001) });
    assert.equal(long.status, 422);
    assert.equal(errorOf(long.body).code, 'prompt_too_long');
    assert.equal(errorOf(long.body).details?.['max_chars'], 2000);
    assert.equal(errorOf(long.body).details?.['chars'], 2001);
  });

  test('a replay returns the first body byte-for-byte', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);
    const key = 'output-replay-me-1';

    const first = await h.post({ model: 'picture-wide', prompt: 'a harbour' }, { key });
    const again = await h.post({ model: 'picture-wide', prompt: 'a harbour' }, { key });

    assert.equal(first.status, 201);
    assert.equal(again.status, 201);
    assert.deepEqual(again.body, first.body, 'the same output, not a second one');
    assert.equal(h.provider.calls.length, 1, 'and no second generation');
  });

  test('a stored error replays as the same error', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    const key = 'output-replay-error-1';

    const first = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' }, { key });
    const again = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' }, { key });
    assert.equal(first.status, 402);
    assert.equal(again.status, first.status);
    assert.deepEqual(again.body, first.body);
  });

  test('params are validated against the schema of the model', async () => {
    const h = await harness();
    await topUp(fixture, 1_000_000, AT);

    const unknown = await h.post({
      model: 'picture-wide',
      prompt: 'a harbour',
      params: { nope: 1 },
    });
    assert.equal(unknown.status, 422);
    assert.equal(errorOf(unknown.body).code, 'output_params_invalid');

    const good = await h.post({
      model: 'picture-wide',
      prompt: 'a harbour',
      params: { seed: 7 },
    });
    assert.equal(good.status, 201, JSON.stringify(good.body));
  });

  test('params are passed to the prompt gate', async () => {
    /* `PromptSubject` carries `params` because "a safe prompt with an unsafe param is a
     * bypass". The test asserts that the gate receives them. */
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    await topUp(fixture, 1_000_000, AT, walletId);

    let seenParams: Record<string, unknown> | null = null;
    const inner = h.screening.screener.screenPrompt;
    const spying: typeof h.screening.screener = {
      screenPrompt: (subject, context) => {
        seenParams = { ...subject.params };
        return inner(subject, context);
      },
      screenResult: h.screening.screener.screenResult,
    };
    const built = dbContext(fixture, { screening: { ...h.screening, screener: spying } });
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    const token = await sessionFor(walletId);
    await server.handle({
      method: 'POST',
      path: '/v1/outputs',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'Idempotency-Key': 'output-params-1' },
      body: { model: 'picture-wide', prompt: 'a harbour', params: { seed: 11 } },
    });

    assert.deepEqual(seenParams, { seed: 11 });
  });
});

describe('a frozen or sanctioned wallet cannot buy', { skip }, () => {
  test('a frozen wallet is 403 and nothing is screened', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    const scoped = await harness({ screening: h.screening }, walletId);
    await topUp(fixture, 1_000_000, AT, walletId);
    await fixture.pool.query(
      `UPDATE wallets SET status = 'frozen', frozen_at = now() WHERE id = $1`,
      [walletId],
    );

    const callsBefore = h.screening.calls.length;
    const response = await scoped.post({ model: 'picture-wide', prompt: 'a harbour' });
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'wallet_frozen');
    assert.equal(h.screening.calls.length, callsBefore);
  });

  test('a key without outputs:write cannot make one', async () => {
    const h = await harness();
    const { walletId } = await seedWallet(fixture);
    await topUp(fixture, 1_000_000, AT, walletId);

    const { secret } = await apiKeyFor(fixture, walletId, { scopes: ['outputs:read'] });

    const built = dbContext(fixture, { screening: h.screening });
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    const result = await server.handle({
      method: 'POST',
      path: '/v1/outputs',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        'Idempotency-Key': 'output-scope-1',
      },
      body: { model: 'picture-wide', prompt: 'a harbour' },
    });

    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.equal(errorOf(result.body).code, 'api_key_scope_insufficient');
  });
});

