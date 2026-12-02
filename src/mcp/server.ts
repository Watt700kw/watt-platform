/**
 * The agent gateway: one HTTP origin, two surfaces.
 *
 * `POST /mcp` is the MCP endpoint: JSON-RPC 2.0 over HTTP, serving the tool set in
 * `tools.ts`. This is what an agent connects to.
 *
 * `/v1/**` is the WATT contract, passed straight through to the upstream API.
 *
 * The pass-through exists so the gateway can be checked with
 * `test/harness/conformance.ts`, which tests a contract server: every declared operation
 * answers, every body matches its schema, `X-Request-Id` is on every response including
 * errors, money fields are integers, and an idempotent replay returns the first body
 * byte-for-byte with `Idempotent-Replay: true`. Pointing the suite at this origin proves
 * the gateway relays the contract without corrupting it.
 *
 * The pass-through keeps three rules:
 *
 * 1. It injects nothing. The gateway's own API key is never attached to a proxied
 *    request, so an anonymous call stays anonymous and a `/v1/**` request from a local
 *    process cannot spend the key's budget.
 * 2. It relays bytes, not objects. The response body is forwarded as the buffer that
 *    arrived.
 * 3. It adds no behaviour: no caching, no retries, no rewriting.
 *
 * Set `WATT_PROXY_CONTRACT=off` to serve only `/mcp`.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

import { loadConfig, type McpConfig } from './config.ts';
import { WattClient } from './client.ts';
import { commandSigner, type X402Signer } from './x402.ts';
import { toolHost, type ToolContext } from './tools.ts';
import {
  dispatch,
  failure,
  isFailure,
  isNotification,
  JSON_RPC,
  validateFrame,
  type JsonRpcResponse,
} from './protocol.ts';

/** Headers a proxy must not forward. RFC 9110 §7.6.1, plus the ones Node owns. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const MAX_BODY_BYTES = 1 << 20;

export type GatewayOptions = {
  config?: McpConfig;
  /** Overrides the signer built from configuration. Tests inject one here. */
  signer?: X402Signer | null;
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

export type Gateway = {
  url: string;
  port: number;
  config: McpConfig;
  stop(): Promise<void>;
};

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  });
  res.end(text);
}

