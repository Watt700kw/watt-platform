/**
 * `spec/openapi.yaml`, loaded as data.
 *
 * The contract is YAML, and the harness has no YAML parser. `@redocly/cli` is already a
 * dependency for linting and can emit the same document as JSON, so the conversion costs
 * no new dependency. The result is cached under `cache/` (git-ignored) and rebuilt when
 * the YAML is newer.
 *
 * Internal `#/components/...` references survive bundling, which is fine: resolving a
 * JSON Pointer against a single document is short and exact, and
 * `test/harness/jsonschema.ts` does it. Nothing here flattens the document, so a schema
 * stays the same object the contract declares.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePointer, type Schema } from './jsonschema.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SPEC_YAML = join(repoRoot, 'spec', 'openapi.yaml');
const CACHE_DIR = join(repoRoot, 'cache');
const SPEC_JSON = join(CACHE_DIR, 'openapi.json');

export const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type OpenApiDocument = {
  openapi: string;
  info: Record<string, unknown>;
  servers: Array<{ url: string; description?: string }>;
  tags: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, unknown>>;
  components: Record<string, Record<string, unknown>>;
  security?: Array<Record<string, string[]>>;
};

export type Operation = {
  operationId: string;
  method: HttpMethod;
  /** The templated path, e.g. `/v1/instances/{instance_id}`. */
  path: string;
  summary: string;
  tags: string[];
  /** True when the operation declares `security: []` or includes `{}`. */
  public: boolean;
  /**
   * True when every security entry is `sessionAuth` alone, so no key at any scope
   * reaches it. The operations `spec/errors.md` §3's `session_required` row counts.
   * Derived here from the contract so that call sites do not guess it from tags or
   * methods, which misses session-only reads such as `listPayouts`.
   */
  sessionOnly: boolean;
  requiresIdempotencyKey: boolean;
  requestBodySchema: Schema | null;
  requestBodyRequired: boolean;
  /** Status code as a string, e.g. `'201'`, to the JSON schema of its body (null if none). */
  responses: Record<
    string,
    {
      schema: Schema | null;
      description: string;
      /**
       * The example written on the media type, if there is one.
       *
       * OpenAPI allows an example in two places, and the conventional one is here,
       * beside the schema rather than inside it. The mock serves whichever the contract
       * provides in preference to a synthesised body.
       */
      example: unknown;
    }
  >;
  pathParameters: string[];
  queryParameters: Array<{ name: string; required: boolean; schema: Schema }>;
  raw: Record<string, unknown>;
};

