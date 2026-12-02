/**
 * The read side: `getOutput`, `listOutputs`, `getOutputFile`, and `listModels`.
 *
 * Three states have their own code and none of them is a failure of the read:
 *
 *   - `output_not_ready` (409, Ledger **charged**) while the work is running. §8 calls it
 *     "Not a failure; poll or use the event."
 *   - `output_expired` (410, Ledger **charged**) after 24 hours, "with the receipt id so
 *     the charge is still explicable". The bytes are gone; the receipt is not.
 *   - `not_found` (404) for an output belonging to somebody else, which is the same
 *     answer as one that never existed. §4: "Never distinguish the two."
 */

import { errors } from '../api/errors.ts';
import type { Queryable } from '../ledger/db.ts';
import { modelView, type ModelKind, type ModelRegistry } from '../models/index.ts';
import { listOutputsFor, outputFor, type OutputRecord } from './db.ts';
import type { ObjectStore, OutputKind, OutputState } from './ports.ts';
import { outputView, type OutputView } from './views.ts';

const STATES: readonly OutputState[] = [
  'quoted',
  'queued',
  'running',
  'screening',
  'ready',
  'failed',
  'blocked',
  'expired',
];

const KINDS: readonly OutputKind[] = ['image', 'clip', 'voice'];

/** `GET /v1/outputs/{output_id}`. */
export async function readOutput(
  db: Queryable,
  args: { walletId: string; outputId: string },
): Promise<OutputView> {
  const output = await requireOwnOutput(db, args);
  if (output.state === 'expired' || output.state === 'deleted') {
    throw errors.output_expired('That output is past its 24 hours. The receipt is not.', {
      details: { expired_at: output.expiresAt, receipt_id: output.receiptId },
    });
  }
  return outputView(output, { slug: await slugFor(db, output) });
}

/**
 * `GET /v1/outputs/{output_id}/file`.
 *
 * `output_not_ready` for anything before `ready`, `output_expired` once the sweep has
 * run, and `not_found` for another wallet's output. The bytes come from the object
 * store. A `ready` row whose object is missing is an `internal_error` rather than a
 * 404, because a 404 would tell a caller that an output the row describes does not
 * exist.
 */
export async function readOutputFile(
  db: Queryable,
  store: ObjectStore,
  args: { walletId: string; outputId: string },
): Promise<{ bytes: Uint8Array; contentType: string; etag: string }> {
  const output = await requireOwnOutput(db, args);
  if (output.state === 'expired' || output.state === 'deleted') {
    throw errors.output_expired('That output is past its 24 hours. The receipt is not.', {
      details: { expired_at: output.expiresAt, receipt_id: output.receiptId },
    });
  }
  if (output.state === 'failed' || output.state === 'blocked') {
    // There are no bytes and there never will be. This is `not_found` for the file, not
    // for the output: the output row exists, is readable and carries the reason.
    throw errors.not_found('That output has no file.');
  }
  if (output.state !== 'ready' || output.storageKey === null) {
    throw errors.output_not_ready('That output is still being made.', {
      details: { state: output.state },
    });
  }

  const object = await store.get(output.storageKey);
  if (object === null) {
    throw errors.internal_error('Something went wrong on our side.', {
      cause: new Error(`output ${output.id} is ready and its object is missing`),
    });
  }
  return {
    bytes: object.bytes,
    contentType: output.contentType ?? object.contentType,
    // The id is a ULID and the bytes never change once stored, so the id is a strong
    // validator and no content hash is needed.
    etag: `"${output.id}"`,
  };
}

/** `GET /v1/outputs`. */
export async function listOutputs(
  db: Queryable,
  query: {
    walletId: string;
    state?: string | undefined;
    kind?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
): Promise<{ data: OutputView[]; page: { next_cursor: string | null; has_more: boolean } }> {
  const page = await listOutputsFor(db, {
    walletId: query.walletId,
    state: asState(query.state),
    kind: asKind(query.kind),
    cursor: query.cursor,
    limit: query.limit,
  });

  const slugs = await slugsFor(db, page.data);
  return {
    data: page.data.map((output) => outputView(output, { slug: slugs.get(output.modelId) ?? '' })),
    page: { next_cursor: page.nextCursor, has_more: page.hasMore },
  };
}

/** `GET /v1/models`. No authentication: the prices are on the landing page. */
export async function listModelsView(
  registry: ModelRegistry,
  query: { kind?: string | undefined },
): Promise<{ data: ReturnType<typeof modelView>[] }> {
  const kind = asKind(query.kind);
  const models = await registry.listed(kind === undefined ? {} : { kind: kind as ModelKind });
  return { data: models.map(modelView) };
}

async function requireOwnOutput(
  db: Queryable,
  args: { walletId: string; outputId: string },
): Promise<OutputRecord> {
  const output = await outputFor(db, args);
  if (output === null) throw errors.not_found('No such output.');
  return output;
}

/**
 * The model slug for a row.
 *
 * Read by id rather than joined in SQL. A `retired` model still resolves here, so an
 * output made before the model was withdrawn remains readable.
 */
async function slugFor(db: Queryable, output: OutputRecord): Promise<string> {
  const row = await db.one('SELECT slug FROM models WHERE id = $1', [output.modelId]);
  const slug = row === null ? null : row['slug'];
  return typeof slug === 'string' ? slug : '';
}

async function slugsFor(
  db: Queryable,
  outputs: readonly OutputRecord[],
): Promise<Map<string, string>> {
  const ids = [...new Set(outputs.map((output) => output.modelId))];
  if (ids.length === 0) return new Map();
  const result = await db.query('SELECT id, slug FROM models WHERE id = ANY($1)', [ids]);
  const map = new Map<string, string>();
  for (const row of result.rows) {
    const id = row['id'];
    const slug = row['slug'];
    if (typeof id === 'string' && typeof slug === 'string') map.set(id, slug);
  }
  return map;
}

function asState(value: string | undefined): OutputState | undefined {
  if (value === undefined || value === '') return undefined;
  if (!(STATES as readonly string[]).includes(value)) {
    throw errors.validation_failed('state: not a state an output can be in.', {
      details: {
        fields: [
          { path: 'state', code: 'not_in_enum', message: `one of ${STATES.join(', ')}` },
        ],
      },
    });
  }
  return value as OutputState;
}

function asKind(value: string | undefined): OutputKind | undefined {
  if (value === undefined || value === '') return undefined;
  if (!(KINDS as readonly string[]).includes(value)) {
    throw errors.validation_failed('kind: not a kind of output.', {
      details: {
        fields: [{ path: 'kind', code: 'not_in_enum', message: `one of ${KINDS.join(', ')}` }],
      },
    });
  }
  return value as OutputKind;
}
