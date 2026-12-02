/**
 * The read side: `getOutput`, `listOutputs`, `getOutputFile`, `listModels`.
 *
 * Three states have their own code, and none of them is a failure of the read:
 * `output_not_ready`, `output_expired`, and `not_found` for another wallet's output.
 * `spec/errors.md` §4 says `not_found` covers "No such resource, **or** a resource the
 * caller may not see. Never distinguish the two", so a `403` here would reveal that
 * another wallet's output exists.
 *
 * Skipped when `DATABASE_URL` is unset. CI always sets it.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createWattServer, type WattServer } from '../api/http.ts';
import { catalog } from '#harness/catalog';
import { buildOutputRoutes } from './routes.ts';
import {
  apiKeyFor,
  dbContext,
  outputsFixture,
  seedWallet,
  sessionFor,
  skipReason,
  topUp,
  type Fixture,
} from './testing/fixture.ts';

const skip = skipReason();
const AT = '2026-11-27T14:02:14.000Z';

let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await outputsFixture('read');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

type Reader = {
  server: WattServer;
  token: string;
  walletId: string;
  built: ReturnType<typeof dbContext>;
  get: (
    path: string,
    token?: string,
  ) => Promise<{
    status: number;
    body: unknown;
    headers: Record<string, string>;
    raw: string;
    /** Set when the route answered with bytes rather than text, as the file route does. */
    bytes?: Uint8Array;
  }>;
  make: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
};

let seq = 0;

async function reader(options: Parameters<typeof dbContext>[1] = {}): Promise<Reader> {
  const { walletId } = await seedWallet(fixture);
  await topUp(fixture, 10_000_000, AT, walletId);
  const token = await sessionFor(fixture, walletId);
  const built = dbContext(fixture, options);
  const server = createWattServer({
    routes: buildOutputRoutes(built.ctx),
    now: () => new Date(built.ctx.clock.nowIso()),
    log: () => undefined,
  });

  return {
    server,
    token,
    walletId,
    built,
    get: async (path, override) => {
      const useToken = override ?? token;
      const result = await server.handle({
        method: 'GET',
        path,
        headers: useToken === '' ? {} : { authorization: `Bearer ${useToken}` },
      });
      /* `bytes` is forwarded, not dropped: the file route answers with a byte body, and
       * the tests assert on it. */
      return {
        status: result.status,
        body: result.body,
        headers: result.headers,
        raw: result.raw,
        ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
      };
    },
    make: async (body) => {
      seq += 1;
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'Idempotency-Key': `output-read-${String(seq).padStart(4, '0')}`,
        },
        body,
      });
      return { status: result.status, body: result.body };
    },
  };
}

function errorCode(body: unknown): string {
  return (body as { error?: { code?: string } }).error?.code ?? '';
}

describe('GET /v1/models', { skip }, () => {
  test('needs no credential, because the prices are public', async () => {
    const r = await reader();
    try {
      const response = await r.get('/v1/models', '');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const data = (response.body as { data: Record<string, unknown>[] }).data;
      assert.equal(data.length, catalog.models.filter((m) => m.state === 'listed').length);
    } finally {
      await r.server.close();
    }
  });

  test('serves the prices and never the provider cost or the vendor reference', async () => {
    const r = await reader();
    try {
      const response = await r.get('/v1/models', '');
      const raw = JSON.stringify(response.body);
      // $0.003 is published, so it is pinned.
      assert.match(raw, /"price_uc_per_unit":3000/);
      assert.equal(raw.includes('provider_cost'), false, 'our cost base is not a public figure');
      assert.equal(raw.includes('provider_model_ref'), false, '§6.1: it never leaves the server');
      assert.equal(raw.includes('provider_id'), false);
    } finally {
      await r.server.close();
    }
  });

  test('filters by kind, and a bad kind is a validation failure', async () => {
    const r = await reader();
    try {
      const voices = await r.get('/v1/models?kind=voice', '');
      const data = (voices.body as { data: { kind: string }[] }).data;
      assert.ok(data.length > 0);
      assert.ok(data.every((model) => model.kind === 'voice'));

      const bad = await r.get('/v1/models?kind=hologram', '');
      assert.equal(bad.status, 422);
      assert.equal(errorCode(bad.body), 'validation_failed');
    } finally {
      await r.server.close();
    }
  });

  test('neither a hidden model nor a retired one is listed', async () => {
    const r = await reader();
    try {
      await fixture.pool.query(`UPDATE models SET state = 'hidden' WHERE slug = 'picture-tall'`);
      const response = await r.get('/v1/models', '');
      const slugs = (response.body as { data: { slug: string }[] }).data.map((m) => m.slug);
      assert.equal(slugs.includes('picture-tall'), false);

      // A hidden model is still buyable by slug.
      const made = await r.make({ model: 'picture-tall', prompt: 'a harbour' });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    } finally {
      await fixture.pool.query(`UPDATE models SET state = 'listed' WHERE slug = 'picture-tall'`);
      await r.server.close();
    }
  });
});

