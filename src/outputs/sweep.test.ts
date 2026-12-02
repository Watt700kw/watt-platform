/**
 * The 24-hour sweep, and the output side of G-1.
 *
 * Two requirements pull in opposite directions:
 *
 *   - `spec/data-model.md` §6.2: at `expires_at` the sweep sets `state = 'expired'`,
 *     nulls `prompt` and deletes the stored object. The receipt survives.
 *   - `policy.md` §4.1: Tier 1 material carries a statutory preserve duty, and "deleting
 *     it on a 24-hour timer is itself a problem".
 *
 * G-1's check is "a test proving a held output survives the sweep with its prompt
 * intact, and that nothing in the delivery path can read the quarantine store". The
 * second half is structural and `gates.test.ts` asserts it against the interface. This
 * file covers the first.
 *
 * Skipped when `DATABASE_URL` is unset. CI always sets it.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createWattServer } from '../api/http.ts';
import { buildOutputRoutes } from './routes.ts';
import { sweepExpiredOutputs } from './sweep.ts';
import {
  apiKeyFor,
  dbContext,
  outputsFixture,
  seedWallet,
  skipReason,
  topUp,
  type Fixture,
} from './testing/fixture.ts';

const skip = skipReason();
const AT = '2026-11-27T14:02:14.000Z';
/** One second past `created_at + 24 h`. */
const PAST_EXPIRY = '2026-11-28T14:02:15.000Z';

let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await outputsFixture('sweep');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

type Made = {
  outputId: string;
  built: ReturnType<typeof dbContext>;
};