function bundle(): void {
  mkdirSync(CACHE_DIR, { recursive: true });
  const fresh =
    existsSync(SPEC_JSON) && statSync(SPEC_JSON).mtimeMs >= statSync(SPEC_YAML).mtimeMs;
  if (fresh) return;
  execFileSync(
    join(repoRoot, 'node_modules', '.bin', 'redocly'),
    ['bundle', SPEC_YAML, '--ext', 'json', '-o', SPEC_JSON],
    { cwd: repoRoot, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
  );
}

let cached: OpenApiDocument | null = null;

/** The contract. Bundled on first use, then held in memory for the process. */
export function contract(): OpenApiDocument {
  if (cached !== null) return cached;
  bundle();
  cached = JSON.parse(readFileSync(SPEC_JSON, 'utf8')) as OpenApiDocument;
  return cached;
}

/** Follows `$ref` until it reaches something that is not one. */
export function deref<T = Record<string, unknown>>(node: unknown): T {
  const doc = contract();
  let current = node;
  for (let hops = 0; hops < 32; hops += 1) {
    if (current === null || typeof current !== 'object') return current as T;
    const ref = (current as Record<string, unknown>)['$ref'];
    if (typeof ref !== 'string') return current as T;
    current = resolvePointer(doc, ref);
  }
  throw new Error('contract: $ref chain is implausibly long');
}

function parameters(doc: OpenApiDocument, pathItem: Record<string, unknown>, op: Record<string, unknown>) {
  const all = [
    ...((pathItem['parameters'] as unknown[] | undefined) ?? []),
    ...((op['parameters'] as unknown[] | undefined) ?? []),
  ].map((p) => deref<Record<string, unknown>>(p));

  const pathParameters = all.filter((p) => p['in'] === 'path').map((p) => String(p['name']));
  const queryParameters = all
    .filter((p) => p['in'] === 'query')
    .map((p) => ({
      name: String(p['name']),
      required: p['required'] === true,
      schema: (p['schema'] ?? true) as Schema,
    }));
  const requiresIdempotencyKey = all.some(
    (p) => p['in'] === 'header' && p['name'] === 'Idempotency-Key' && p['required'] === true,
  );
  void doc;
  return { pathParameters, queryParameters, requiresIdempotencyKey };
}

function bodySchema(op: Record<string, unknown>): { schema: Schema | null; required: boolean } {
  const body = op['requestBody'] as Record<string, unknown> | undefined;
  if (body === undefined) return { schema: null, required: false };
  const content = (body['content'] ?? {}) as Record<string, { schema?: Schema }>;
  const json = content['application/json'];
  return { schema: json?.schema ?? null, required: body['required'] === true };
}

function responseSchemas(op: Record<string, unknown>): Operation['responses'] {
  const out: Operation['responses'] = {};
  const responses = (op['responses'] ?? {}) as Record<string, unknown>;
  for (const [status, node] of Object.entries(responses)) {
    const response = deref<Record<string, unknown>>(node);
    const content = (response['content'] ?? {}) as Record<
      string,
      { schema?: Schema; example?: unknown; examples?: Record<string, { value?: unknown }> }
    >;
    const json = content['application/json'];
    const named = json?.examples === undefined ? undefined : Object.values(json.examples)[0]?.value;
    out[status] = {
      schema: json?.schema ?? null,
      description: String(response['description'] ?? ''),
      example: json?.example ?? named,
    };
  }
  return out;
}

/** Every operation in the contract, in document order. */
export function operations(): Operation[] {
  const doc = contract();
  const out: Operation[] = [];

  for (const [path, pathItemRaw] of Object.entries(doc.paths)) {
    const pathItem = pathItemRaw as Record<string, unknown>;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method] as Record<string, unknown> | undefined;
      if (op === undefined) continue;

      const security = op['security'] as Array<Record<string, unknown>> | undefined;
      const isPublic =
        security !== undefined &&
        (security.length === 0 || security.some((entry) => Object.keys(entry).length === 0));
      const isSessionOnly =
        security !== undefined &&
        security.length > 0 &&
        security.every((entry) => Object.keys(entry).join() === 'sessionAuth');

      const { pathParameters, queryParameters, requiresIdempotencyKey } = parameters(doc, pathItem, op);
      const { schema, required } = bodySchema(op);

      out.push({
        operationId: String(op['operationId']),
        method,
        path,
        summary: String(op['summary'] ?? ''),
        tags: (op['tags'] as string[] | undefined) ?? [],
        public: isPublic,
        sessionOnly: isSessionOnly,
        requiresIdempotencyKey,
        requestBodySchema: schema,
        requestBodyRequired: required,
        responses: responseSchemas(op),
        pathParameters,
        queryParameters,
        raw: op,
      });
    }
  }
  return out;
}

export function operation(operationId: string): Operation {
  const found = operations().find((o) => o.operationId === operationId);
  if (found === undefined) throw new Error(`contract: no operation "${operationId}"`);
  return found;
}

/** A named schema from `components/schemas`. */
export function schema(name: string): Schema {
  const doc = contract();
  const found = doc.components['schemas']?.[name];
  if (found === undefined) throw new Error(`contract: no schema "${name}"`);
  return found as Schema;
}

export function schemaNames(): string[] {
  return Object.keys(contract().components['schemas'] ?? {});
}

/**
 * Matches a concrete request path against the contract's templated paths.
 * `/v1/instances/ins_01J…` resolves to the `/v1/instances/{instance_id}` operation.
 *
 * A literal segment wins over a template, so `/v1/keys/{key_id}/disable` and
 * `/v1/keys/{key_id}` cannot be confused.
 */
export function match(method: string, requestPath: string): { operation: Operation; params: Record<string, string> } | null {
  const wanted = method.toLowerCase();
  const segments = requestPath.split('?')[0]!.split('/').filter((s) => s !== '');
  let best: { operation: Operation; params: Record<string, string>; literals: number } | null = null;

  for (const op of operations()) {
    if (op.method !== wanted) continue;
    const template = op.path.split('/').filter((s) => s !== '');
    if (template.length !== segments.length) continue;

    const params: Record<string, string> = {};
    let literals = 0;
    let ok = true;
    for (let i = 0; i < template.length; i += 1) {
      const part = template[i]!;
      const actual = segments[i]!;
      if (part.startsWith('{') && part.endsWith('}')) {
        params[part.slice(1, -1)] = decodeURIComponent(actual);
      } else if (part === actual) {
        literals += 1;
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (best === null || literals > best.literals) best = { operation: op, params, literals };
  }

  return best === null ? null : { operation: best.operation, params: best.params };
}
