/**
 * The agent's HTTP client (`docs/marketplace.md` §7.1): `node:https` against `api_url`, JSON
 * both ways, the host token as a bearer credential, a connect and a response timeout on
 * every request, and a ceiling on what is read back.
 *
 * It knows nothing of sequence numbers or retries; `agent.ts` does, because a retry is a
 * new request with a fresh `seq` and only the caller can build one.
 */

import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Agent as HttpAgent } from 'node:http';
import type { LookupFunction } from 'node:net';

import { AGENT_VERSION, CONNECT_TIMEOUT_MS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES } from './constants.ts';

export type ApiReply = { readonly status: number; readonly body: unknown };

/** The request never got an HTTP answer: no connection, a timeout, a reset. */
export class TransportError extends Error {
  override readonly name = 'TransportError';
}

export type ApiClient = {
  get(path: string, options: { readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<ApiReply>;
  post(path: string, body: Record<string, unknown>, options: { readonly timeoutMs: number }): Promise<ApiReply>;
  close(): void;
};

/**
 * `lookup` replaces the system resolver, for a test; production leaves it out.
 *
 * Every connection is made over IPv4. WATT lists a machine's address only when the
 * machine's registration comes from it (`docs/marketplace.md` §7.3), and that address is an
 * IPv4 one: a request over IPv6 would come from an address the platform cannot match.
 */
export function createApiClient(options: {
  readonly baseUrl: string;
  readonly token: string;
  readonly lookup?: LookupFunction;
}): ApiClient {
  const base = new URL(options.baseUrl);
  const secure = base.protocol === 'https:';
  // Two sockets: the long-poll, and the one POST that may be in flight beside it (§7.1).
  const agent = secure ? new HttpsAgent({ keepAlive: true, maxSockets: 2 }) : new HttpAgent({ keepAlive: true, maxSockets: 2 });
  const prefix = base.pathname.replace(/\/+$/, '');

  const send = (
    method: 'GET' | 'POST',
    path: string,
    payload: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ApiReply> =>
    new Promise<ApiReply>((resolve, reject) => {
      if (payload !== null && Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
        reject(new Error(`a request body over ${String(MAX_REQUEST_BYTES)} bytes is never sent`));
        return;
      }
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.token}`,
        'user-agent': `watt-agent/${AGENT_VERSION}`,
        accept: 'application/json',
      };
      if (payload !== null) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(payload));
      }
      let settled = false;
      const fail = (message: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(responseTimer);
        request.destroy();
        reject(new TransportError(message));
      };
      const make = secure ? httpsRequest : httpRequest;
      const request = make(
        {
          protocol: base.protocol,
          hostname: base.hostname.replace(/^\[|\]$/g, ''),
          port: base.port === '' ? undefined : Number(base.port),
          method,
          path: `${prefix}${path}`,
          headers,
          agent,
          family: 4,
          ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
        },
        (response: IncomingMessage) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              fail('the reply was larger than the agent reads');
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', () => fail('the reply was cut off'));
          response.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(connectTimer);
            clearTimeout(responseTimer);
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = null;
            if (text !== '') {
              try {
                body = JSON.parse(text);
              } catch {
                body = null;
              }
            }
            resolve({ status: response.statusCode ?? 0, body });
          });
        },
      );
      const connectTimer = setTimeout(() => fail('could not connect in time'), CONNECT_TIMEOUT_MS);
      const responseTimer = setTimeout(() => fail('no reply in time'), timeoutMs);
      request.on('socket', (socket) => {
        const connected = (): void => clearTimeout(connectTimer);
        // A kept-alive socket is connected already: waiting on it would add a listener
        // that never fires, one per request.
        if (!socket.connecting) {
          connected();
          return;
        }
        socket.once(secure ? 'secureConnect' : 'connect', connected);
      });
      request.on('error', (error: Error) => fail(`request failed: ${error.message}`));
      if (signal !== undefined) {
        if (signal.aborted) fail('aborted');
        else signal.addEventListener('abort', () => fail('aborted'), { once: true });
      }
      request.end(payload ?? undefined);
    });

  return {
    get: (path, { timeoutMs, signal }) => send('GET', path, null, timeoutMs, signal),
    post: (path, body, { timeoutMs }) => send('POST', path, JSON.stringify(body), timeoutMs),
    close: () => agent.destroy(),
  };
}
