/**
 * A cap-enforcing upstream for the spend-cap tests.
 *
 * The agent layer must show that an agent with a $1 daily cap which tries to spend $5
 * ends the day having spent exactly $1. `test/harness/mock.ts` has no ledger, so it
 * serves any number of outputs and never mentions a cap. This fixture is the smallest
 * upstream that enforces one.
 *
 * It implements `spec/ledger.md` §7.1 steps 6 to 10 and §9.1 step 7, and the check order
 * from `spec/errors.md` §5.1. It has no double entry, no postings table, no receipts, no
 * provider, no chain and no database. It is not a second implementation of the ledger,
 * and no production code imports it. `cap.test.ts` checks its responses against the
 * contract's own schemas so it cannot drift into answering something the contract
 * forbids.
 *
 * It enforces:
 *
 * - `spent_uc + amount > daily_cap_uc` gives `402 spend_cap_exceeded` before any balance
 *   or spend is touched. The comparison is strictly greater, so a charge landing exactly
 *   on the cap is allowed.
 * - A refused charge writes nothing. It is not a charge followed by a refund.
 * - A refund restores the balance and does not decrement `spent_uc` (§9.1 step 7).
 *   Otherwise four failed outputs would buy a fifth.
 * - The x402 challenge comes before authentication, and authentication before the
 *   idempotency key, so a caller with no credential and no payment is told the price.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type LedgerModel = {
  slug: string;
  display_name: string;
  kind: 'image' | 'clip' | 'voice';
  what_you_get: string;
  unit: 'image' | 'five_seconds' | 'hundred_words';
  price_uc_per_unit: number;
  min_unit_count: number;
  max_unit_count: number;
  max_prompt_chars: number;
  available: boolean;
};

/** The three models whose prices the landing page publishes, as the seed catalog has them. */
export const SEED_MODELS: readonly LedgerModel[] = Object.freeze([
  {
    slug: 'picture-wide',
    display_name: 'picture · wide',
    kind: 'image',
    what_you_get: 'one image, 1344 x 768',
    unit: 'image',
    price_uc_per_unit: 3_000,
    min_unit_count: 1,
    max_unit_count: 4,
    max_prompt_chars: 2_000,
    available: true,
  },
  {
    slug: 'clip-5s',
    display_name: 'clip · 5s',
    kind: 'clip',
    what_you_get: 'five seconds of video',
    unit: 'five_seconds',
    price_uc_per_unit: 40_000,
    min_unit_count: 1,
    max_unit_count: 6,
    max_prompt_chars: 2_000,
    available: true,
  },
  {
    slug: 'voice-100w',
    display_name: 'voice · 100w',
    kind: 'voice',
    what_you_get: 'a hundred words spoken',
    unit: 'hundred_words',
    price_uc_per_unit: 2_200,
    min_unit_count: 1,
    max_unit_count: 20,
    max_prompt_chars: 2_000,
    available: true,
  },
]);

/** Every money movement the fixture made. The test reads this, not a balance. */
export type Posting = {
  kind: 'charge' | 'refund';
  amount_uc: number;
  output_id: string;
  /** The key's monotonic day spend immediately after this posting. */
  spent_after_uc: number;
};

export type CapLedgerOptions = {
  dailyCapUc: number;
  balanceUc: number;
  models?: readonly LedgerModel[];
  /** Prompts the provider breaks *after* the charge. Refunded, state `failed`, 502. */
  failPrompts?: readonly string[];
  /** Prompts the screener rejects *before* any work. Nothing spent, 422. */
  rejectPrompts?: readonly string[];
  /** Fixed `now`, so `resets_at` and the UTC day are deterministic. */
  now?: () => Date;
};

export type CapLedger = {
  url: string;
  apiKey: string;
  keyId: string;
  walletAddress: string;
  /** Every request the fixture answered, for assertions about statuses and codes. */
  requests: Array<{ method: string; path: string; status: number; code: string | null }>;
  postings: Posting[];
  spentTodayUc(): number;
  balanceUc(): number;
  dailyCapUc(): number;
  /** The kill switch. Only the owning wallet may flip it, so there is no route for it. */
  setEnabled(enabled: boolean): void;
  stop(): Promise<void>;
};

