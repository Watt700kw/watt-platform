/**
 * The five output operations, as routes on the API server.
 *
 * | Route | Operation |
 * |---|---|
 * | `GET /v1/models` | `listModels` |
 * | `GET /v1/outputs` | `listOutputs` |
 * | `POST /v1/outputs` | `createOutput` |
 * | `GET /v1/outputs/{output_id}` | `getOutput` |
 * | `GET /v1/outputs/{output_id}/file` | `getOutputFile` |
 *
 * There is no sixth route here and no variant of `POST /v1/outputs` under another path.
 *
 * ## G-22: one handler, so one place that screens
 *
 * `GATES.md` G-22 asks that the MCP output tool reach the same handler as the HTTP
 * route, because "a second code path to the same capability is a second place to forget
 * to screen". The MCP layer is an HTTP client of this contract (`createOutput` in
 * `src/mcp/client.ts` posts to `/v1/outputs`), so there is exactly one implementation,
 * `createOutputHandler`, and the MCP gateway reaches it over the wire like any other
 * client.
 *
 * `mcp-path.test.ts` asserts this. It stands up this router, points the MCP gateway at
 * it, calls the `make_output` tool, and counts the screening calls on the server side.
 *
 * ## The idempotency wrapper is not applied to the whole handler
 *
 * `spec/errors.md` §5.1: on this route the x402 challenge comes before the idempotency
 * check, "because a caller with no credential and no payment gets `402
 * payment_required` with the price, not `400 idempotency_key_required`". A wrapper
 * around the whole handler would demand the header first. `createOutputHandler`
 * therefore performs steps 1 to 3 itself and wraps only the credentialed continuation.
 * See `createOutputRoute` below.
 */

import { authenticate, requireScope, type Credential } from '../auth/sessions.ts';
import { errors } from '../api/errors.ts';
import type { RequestContext, Route } from '../api/http.ts';
import type { OutputsContext } from './context.ts';
import { createOutputHandler } from './create.ts';
import { listModelsView, listOutputs, readOutput, readOutputFile } from './read.ts';

export function buildOutputRoutes(ctx: OutputsContext): Route[] {
  const { pool } = ctx;

  /** A read needs a credential and `outputs:read` if it is a key. */
  const reader = async (context: RequestContext): Promise<Credential> => {
    const credential = await authenticate(pool, {
      token: bearer(context),
      nowIso: context.nowIso,
    });
    if (credential.type === 'api_key') requireScope(credential, 'outputs:read');
    return credential;
  };

  return [
    {
      method: 'GET',
      pattern: '/v1/models',
      handler: async (context) => ({
        status: 200,
        body: await listModelsView(ctx.registry, { kind: single(context, 'kind') }),
      }),
    },

    {
      method: 'GET',
      pattern: '/v1/outputs',
      handler: async (context) => {
        const credential = await reader(context);
        return {
          status: 200,
          body: await listOutputs(pool, {
            walletId: credential.walletId,
            state: single(context, 'state'),
            kind: single(context, 'kind'),
            cursor: single(context, 'cursor'),
            limit: limitOf(context),
          }),
        };
      },
    },

    createOutputRoute(ctx),

    {
      method: 'GET',
      pattern: '/v1/outputs/:output_id',
      handler: async (context) => {
        const credential = await reader(context);
        return {
          status: 200,
          body: await readOutput(pool, {
            walletId: credential.walletId,
            outputId: context.params['output_id'] ?? '',
          }),
        };
      },
    },

    {
      method: 'GET',
      pattern: '/v1/outputs/:output_id/file',
      handler: async (context) => {
        const credential = await reader(context);
        const file = await readOutputFile(pool, ctx.store, {
          walletId: credential.walletId,
          outputId: context.params['output_id'] ?? '',
        });
        return {
          status: 200,
          /* The file is returned as raw bytes, never as a string. `response.end`
           * encodes a string as UTF-8, which turns every byte above 0x7F into two and
           * corrupts any binary file. `binary.test.ts` checks the bytes over a real
           * socket. */
          bytes: file.bytes,
          headers: { 'content-type': file.contentType, etag: file.etag },
        };
      },
    },
  ];
}

/**
 * `POST /v1/outputs`.
 *
 * The idempotency wrapper lives inside `createOutputHandler`, applied to the
 * credentialed continuation rather than to the whole handler, because `spec/errors.md`
 * §5.1 puts the x402 challenge before the key check. The ordering is a property of the
 * handler, not of how this file composes it. See the note at the top of `create.ts`.
 */
function createOutputRoute(ctx: OutputsContext): Route {
  return { method: 'POST', pattern: '/v1/outputs', handler: createOutputHandler(ctx) };
}

function bearer(context: RequestContext): string | undefined {
  const header = single(context, undefined, context.headers['authorization']);
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  const match = /^Bearer\s+(.*)$/i.exec(trimmed);
  return match === null ? trimmed : match[1]!.trim();
}

function single(
  context: RequestContext,
  name?: string,
  override?: string | string[] | undefined,
): string | undefined {
  const value = override ?? (name === undefined ? undefined : context.query[name]);
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function limitOf(context: RequestContext): number | undefined {
  const raw = single(context, 'limit');
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) {
    throw errors.validation_failed('limit: must be a whole number.', {
      details: {
        fields: [{ path: 'limit', code: 'not_an_integer', message: 'must be a whole number' }],
      },
    });
  }
  return Number.parseInt(raw, 10);
}