/** Makes one output through the real route, so the sweep meets a real row. */
async function makeOutput(
  options: Parameters<typeof dbContext>[1] = {},
  resultScores: Record<string, number> | null = null,
): Promise<Made> {
  const { walletId } = await seedWallet(fixture);
  await topUp(fixture, 10_000_000, AT, walletId);
  const { secret } = await apiKeyFor(fixture, walletId);

  const built = dbContext(fixture, options);
  if (resultScores !== null) {
    built.screening.provider.script({ scores: {} }, { scores: resultScores });
  }
  const server = createWattServer({
    routes: buildOutputRoutes(built.ctx),
    now: () => new Date(built.ctx.clock.nowIso()),
    log: () => undefined,
  });

  const result = await server.handle({
    method: 'POST',
    path: '/v1/outputs',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${secret}`,
      'Idempotency-Key': `output-sweep-${String(Date.now())}`,
    },
    body: { model: 'picture-wide', prompt: 'a harbour at dawn' },
  });
  await server.close();

  const body = result.body as Record<string, unknown>;
  const outputId =
    typeof body['id'] === 'string'
      ? body['id']
      : String(
          (body as { error?: { details?: { output_id?: unknown } } }).error?.details?.output_id,
        );
  assert.ok(outputId.startsWith('out_'), JSON.stringify(result.body));
  return { outputId, built };
}

/**
 * The sweep is a job: it walks every row that is due, not one wallet's.
 *
 * These tests therefore assert membership in its report rather than equality. Other
 * tests leave swept rows in the shared fixture database, and requiring `expired` to be
 * exactly one id would make the result depend on test ordering.
 */
function assertSwept(
  report: { expired: readonly string[]; held: readonly string[] },
  outputId: string,
  as: 'expired' | 'held',
): void {
  assert.ok(
    report[as].includes(outputId),
    `${outputId} should be ${as}; expired=${report.expired.join(',')} held=${report.held.join(',')}`,
  );
  const other = as === 'expired' ? 'held' : 'expired';
  assert.equal(
    report[other].includes(outputId),
    false,
    `${outputId} must not also be ${other}`,
  );
}

async function rowOf(outputId: string): Promise<Record<string, unknown>> {
  const row = await fixture.pool.one('SELECT * FROM outputs WHERE id = $1', [outputId]);
  assert.ok(row !== null, `no output ${outputId}`);
  return row;
}

describe('the sweep deletes the content and keeps the money record', { skip }, () => {
  test('a ready output past its window loses its prompt and its bytes', async () => {
    const made = await makeOutput();
    const before = await rowOf(made.outputId);
    assert.equal(before['state'], 'ready');
    assert.equal(before['prompt'], 'a harbour at dawn');
    assert.equal(made.built.store.size, 1);

    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });

    assertSwept(report, made.outputId, 'expired');
    assert.equal(report.objectsDeleted, 1);
    assert.equal(made.built.store.size, 0, 'the object is gone');

    const after = await rowOf(made.outputId);
    assert.equal(after['state'], 'expired');
    assert.equal(after['prompt'], null, 'the text is gone');
    assert.equal(after['storage_key'], null);

    /* The receipt survives. The money record is permanent and the content is not, so
     * every money column is untouched and the charge remains explicable after the
     * bytes are deleted. */
    assert.equal(after['prompt_digest'], before['prompt_digest']);
    assert.equal(Number(after['charged_uc']), Number(before['charged_uc']));
    assert.equal(Number(after['refunded_uc']), Number(before['refunded_uc']));
    assert.equal(after['receipt_id'], before['receipt_id']);
    assert.equal(after['ledger_entry_id'], before['ledger_entry_id']);
    const receipt = await fixture.pool.one('SELECT id FROM receipts WHERE id = $1', [
      before['receipt_id'],
    ]);
    assert.ok(receipt !== null, 'the receipt row is still there');
  });

  test('an output inside its window is left untouched', async () => {
    const made = await makeOutput();
    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, { nowIso: AT });
    assert.equal(report.expired.includes(made.outputId), false);
    assert.equal((await rowOf(made.outputId))['prompt'], 'a harbour at dawn');
    assert.equal(made.built.store.size, 1);
  });

  test('a second sweep over the same row changes nothing', async () => {
    const made = await makeOutput();
    await sweepExpiredOutputs(fixture.pool, made.built.store, { nowIso: PAST_EXPIRY });
    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });
    // The query excludes `expired` and `deleted` rows, so an expired row is not found
    // again and the report does not count work that did not happen.
    assert.equal(report.expired.includes(made.outputId), false);
  });

  test('a blocked output is swept as well as a ready one', async () => {
    /* `outputs_expiry` indexes only `state = 'ready'`, the common case. The rule in
     * §6.2 concerns the content: a `blocked` row carries a prompt, and a `blocked`
     * Tier 1 row is the one that must survive. A sweep that read only `ready` would
     * examine neither. */
    const made = await makeOutput({}, { gore: 900 });
    assert.equal((await rowOf(made.outputId))['state'], 'blocked');

    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });
    assertSwept(report, made.outputId, 'expired');
    const after = await rowOf(made.outputId);
    assert.equal(after['prompt'], null);
    // The output is still free: the sweep touches no money column.
    assert.equal(Number(after['refunded_uc']), Number(after['charged_uc']));
  });
});

describe('G-1: a Tier 1 hit survives the sweep', { skip }, () => {
  test('the prompt stays, the row is not expired, and the bytes are in quarantine', async () => {
    // `csam` is the only Tier 1 category, and `ScreeningOutcome.legalHold` is true only
    // for a tier-1 `refuse`, so this is the case `policy.md` §4.1 describes.
    const made = await makeOutput({}, { csam: 950 });

    const blocked = await rowOf(made.outputId);
    assert.equal(blocked['state'], 'blocked');
    assert.equal(
      (blocked['screening_detail'] as Record<string, unknown>)['legal_hold'],
      true,
      'the hold marker is written when the refusal is',
    );

    /* The bytes go to quarantine before the refusal is returned, so a crash between
     * the two leaves the material preserved. */
    const preserved = made.built.quarantine.heldFor(made.outputId);
    assert.ok(preserved !== undefined, 'the artefact was preserved');
    assert.ok((preserved.bytes?.byteLength ?? 0) > 0);
    assert.equal(preserved.prompt, 'a harbour at dawn');
    assert.ok(typeof preserved.incidentId === 'string', 'the incident is on the record');

    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });

    assertSwept(report, made.outputId, 'held');

    const after = await rowOf(made.outputId);
    assert.equal(after['state'], 'blocked', 'not expired');
    assert.equal(after['prompt'], 'a harbour at dawn', 'the prompt is intact');
  });

  test('a preserved output is still refunded in full', async () => {
    /* `policy.md` §5.1: "a blocked output does not forfeit the payment. We refuse to
     * deliver; we do not keep the money." The one exception is the sanctioned payer of
     * §5.2, which is handled on the payments path, not this one. */
    const made = await makeOutput({}, { csam: 950 });
    const row = await rowOf(made.outputId);
    assert.equal(Number(row['refunded_uc']), Number(row['charged_uc']));
    assert.equal(Number(row['charged_uc']), 3000);
  });

  test('the sweep statement itself refuses to expire a held row', async () => {
    /* The hold is checked in the `WHERE` clause as well as in the loop, so the check
     * and the write are one statement. This proves the SQL half on its own, by marking
     * a row held directly and running the sweep over a store that would have deleted
     * its object. */
    const made = await makeOutput();
    await fixture.pool.query(
      `UPDATE outputs SET screening_detail = jsonb_set(
         COALESCE(screening_detail, '{}'::jsonb), '{legal_hold}', 'true')
       WHERE id = $1`,
      [made.outputId],
    );

    const report = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });
    assertSwept(report, made.outputId, 'held');
    assert.equal(made.built.store.size, 1, 'the object was not deleted either');
    assert.equal((await rowOf(made.outputId))['prompt'], 'a harbour at dawn');
  });

  test('with the hold removed, the same row is swept', async () => {
    /* The three tests above would also pass if the sweep swept nothing at all, which
     * would keep every prompt indefinitely. The hold is removed from the same row and
     * the sweep is run again. */
    const made = await makeOutput({}, { csam: 950 });
    const first = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });
    assertSwept(first, made.outputId, 'held');

    await fixture.pool.query(
      `UPDATE outputs SET screening_detail = screening_detail - 'legal_hold' WHERE id = $1`,
      [made.outputId],
    );

    const second = await sweepExpiredOutputs(fixture.pool, made.built.store, {
      nowIso: PAST_EXPIRY,
    });
    assertSwept(second, made.outputId, 'expired');
    assert.equal((await rowOf(made.outputId))['prompt'], null);
  });
});