const KEY_ID = 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const WALLET_ID = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const WALLET_ADDRESS = '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1';
const API_KEY = 'wk_0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The 26-character tail of a ULID: Crockford base32 without I, L, O or U, matching the
 * contract's `[0-9A-HJKMNP-TV-Z]`. Ids are deterministic by counter, so a failing test
 * prints the same ids on every run.
 */
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function ulidTail(counter: number): string {
  let n = counter;
  const chars: string[] = [];
  for (let i = 0; i < 26; i += 1) {
    chars.push(ULID_ALPHABET[n % 32] ?? '0');
    n = Math.floor(n / 32);
  }
  return chars.reverse().join('');
}

/**
 * Stand-in bytes for a ready output, one per kind. A real 1x1 PNG and a short RIFF
 * header rather than a text blob, so a client that inspects the content type and the
 * leading bytes sees something coherent.
 */
const FILE_BYTES: Record<string, Buffer> = {
  image: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  ),
  voice: Buffer.from('SUQzAwAAAAAAClRJVDIAAAABAAA=', 'base64'),
  clip: Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=', 'base64'),
};

let requestCounter = 0;
function requestId(): string {
  requestCounter += 1;
  return `req_${ulidTail(requestCounter)}`;
}

let outputCounter = 0;
function outputId(): string {
  outputCounter += 1;
  return `out_${ulidTail(outputCounter)}`;
}

function nextUtcMidnight(at: Date): string {
  const next = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
  return new Date(next).toISOString().replace(/\.\d{3}Z$/, '.000Z');
}