describe('GET /v1/outputs/{id}', { skip }, () => {
  test('reads back the output it just made', async () => {
    const r = await reader();
    try {
      const made = await r.make({ model: 'picture-wide', prompt: 'a harbour at dawn' });
      const id = String((made.body as Record<string, unknown>)['id']);
      const response = await r.get(`/v1/outputs/${id}`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, made.body, 'the same body the create returned');
    } finally {
      await r.server.close();
    }
  });

  test('an output of another wallet is not_found, not forbidden', async () => {
    const mine = await reader();
    const theirs = await reader();
    try {
      const made = await mine.make({ model: 'picture-wide', prompt: 'a harbour' });
      const id = String((made.body as Record<string, unknown>)['id']);

      const response = await theirs.get(`/v1/outputs/${id}`);
      assert.equal(response.status, 404, '§4: never distinguish "not yours" from "not there"');
      assert.equal(errorCode(response.body), 'not_found');
    } finally {
      await mine.server.close();
      await theirs.server.close();
    }
  });

  test('an id that never existed gets the same answer', async () => {
    const r = await reader();
    try {
      const response = await r.get('/v1/outputs/out_01JDPQ7W8Z4X0V9M3K2YT6B5AC');
      assert.equal(response.status, 404);
      assert.equal(errorCode(response.body), 'not_found');
    } finally {
      await r.server.close();
    }
  });

  test('an expired output is 410 with the receipt id', async () => {
    const r = await reader();
    try {
      const made = await r.make({ model: 'picture-wide', prompt: 'a harbour' });
      const id = String((made.body as Record<string, unknown>)['id']);
      const receiptId = (made.body as Record<string, unknown>)['receipt_id'];

      const { sweepExpiredOutputs } = await import('./sweep.ts');
      await sweepExpiredOutputs(fixture.pool, r.built.store, {
        nowIso: '2026-11-28T14:02:15.000Z',
      });

      const response = await r.get(`/v1/outputs/${id}`);
      assert.equal(response.status, 410);
      assert.equal(errorCode(response.body), 'output_expired');
      const details = (response.body as { error: { details: Record<string, unknown> } }).error
        .details;
      assert.equal(details['receipt_id'], receiptId, 'the bytes are gone, the receipt is not');
      assert.ok(typeof details['expired_at'] === 'string');
    } finally {
      await r.server.close();
    }
  });

  test('a credential is required', async () => {
    const r = await reader();
    try {
      const response = await r.get('/v1/outputs/out_01JDPQ7W8Z4X0V9M3K2YT6B5AC', '');
      assert.equal(response.status, 401);
      assert.equal(errorCode(response.body), 'unauthenticated');
    } finally {
      await r.server.close();
    }
  });
});

describe('GET /v1/outputs/{id}/file', { skip }, () => {
  test('serves the bytes with the content type of the model and an ETag', async () => {
    const r = await reader();
    try {
      const made = await r.make({ model: 'picture-wide', prompt: 'a harbour' });
      const id = String((made.body as Record<string, unknown>)['id']);
      const response = await r.get(`/v1/outputs/${id}/file`);

      assert.equal(response.status, 200);
      assert.equal(response.headers['content-type'], 'image/png');
      assert.equal(response.headers['etag'], `"${id}"`);
      /* Assert on the bytes, not on `raw`. `handle()` returns the string the route
       * produced, so a length check on `raw` would pass even if the body were corrupted
       * by string re-encoding. `src/api/binary.test.ts` covers the socket side. */
      assert.equal(response.raw, '', 'a byte body does not travel in the text field');
      assert.ok(response.bytes !== undefined, 'the route answered with no bytes');
      assert.ok(response.bytes.byteLength > 0);
      assert.equal(response.headers['content-length'], String(response.bytes.byteLength));
      /* The provider here is the scripted fake, so the content of the bytes is not
       * checked. `test/e2e/delivery.test.ts` asserts that delivered bytes are a real
       * PNG, fetched over a socket. This test asserts a byte body of the true length. */
    } finally {
      await r.server.close();
    }
  });

  test('a failed output has no file, and the output itself stays readable', async () => {
    const r = await reader({});
    try {
      r.built.provider.script({ failed: 'broken' });
      const made = await r.make({ model: 'picture-wide', prompt: 'a harbour' });
      const id = String(
        (made.body as { error: { details: { output_id: string } } }).error.details.output_id,
      );

      // The output itself is still readable, and the row carries the reason.
      const output = await r.get(`/v1/outputs/${id}`);
      assert.equal(output.status, 200);
      assert.equal((output.body as Record<string, unknown>)['state'], 'failed');
      assert.equal((output.body as Record<string, unknown>)['file_url'], null);

      const file = await r.get(`/v1/outputs/${id}/file`);
      assert.equal(file.status, 404);
    } finally {
      await r.server.close();
    }
  });

  test('the file of an expired output is 410, not 404', async () => {
    const r = await reader();
    try {
      const made = await r.make({ model: 'picture-wide', prompt: 'a harbour' });
      const id = String((made.body as Record<string, unknown>)['id']);
      const { sweepExpiredOutputs } = await import('./sweep.ts');
      await sweepExpiredOutputs(fixture.pool, r.built.store, {
        nowIso: '2026-11-28T14:02:15.000Z',
      });

      const response = await r.get(`/v1/outputs/${id}/file`);
      // §11: "410 — Gone on purpose (expired output)", never `not_found`. The
      // distinction tells a client that the output was real.
      assert.equal(response.status, 410);
      assert.equal(errorCode(response.body), 'output_expired');
    } finally {
      await r.server.close();
    }
  });
});

