/**
 * The HTTP plumbing: request ids, body parsing, the money edge, and idempotent replay.
 *
 * This layer uses `node:http` and no framework. It is responsible for five rules:
 *
 *   - `X-Request-Id` on every response, including 500 (`spec/errors.md` §12.3);
 *   - the request-edge integer walk before any handler runs (`spec/ledger.md` §2.1);
 *   - one error envelope, never a second shape (§1);
 *   - a replay writes the stored bytes out and does not re-serialise (§6.4);
 *   - unknown throws become `internal_error`, logged with the request id, with the
 *     cause never serialised into the body (§12.2).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { assertIntegerFields } from '../ledger/money.ts';
import { fromSettlementError } from './settlement.ts';
import { newId } from '../ledger/ids.ts';
import {
  ERROR_SPECS,
  errors,
  internalError,
  isWattError,
  type ErrorCode,
  type WattError,
} from './errors.ts';

/** §12.3: `req_` + ULID, on every response. */
export function newRequestId(): string {
  return newId('request');
}

/**
 * An incoming request id is accepted for correlation and regenerated if it is not a
 * plausible id (§12.3).
 *
 * It is regenerated rather than rejected: a client with a broken correlation id still
 * gets its answer, and only a well-formed id is echoed into the logs.
 */
export function requestIdFrom(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && /^req_[0-9A-HJKMNP-TV-Z]{26}$/.test(value)
    ? value
    : newRequestId();
}

export type Query = Record<string, string | string[]>;

export type RequestContext = {
  readonly method: string;
  readonly path: string;
  readonly query: Query;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
  readonly rawBody: string;
  readonly requestId: string;
  readonly nowIso: string;
  readonly ip: string | undefined;
  /**
   * Every `X-Forwarded-For` entry, in order. The last is the one the proxy in front of
   * the API appended, the address it was connected from; every earlier one is what the
   * client, or a proxy before it, claimed. `ip` is the first, which suits a rate limit's
   * key and proves nothing about where a request came from.
   */
  readonly forwardedFor: readonly string[];
  /** The address of the socket the request came in on; undefined without one, as in a test. */
  readonly peer: string | undefined;
  /** Path parameters, from the route pattern. */
  readonly params: Record<string, string>;
};

export type Reply = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Pre-serialised bytes, for an idempotent replay. §6.4. */
  raw?: string;
  /**
   * The body as actual bytes, for a response that is not text.
   *
   * `raw` cannot carry one. `raw` is a string and `response.end(string)` encodes it as
   * UTF-8, so every byte above `0x7F` would become two and a PNG header would arrive
   * corrupted. Writing `raw` as latin1 is not an option either, because the JSON bodies
   * are UTF-8 and some are not ASCII. Text and bytes therefore travel in different
   * fields and the writer picks by which one is set. When this is set, `body` and `raw`
   * are ignored.
   */
  bytes?: Uint8Array;
  /**
   * What to persist in `idempotency_keys.response_body` instead of the body above.
   *
   * `POST /v1/keys` returns a plaintext `wk_` secret, and §1.6 says a secret is never
   * stored, only its digest. Storing the whole response in the idempotency record would
   * hold the secret for the retention window.
   *
   * A replay of that key therefore answers without the secret. The secret is returned
   * once, and a retry proves no second key was minted.
   */
  storeRaw?: string;
};

export type Handler = (context: RequestContext) => Promise<Reply> | Reply;

/** The largest body any route here accepts. §4: over it is `413 payload_too_large`. */
export const MAX_BODY_BYTES = 65_536;