export async function startCapLedger(options: CapLedgerOptions): Promise<CapLedger> {
  const now = options.now ?? ((): Date => new Date());
  const models = options.models ?? SEED_MODELS;
  const failPrompts = new Set(options.failPrompts ?? []);
  const rejectPrompts = new Set(options.rejectPrompts ?? []);

  const dailyCapUc = options.dailyCapUc;
  let balanceUc = options.balanceUc;
  /** Monotonic: never decreases within a UTC day, even on refund. */
  let spentTodayUc = 0;
  let enabled = true;

  const postings: Posting[] = [];
  const requests: CapLedger['requests'] = [];
  const idempotency = new Map<string, { status: number; body: string }>();
  const outputs = new Map<string, Record<string, unknown>>();

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const rid = requestId();

      const send = (status: number, body: unknown, extra: Record<string, string> = {}): void => {
        const code =
          body !== null && typeof body === 'object' && 'error' in body
            ? String((body as { error: { code: string } }).error.code)
            : null;
        requests.push({ method, path, status, code });
        const text = body === null ? '' : JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': rid, ...extra });
        res.end(text);
      };

      const fail = (
        status: number,
        code: string,
        message: string,
        details: unknown = null,
        extra: Record<string, string> = {},
      ): void => {
        send(
          status,
          {
            error: {
              code,
              message,
              details,
              request_id: rid,
              retry_after_seconds: null,
              docs: `https://watt.locker/docs/errors#${code}`,
            },
          },
          extra,
        );
      };

      const bearer = (): string | null => {
        const header = req.headers['authorization'];
        if (typeof header !== 'string') return null;
        const token = header.replace(/^Bearer\s+/i, '').trim();
        return token === '' ? null : token;
      };

      /* ---------------------------------------------------------------- reads */

      if (method === 'GET' && path === '/v1/models') {
        send(200, { data: models });
        return;
      }

      const token = bearer();
      const isKey = token === API_KEY;

      if (method === 'GET' && path === '/v1/me') {
        if (!isKey) {
          fail(401, 'unauthenticated', 'This needs a credential.', {
            credentials: ['session', 'api_key', 'x402'],
          });
          return;
        }
        if (!enabled) {
          fail(403, 'api_key_disabled', 'The kill switch is down for this key.', {
            disabled_at: now().toISOString(),
          });
          return;
        }
        send(200, {
          wallet: {
            id: WALLET_ID,
            address: WALLET_ADDRESS,
            chain_id: 4663,
            status: 'active',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          credential: {
            type: 'api_key',
            api_key_id: KEY_ID,
            scopes: ['balance:read', 'outputs:read', 'outputs:write', 'keys:read', 'receipts:read'],
            daily_cap_uc: dailyCapUc,
            remaining_today_uc: Math.max(0, dailyCapUc - spentTodayUc),
          },
        });
        return;
      }

      if (method === 'GET' && path === `/v1/keys/${KEY_ID}/usage`) {
        if (!isKey) {
          fail(401, 'unauthenticated', 'This needs a credential.', {
            credentials: ['session', 'api_key', 'x402'],
          });
          return;
        }
        if (!enabled) {
          fail(403, 'api_key_disabled', 'The kill switch is down for this key.', {
            disabled_at: now().toISOString(),
          });
          return;
        }
        send(200, {
          api_key_id: KEY_ID,
          daily_cap_uc: dailyCapUc,
          days: [
            {
              utc_date: now().toISOString().slice(0, 10),
              spent_uc: spentTodayUc,
              charge_count: postings.filter((p) => p.kind === 'charge').length,
            },
          ],
        });
        return;
      }

      if (method === 'GET' && path === '/v1/balance') {
        if (!isKey) {
          fail(401, 'unauthenticated', 'This needs a credential.', {
            credentials: ['session', 'api_key', 'x402'],
          });
          return;
        }
        if (!enabled) {
          fail(403, 'api_key_disabled', 'The kill switch is down for this key.', {
            disabled_at: now().toISOString(),
          });
          return;
        }
        send(200, {
          balance_uc: balanceUc,
          held_uc: 0,
          available_uc: balanceUc,
          refundable_uc: balanceUc,
          granted_uc: 0,
          version: postings.length + 1,
          updated_at: now().toISOString(),
        });
        return;
      }

      if (method === 'GET' && path.startsWith('/v1/outputs/') && path.endsWith('/file')) {
        const id = path.slice('/v1/outputs/'.length, -'/file'.length);
        const stored = outputs.get(id);
        if (!isKey) {
          fail(401, 'unauthenticated', 'This needs a credential.', {
            credentials: ['session', 'api_key', 'x402'],
          });
          return;
        }
        if (stored === undefined) {
          fail(404, 'not_found', 'No such resource.');
          return;
        }
        if (stored['state'] !== 'ready') {
          fail(409, 'output_not_ready', 'That output is not finished.', { state: stored['state'] });
          return;
        }
        const bytes = FILE_BYTES[String(stored['kind'])] ?? Buffer.alloc(0);
        requests.push({ method, path, status: 200, code: null });
        res.writeHead(200, {
          'content-type': String(stored['content_type']),
          'content-length': String(bytes.length),
          'x-request-id': rid,
        });
        res.end(bytes);
        return;
      }

      if (method === 'GET' && path.startsWith('/v1/outputs/')) {
        const id = path.slice('/v1/outputs/'.length);
        const stored = outputs.get(id);
        if (!isKey) {
          fail(401, 'unauthenticated', 'This needs a credential.', {
            credentials: ['session', 'api_key', 'x402'],
          });
          return;
        }
        if (!enabled) {
          fail(403, 'api_key_disabled', 'The kill switch is down for this key.', {
            disabled_at: now().toISOString(),
          });
          return;
        }
        if (stored === undefined) {
          fail(404, 'not_found', 'No such resource.');
          return;
        }
        send(200, stored);
        return;
      }

      /* ------------------------------------------------- POST /v1/outputs */

      if (method === 'POST' && path === '/v1/outputs') {
        const payment = req.headers['x-payment'];

        // 1. x402 first. A caller with no credential and no payment is told the price,
        //    not that a header is missing. `spec/errors.md` §5.1.
        if (token === null && typeof payment !== 'string') {
          let quoted: number;
          try {
            const parsed = JSON.parse(raw) as { model?: string; unit_count?: number };
            const model = models.find((m) => m.slug === parsed.model);
            quoted = model === undefined ? 0 : model.price_uc_per_unit * (parsed.unit_count ?? 1);
          } catch {
            quoted = 0;
          }
          fail(
            402,
            'payment_required',
            `This output costs ${quoted} micro-credits. Pay and retry.`,
            {
              accepts: [
                {
                  scheme: 'exact',
                  network: 'eip155:4663',
                  asset: 'USDG',
                  asset_address: WALLET_ADDRESS,
                  amount: String(quoted),
                  amount_decimals: 6,
                  pay_to: WALLET_ADDRESS,
                  resource: '/v1/outputs',
                  description: 'one output',
                  max_timeout_seconds: 120,
                  nonce: `0x${'4f'.repeat(32)}`,
                  quote_uc: quoted,
                  expires_at: new Date(now().getTime() + 120_000).toISOString(),
                },
              ],
            },
            { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
          );
          return;
        }

        // 2. Authentication.
        const paid = typeof payment === 'string' && payment !== '';
        if (!paid) {
          if (!isKey) {
            fail(401, 'api_key_invalid', 'That credential is not valid.');
            return;
          }
          if (!enabled) {
            fail(403, 'api_key_disabled', 'The kill switch is down for this key.', {
              disabled_at: now().toISOString(),
            });
            return;
          }
        }

        // 3. The idempotency key.
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || key === '') {
          fail(400, 'idempotency_key_required', 'This call needs an Idempotency-Key header.', {
            header: 'Idempotency-Key',
          });
          return;
        }
        if (!/^[A-Za-z0-9_.:-]{8,255}$/.test(key)) {
          fail(400, 'idempotency_key_malformed', 'That Idempotency-Key is not well formed.');
          return;
        }
        const scope = `${paid ? 'x402' : KEY_ID}:POST /v1/outputs:${key}`;
        const prior = idempotency.get(scope);
        if (prior !== undefined) {
          requests.push({ method, path, status: prior.status, code: null });
          res.writeHead(prior.status, {
            'content-type': 'application/json',
            'x-request-id': rid,
            'idempotent-replay': 'true',
          });
          res.end(prior.body);
          return;
        }

        // 4. The body.
        let body: { model?: string; prompt?: string; unit_count?: number; max_price_uc?: number };
        try {
          body = JSON.parse(raw) as typeof body;
        } catch {
          fail(400, 'bad_request', 'That body is not JSON.');
          return;
        }
        if (typeof body.prompt !== 'string' || body.prompt.trim() === '') {
          fail(422, 'prompt_empty', 'The prompt is empty.');
          return;
        }

        // 5. The model registry.
        const model = models.find((m) => m.slug === body.model);
        if (model === undefined) {
          fail(404, 'model_unknown', `There is no model called "${String(body.model)}".`, {
            slug: String(body.model),
          });
          return;
        }
        const unitCount = body.unit_count ?? 1;
        if (unitCount < model.min_unit_count || unitCount > model.max_unit_count) {
          fail(422, 'output_unit_count_invalid', 'That unit count is out of bounds.', {
            min: model.min_unit_count,
            max: model.max_unit_count,
            requested: unitCount,
          });
          return;
        }

        // 6. Prompt screening. Nothing is spent, by the caller or with the provider.
        if (rejectPrompts.has(body.prompt)) {
          fail(422, 'prompt_rejected', 'That prompt was refused before any work was done.', {
            category: 'test',
          });
          return;
        }

        // 7. charge(). `spec/ledger.md` §7.1 steps 6 to 10.
        const quoteUc = model.price_uc_per_unit * unitCount;

        if (quoteUc > 0) {
          // Step 7: the cap, inside the transaction, before any posting.
          //
          // This applies only when an API key authorised the spend. `charge()` reads
          // `api_key_daily_spend` for `apiKeyId`, and an x402 payer has no key: the
          // contract gives it a wallet of kind `x402_payer` with no session and no API
          // keys. The daily cap therefore does not apply to a paid request, and the only
          // ceiling on that path is the one the paying agent sets for itself.
          if (!paid && spentTodayUc + quoteUc > dailyCapUc) {
            const stored = {
              error: {
                code: 'spend_cap_exceeded',
                message: `This costs ${quoteUc} micro-credits and only ${dailyCapUc - spentTodayUc} of today's budget is left.`,
                details: {
                  api_key_id: KEY_ID,
                  daily_cap_uc: dailyCapUc,
                  spent_today_uc: spentTodayUc,
                  requested_uc: quoteUc,
                  remaining_uc: dailyCapUc - spentTodayUc,
                  resets_at: nextUtcMidnight(now()),
                },
                request_id: rid,
                retry_after_seconds: null,
                docs: 'https://watt.locker/docs/errors#spend_cap_exceeded',
              },
            };
            // Stored, because a 402 is a result and `spec/ledger.md` §6.3 replays it.
            idempotency.set(scope, { status: 402, body: JSON.stringify(stored) });
            send(402, stored);
            return;
          }
          // Step 8: the balance.
          if (!paid && quoteUc > balanceUc) {
            const stored = {
              error: {
                code: 'insufficient_balance',
                message: `Your balance is ${balanceUc} and this costs ${quoteUc}.`,
                details: {
                  balance_uc: balanceUc,
                  held_uc: 0,
                  available_uc: balanceUc,
                  required_uc: quoteUc,
                },
                request_id: rid,
                retry_after_seconds: null,
                docs: 'https://watt.locker/docs/errors#insufficient_balance',
              },
            };
            idempotency.set(scope, { status: 402, body: JSON.stringify(stored) });
            send(402, stored);
            return;
          }
        }

        const id = outputId();
        const createdAt = now().toISOString();

        if (quoteUc > 0) {
          // An x402 payment is credited and then charged, so the payer's balance is
          // unchanged on net, and no key's day spend moves because no key was used.
          if (!paid) {
            balanceUc -= quoteUc;
            spentTodayUc += quoteUc;
          }
          postings.push({ kind: 'charge', amount_uc: quoteUc, output_id: id, spent_after_uc: spentTodayUc });
        }

        // 8. The work. A scripted failure always refunds.
        if (failPrompts.has(body.prompt)) {
          if (quoteUc > 0) {
            balanceUc += quoteUc;
            // §9.1 step 7: the day's spend is not decremented on refund.
            postings.push({ kind: 'refund', amount_uc: quoteUc, output_id: id, spent_after_uc: spentTodayUc });
          }
          const record = {
            id,
            model: model.slug,
            kind: model.kind,
            state: 'failed',
            unit_count: unitCount,
            quoted_uc: quoteUc,
            charged_uc: quoteUc,
            refunded_uc: quoteUc,
            failure_code: 'output_failed',
            file_url: null,
            content_type: null,
            bytes: null,
            width: null,
            height: null,
            duration_ms: null,
            receipt_id: null,
            created_at: createdAt,
            completed_at: createdAt,
            expires_at: new Date(now().getTime() + 86_400_000).toISOString(),
          };
          outputs.set(id, record);
          const stored = {
            error: {
              code: 'output_failed',
              message: 'The provider broke that output. It has been refunded.',
              details: { output_id: id, refunded_uc: quoteUc, refund_entry_id: `led_${id.slice(4)}` },
              request_id: rid,
              retry_after_seconds: null,
              docs: 'https://watt.locker/docs/errors#output_failed',
            },
          };
          // 502 is >= 500, so it is not stored against the key: `spec/ledger.md` §6.3.
          send(502, stored);
          return;
        }

        const record = {
          id,
          model: model.slug,
          kind: model.kind,
          state: 'ready',
          unit_count: unitCount,
          quoted_uc: quoteUc,
          charged_uc: quoteUc,
          refunded_uc: 0,
          failure_code: null,
          file_url: `https://api.watt.locker/v1/outputs/${id}/file`,
          content_type: model.kind === 'image' ? 'image/png' : model.kind === 'clip' ? 'video/mp4' : 'audio/mpeg',
          bytes: 1_482_301,
          width: model.kind === 'image' ? 1344 : null,
          height: model.kind === 'image' ? 768 : null,
          duration_ms: model.kind === 'clip' ? 5_000 : null,
          receipt_id: `rcp_${id.slice(4)}`,
          created_at: createdAt,
          completed_at: createdAt,
          expires_at: new Date(now().getTime() + 86_400_000).toISOString(),
        };
        outputs.set(id, record);
        idempotency.set(scope, { status: 201, body: JSON.stringify(record) });
        send(201, record, { location: `/v1/outputs/${id}` });
        return;
      }

      fail(404, 'not_found', 'This fixture does not serve that path.');
    });
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('cap-ledger: no address');

  return {
    url: `http://127.0.0.1:${address.port}`,
    apiKey: API_KEY,
    keyId: KEY_ID,
    walletAddress: WALLET_ADDRESS,
    requests,
    postings,
    spentTodayUc: () => spentTodayUc,
    balanceUc: () => balanceUc,
    dailyCapUc: () => dailyCapUc,
    setEnabled: (value: boolean) => {
      enabled = value;
    },
    stop() {
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