describe('GET /v1/outputs', { skip }, () => {
  test('newest first, and only your own', async () => {
    const mine = await reader();
    const theirs = await reader();
    try {
      const first = await mine.make({ model: 'picture-wide', prompt: 'one' });
      const second = await mine.make({ model: 'picture-square', prompt: 'two' });
      await theirs.make({ model: 'picture-wide', prompt: 'not yours' });

      const response = await mine.get('/v1/outputs');
      assert.equal(response.status, 200);
      const page = response.body as { data: Record<string, unknown>[]; page: Record<string, unknown> };
      assert.equal(page.data.length, 2);
      assert.equal(page.data[0]?.['id'], (second.body as Record<string, unknown>)['id']);
      assert.equal(page.data[1]?.['id'], (first.body as Record<string, unknown>)['id']);
      assert.equal(page.page['has_more'], false);
      assert.equal(page.page['next_cursor'], null);
    } finally {
      await mine.server.close();
      await theirs.server.close();
    }
  });

  test('pages with a cursor, with no skipped or repeated rows', async () => {
    const r = await reader();
    try {
      for (let i = 0; i < 5; i += 1) {
        await r.make({ model: 'picture-wide', prompt: `harbour ${String(i)}` });
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const query = cursor === null ? '?limit=2' : `?limit=2&cursor=${encodeURIComponent(cursor)}`;
        const response = await r.get(`/v1/outputs${query}`);
        const body = response.body as {
          data: { id: string }[];
          page: { next_cursor: string | null; has_more: boolean };
        };
        for (const row of body.data) seen.push(row.id);
        cursor = body.page.next_cursor;
        if (!body.page.has_more) break;
      }

      assert.equal(seen.length, 5, 'every row once');
      assert.equal(new Set(seen).size, 5, 'and no row twice');
    } finally {
      await r.server.close();
    }
  });

  test('filters by state and by kind', async () => {
    const r = await reader();
    try {
      await r.make({ model: 'picture-wide', prompt: 'an image' });
      await r.make({ model: 'clip-5s', prompt: 'a clip' });

      const clips = await r.get('/v1/outputs?kind=clip');
      const clipData = (clips.body as { data: { kind: string }[] }).data;
      assert.equal(clipData.length, 1);
      assert.equal(clipData[0]?.kind, 'clip');

      const ready = await r.get('/v1/outputs?state=ready');
      assert.equal((ready.body as { data: unknown[] }).data.length, 2);

      const blocked = await r.get('/v1/outputs?state=blocked');
      assert.equal((blocked.body as { data: unknown[] }).data.length, 0);
    } finally {
      await r.server.close();
    }
  });

  test('a limit over the maximum and a junk cursor are both refused', async () => {
    const r = await reader();
    try {
      const tooMany = await r.get('/v1/outputs?limit=201');
      assert.equal(tooMany.status, 422);
      assert.equal(errorCode(tooMany.body), 'validation_failed');

      const junk = await r.get('/v1/outputs?cursor=not-a-cursor');
      assert.equal(junk.status, 422);
      assert.equal(errorCode(junk.body), 'validation_failed');

      const notANumber = await r.get('/v1/outputs?limit=lots');
      assert.equal(notANumber.status, 422);
    } finally {
      await r.server.close();
    }
  });

  test('an expired row is listed, with no file_url', async () => {
    /* `openapi.yaml` `listOutputs`: "Rows older than 24 hours are present with `state:
     * expired` and no `file_url` — the bytes are deleted, the receipt is not." */
    const r = await reader();
    try {
      await r.make({ model: 'picture-wide', prompt: 'a harbour' });
      const { sweepExpiredOutputs } = await import('./sweep.ts');
      await sweepExpiredOutputs(fixture.pool, r.built.store, {
        nowIso: '2026-11-28T14:02:15.000Z',
      });

      const response = await r.get('/v1/outputs');
      const data = (response.body as { data: Record<string, unknown>[] }).data;
      assert.equal(data.length, 1);
      assert.equal(data[0]?.['state'], 'expired');
      assert.equal(data[0]?.['file_url'], null);
      assert.ok(typeof data[0]?.['receipt_id'] === 'string');
    } finally {
      await r.server.close();
    }
  });

  test('a read key needs outputs:read', async () => {
    const r = await reader();
    try {
      const { secret } = await apiKeyFor(fixture, r.walletId, { scopes: ['balance:read'] });
      const response = await r.get('/v1/outputs', secret);
      assert.equal(response.status, 403);
      assert.equal(errorCode(response.body), 'api_key_scope_insufficient');
    } finally {
      await r.server.close();
    }
  });
});