export async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw errors.payload_too_large('That request body is too large.', {
        details: { max_bytes: MAX_BODY_BYTES },
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Parses and checks a JSON body.
 *
 * The order matters: parse, then walk every quantity field, then hand the body to the
 * handler. `spec/ledger.md` §2.1: "It runs before the handler, not inside it. A money
 * value that has reached business logic has already been copied, logged and compared."
 *
 * This function is the only defence against a fractional amount. PostgreSQL stores
 * `2.5` into a `bigint` as `3`, silently, rounding away from zero (§2.2), and nothing
 * downstream can tell that `3` from one that was always `3`. Without this check a
 * client sending `"amount_uc": 2.5` is charged three micro-credits for two and a half.
 */
export function parseBody(raw: string, contentType: string | undefined): unknown {
  if (raw === '') return undefined;

  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw errors.unsupported_media_type('This endpoint takes application/json.', {
      details: { expected: ['application/json'] },
    });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    // §4: an unparseable body is 400, never 422. 422 means the body parsed and a field
    // is wrong.
    throw errors.bad_request('That request body is not valid JSON.');
  }

  // The money edge. Before anything else looks at the body.
  assertIntegerFields(body);
  return body;
}

export type Route = {
  method: string;
  /** `/v1/keys/:key_id/disable` — `:name` captures one path segment. */
  pattern: string;
  handler: Handler;
};

type CompiledRoute = Route & { segments: string[] };

function compile(route: Route): CompiledRoute {
  return { ...route, segments: route.pattern.split('/').filter((part) => part !== '') };
}

/** Matches a path to a route, and reports the methods a path does allow. §4. */
export function matchRoute(
  routes: readonly CompiledRoute[],
  method: string,
  path: string,
): { route: CompiledRoute; params: Record<string, string> } | { allow: string[] } | null {
  const parts = path.split('/').filter((part) => part !== '');
  const allow = new Set<string>();

  for (const route of routes) {
    if (route.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i += 1) {
      const segment = route.segments[i]!;
      const part = parts[i]!;
      if (segment.startsWith(':')) {
        params[segment.slice(1)] = decodeURIComponent(part);
      } else if (segment !== part) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (route.method === method) return { route, params };
    allow.add(route.method);
  }

  // §11: "405 — Path exists, method does not."
  return allow.size > 0 ? { allow: [...allow].sort() } : null;
}

/**
 * A page served from bytes, outside the route table.
 *
 * It is not a `Route`. `coverage.test.ts` asserts that nothing is served that the
 * contract does not declare. A browser page is not an operation: it has no request body,
 * no credential, no error envelope and no entry in `openapi.yaml`. It is served here so
 * that the contract check stays strict for routes.
 *
 * Exact paths only. No directory walking, no path joining from the URL, nothing read from
 * disk per request: the bytes are in memory before the socket opens, so this cannot
 * serve a file the operator did not choose.
 */
export type StaticPage = {
  readonly path: string;
  readonly contentType: string;
  readonly body: string;
};

export type ServerOptions = {
  readonly routes: readonly Route[];
  /** Pages served before route matching, on `GET` and `HEAD` only. */
  readonly pages?: readonly StaticPage[];
  /** Injected so tests control it; §7.2 keeps the clock out of the money path. */
  readonly now?: () => Date;
  readonly log?: (line: Record<string, unknown>) => void;
};

export type WattServer = {
  readonly server: Server;
  /** Handles one request without a socket, for tests. */
  handle: (request: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
    /** The socket's address, as a listening server would have it. */
    peer?: string;
  }) => Promise<{
    status: number;
    headers: Record<string, string>;
    body: unknown;
    raw: string;
    /** Set when the route answered with bytes rather than text. */
    bytes?: Uint8Array;
  }>;
  /**
   * Binds and resolves with the port actually bound.
   *
   * `host` defaults to `127.0.0.1`, which is right for the tests and wrong for a
   * deployment. A container platform reaches the process over the container network, so
   * a loopback bind answers nothing from outside while the process itself is healthy.
   *
   * The default stays loopback so that a test suite on a shared machine does not bind
   * every interface. The real entry point passes the host explicitly.
   */
  listen: (port: number, host?: string) => Promise<number>;
  close: () => Promise<void>;
};

export function createWattServer(options: ServerOptions): WattServer {
  const routes = options.routes.map(compile);
  const pages = new Map((options.pages ?? []).map((page) => [page.path, page]));
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));

  async function dispatch(
    method: string,
    url: string,
    headers: IncomingMessage['headers'],
    rawBody: string,
    peer: string | undefined,
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    raw: string;
    bytes?: Uint8Array;
  }> {
    const requestId = requestIdFrom(headers['x-request-id']);
    const responseHeaders: Record<string, string> = {
      // §12.3: on every response, 2xx included.
      'x-request-id': requestId,
      'content-type': 'application/json; charset=utf-8',
    };

    try {
      const parsed = new URL(url, 'http://localhost');
      const query: Query = {};
      for (const key of parsed.searchParams.keys()) {
        const all = parsed.searchParams.getAll(key);
        query[key] = all.length === 1 ? all[0]! : all;
      }

      /* A page wins over the route table, and only for a reading method. A `POST` to a
       * page path falls through to the routes and ends as `404 not_found` rather than
       * `405`, because a page is a document, not an endpoint with methods. */
      const page = method === 'GET' || method === 'HEAD' ? pages.get(parsed.pathname) : undefined;
      if (page !== undefined) {
        responseHeaders['content-type'] = page.contentType;
        // The page is replaced on every deploy and the API under it changes with it, so a
        // cached copy would drive a browser against endpoints that have moved.
        responseHeaders['cache-control'] = 'no-store';
        return { status: 200, headers: responseHeaders, raw: method === 'HEAD' ? '' : page.body };
      }

      const matched = matchRoute(routes, method, parsed.pathname);
      if (matched === null) {
        throw errors.not_found('No such endpoint.');
      }
      if ('allow' in matched) {
        responseHeaders['allow'] = matched.allow.join(', ');
        throw errors.method_not_allowed('That method is not allowed here.', {
          details: { allow: matched.allow },
        });
      }

      const body = parseBody(rawBody, firstHeader(headers['content-type']));

      const context: RequestContext = {
        method,
        path: parsed.pathname,
        query,
        headers,
        body,
        rawBody,
        requestId,
        nowIso: now().toISOString(),
        ip: firstHeader(headers['x-forwarded-for'])?.split(',')[0]?.trim(),
        forwardedFor: forwardedChain(headers['x-forwarded-for']),
        peer: peer === undefined ? undefined : unmapped(peer),
        params: matched.params,
      };

      const reply = await matched.route.handler(context);
      for (const [name, value] of Object.entries(reply.headers ?? {})) {
        responseHeaders[name.toLowerCase()] = value;
      }
      /* A byte body short-circuits the text path: no JSON, no re-encoding, and the
       * content type the route set is kept rather than deleted for being empty. */
      if (reply.bytes !== undefined) {
        responseHeaders['content-length'] = String(reply.bytes.byteLength);
        return { status: reply.status, headers: responseHeaders, raw: '', bytes: reply.bytes };
      }
      const raw = reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
      if (raw === '') delete responseHeaders['content-type'];
      return { status: reply.status, headers: responseHeaders, raw };
    } catch (error: unknown) {
      const wattError = toWattError(error);

      if (wattError.retryAfterSeconds !== null) {
        responseHeaders['retry-after'] = String(wattError.retryAfterSeconds);
      }
      if (wattError.code === 'payment_required') {
        // §6.1: the challenge carries this header so an x402 client knows how to pay.
        responseHeaders['www-authenticate'] = 'X-Payment realm="watt", scheme="exact"';
      }

      // §12.2: logged with the request id, and the cause never reaches the body.
      log({
        level: wattError.status >= 500 ? 'error' : 'warn',
        request_id: requestId,
        method,
        path: url.split('?')[0],
        status: wattError.status,
        code: wattError.code,
        message: wattError.message,
        cause:
          wattError.cause instanceof Error
            ? `${wattError.cause.name}: ${wattError.cause.message}`
            : wattError.cause === undefined
              ? undefined
              : String(wattError.cause),
      });

      return {
        status: wattError.status,
        headers: responseHeaders,
        raw: JSON.stringify(wattError.toBody(requestId)),
      };
    }
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      let rawBody = '';
      let earlyFailure: unknown = null;
      try {
        rawBody = await readBody(request);
      } catch (error: unknown) {
        earlyFailure = error;
      }

      const peer = request.socket.remoteAddress;
      const result =
        earlyFailure === null
          ? await dispatch(request.method ?? 'GET', request.url ?? '/', request.headers, rawBody, peer)
          : await dispatch(
              request.method ?? 'GET',
              request.url ?? '/',
              request.headers,
              '\u0000oversized',
              peer,
            ).then((fallback) => {
              const wattError = toWattError(earlyFailure);
              /* An error envelope is always JSON, so this arm carries no bytes. It is
               * named explicitly so the two arms have one type. */
              return {
                status: wattError.status,
                headers: fallback.headers,
                raw: JSON.stringify(wattError.toBody(fallback.headers['x-request-id'] ?? newRequestId())),
                bytes: undefined,
              };
            });

      response.writeHead(result.status, result.headers);
      /* A Buffer goes out byte for byte. A string goes out as UTF-8, which is right for
       * JSON and wrong for a file. See `Reply.bytes`. */
      response.end(result.bytes === undefined ? result.raw : Buffer.from(result.bytes));
    })();
  });

  return {
    server,
    async handle(input) {
      const headers: IncomingMessage['headers'] = {};
      for (const [name, value] of Object.entries(input.headers ?? {})) {
        headers[name.toLowerCase()] = value;
      }
      const rawBody =
        input.rawBody ?? (input.body === undefined ? '' : JSON.stringify(input.body));
      if (rawBody !== '' && headers['content-type'] === undefined) {
        headers['content-type'] = 'application/json';
      }
      const result = await dispatch(input.method, input.path, headers, rawBody, input.peer);
      return {
        status: result.status,
        headers: result.headers,
        raw: result.raw,
        body: result.raw === '' ? undefined : safeParse(result.raw),
        ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
      };
    },
    listen(port, host = '127.0.0.1') {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address();
          resolve(typeof address === 'object' && address !== null ? address.port : port);
        });
      });
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Every `X-Forwarded-For` entry of every such header, in order, trimmed, none empty. */
function forwardedChain(value: string | string[] | undefined): string[] {
  const all = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return all
    .flatMap((header) => header.split(','))
    .map((entry) => unmapped(entry.trim()))
    .filter((entry) => entry !== '');
}

/** An IPv4 address as an IPv6 socket reports it (`::ffff:203.0.113.7`), as itself. */
function unmapped(address: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match === null ? address : (match[1] ?? address);
}

/**
 * §12.2: "The middleware maps unknown throws to `internal_error`, logs with the
 * `request_id`, and never serialises the cause into the body."
 *
 * A `PgError` is an unknown throw as far as a client is concerned. Its message can name a
 * constraint, a table or a host, which §1.1 rule 4 forbids in a body, so it becomes
 * `internal_error` with the real error kept as the cause for the log.
 */
export function toWattError(error: unknown): WattError {
  if (isWattError(error)) return error;
  // A `SettlementError` from the payments handlers carries its own code and status, and
  // every one is in `ERROR_SPECS` with the same status. Without this line a seal that
  // does not exist answers 500 where the taxonomy promises 404.
  const settlement = fromSettlementError(error);
  if (settlement !== null) return settlement;
  return internalError(error);
}

/** Every code's status, for the conformance test. */
export { ERROR_SPECS, type ErrorCode };