export async function startGateway(options: GatewayOptions = {}): Promise<Gateway> {
  const config = options.config ?? loadConfig();
  const now = options.now ?? ((): Date => new Date());

  const client = new WattClient({
    baseUrl: config.apiUrl,
    apiKey: config.apiKey,
    sessionToken: config.sessionToken,
    timeoutMs: config.requestTimeoutMs,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  const signer =
    options.signer !== undefined
      ? options.signer
      : config.x402SignCommand === null
        ? null
        : commandSigner(config.x402SignCommand);

  const context: ToolContext = {
    client,
    preflight: config.preflight,
    signer,
    x402MaxPriceUc: config.x402MaxPriceUc,
    now,
  };
  const host = toolHost(context);

  /** The gateway's own bearer check. This is not the WATT credential, which is never exposed. */
  const authorised = (req: IncomingMessage): boolean => {
    if (config.gatewayToken === null) return true;
    const header = req.headers['authorization'];
    if (typeof header !== 'string') return false;
    const token = header.replace(/^Bearer\s+/i, '');
    return constantTimeEquals(token, config.gatewayToken);
  };

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET' || req.method === 'DELETE') {
      // This transport is a plain request/response POST, with no server-initiated stream
      // and no session to delete.
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          failure(null, JSON_RPC.invalidRequest, 'This MCP endpoint is POST-only: no server-initiated stream.'),
        ),
      );
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    if (!authorised(req)) {
      sendJson(res, 401, failure(null, JSON_RPC.invalidRequest, 'This gateway requires its bearer token.'));
      return;
    }

    let raw: Buffer;
    try {
      raw = await readBody(req);
    } catch {
      sendJson(res, 413, failure(null, JSON_RPC.invalidRequest, 'The request body is too large.'));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      sendJson(res, 400, failure(null, JSON_RPC.parseError, 'The request body is not JSON.'));
      return;
    }

    // A JSON-RPC batch is an array. Notifications in it produce no response, and a batch
    // of only notifications produces no body and a 202, per the specification.
    const frames = Array.isArray(parsed) ? parsed : [parsed];
    if (frames.length === 0) {
      sendJson(res, 400, failure(null, JSON_RPC.invalidRequest, 'An empty batch is not a request.'));
      return;
    }

    const responses: JsonRpcResponse[] = [];
    for (const frame of frames) {
      const checked = validateFrame(frame);
      if (isFailure(checked)) {
        responses.push(checked);
        continue;
      }
      const answer = await dispatch(checked, host);
      if (answer !== null && !isNotification(checked)) responses.push(answer);
    }

    if (responses.length === 0) {
      res.writeHead(202, { 'content-length': '0' });
      res.end();
      return;
    }
    sendJson(res, 200, Array.isArray(parsed) ? responses : responses[0]);
  };

  /**
   * Relay one request to the upstream API, unchanged.
   *
   * Nothing is added, and only hop-by-hop headers are removed. The `authorization`
   * header is forwarded exactly as it arrived, or not at all if it did not arrive: the
   * gateway's credential is for its tools, not for whoever reaches this port.
   */
  const handleProxy = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const target = `${config.apiUrl}${req.url ?? '/'}`;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue;
      if (value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }

    let body: Buffer | undefined;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await readBody(req);
      } catch {
        sendJson(res, 413, {
          error: {
            code: 'payload_too_large',
            message: 'The request body is too large.',
            details: { max_bytes: MAX_BODY_BYTES },
            retry_after_seconds: null,
          },
        });
        return;
      }
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let upstream: Response;
    try {
      upstream = await fetchImpl(target, {
        method: req.method ?? 'GET',
        headers,
        ...(body === undefined || body.length === 0 ? {} : { body }),
      });
    } catch {
      sendJson(res, 503, {
        error: {
          code: 'dependency_unavailable',
          message: 'The WATT API could not be reached.',
          details: { retry_after_seconds: 10 },
          retry_after_seconds: 10,
        },
      });
      return;
    }

    const bytes = Buffer.from(await upstream.arrayBuffer());
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (HOP_BY_HOP.has(name.toLowerCase())) return;
      if (name.toLowerCase() === 'content-encoding') return; // already decoded by fetch
      out[name] = value;
    });
    out['content-length'] = String(bytes.length);
    res.writeHead(upstream.status, out);
    res.end(bytes);
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    if (path === '/mcp') {
      void handleMcp(req, res).catch((error: unknown) => {
        console.error('mcp: endpoint failed:', error);
        if (!res.headersSent) {
          sendJson(res, 500, failure(null, JSON_RPC.internalError, 'The MCP endpoint failed.'));
        } else {
          res.end();
        }
      });
      return;
    }

    // The gateway's own liveness, outside the contract's namespace so it can never be
    // confused with `GET /v1/health`, which belongs to the API and is proxied.
    if (path === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, {
        gateway: 'ok',
        api_url: config.apiUrl,
        credential: client.defaultCredential,
        preflight: config.preflight,
        x402_signer: signer === null ? null : signer.name,
        tools: host.list().length,
      });
      return;
    }

    if (config.proxyContract && path.startsWith('/v1/')) {
      void handleProxy(req, res).catch((error: unknown) => {
        console.error('mcp: proxy failed:', error);
        if (!res.headersSent) sendJson(res, 502, { error: { code: 'internal_error', message: 'The proxy failed.', details: null, retry_after_seconds: null } });
        else res.end();
      });
      return;
    }

    sendJson(res, 404, {
      error: {
        code: 'not_found',
        message: 'No such resource on this gateway. The MCP endpoint is POST /mcp.',
        details: null,
        retry_after_seconds: null,
      },
    });
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mcp: the gateway has no address');

  return {
    url: `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${address.port}`,
    port: address.port,
    config,
    stop() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
