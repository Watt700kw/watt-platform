/**
 * A contract mock server, generated from `spec/openapi.yaml`.
 *
 * The agent layer and the dashboard need a server that answers exactly as the contract
 * says, and they can be built and tested against this one without the real API.
 *
 * It has no ledger, no provider, no chain and no business logic. It holds a little
 * state so a lifecycle is coherent (create an instance, read it back, stop it), and
 * every response body is generated from the contract's own schemas and examples. If a
 * response here is wrong, the contract is wrong: `test/harness/conformance.ts` runs the
 * conformance suite against this server, so the suite and the contract check each
 * other.
 *
 * It is not an implementation. It reports that a machine started because the contract
 * says what a started machine looks like. It never says what a charge should be; that
 * is `spec/ledger.md` and the ledger.
 *
 *     const mock = await startMock();
 *     const res = await fetch(`${mock.url}/v1/machines`);
 *     await mock.stop();
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

import { contract, deref, match, type Operation } from './contract.ts';
import { type Schema } from './jsonschema.ts';
import { idFactory, type IdFactory } from './ids.ts';
import { testClock, type Clock } from './clock.ts';
import { assertIntegerFields, MoneyError } from './money.ts';

export type MockOptions = {
  clock?: Clock;
  ids?: IdFactory;
  /** When false, every request is treated as authenticated. Defaults to true. */
  enforceAuth?: boolean;
  /** When false, a missing Idempotency-Key is not rejected. Defaults to true. */
  enforceIdempotency?: boolean;
};

/**
 * Two resources in the states the product promises are about.
 *
 * The conformance suite cannot create either from outside, since it cannot make a
 * provider fail to answer, so it is given an id and checks what the server says about
 * it. The mock serves these so the suite's own checks can be exercised.
 */
export const SCENARIO_IDS = {
  /** Allocated, billed to us, never answered. Must have charged nothing. */
  neverStartedInstance: 'ins_01JDPQ7W8Z4X0V9M3K2YT6NEVR',
  /** The provider broke it. Must have been refunded in full. */
  failedOutput: 'out_01JDPQ7W8Z4X0V9M3K2YT6FA1D',
} as const;

/** What the mock says about each scenario resource. */
const SCENARIO_STATE: Record<string, Record<string, unknown>> = {
  [SCENARIO_IDS.neverStartedInstance]: {
    state: 'failed',
    answered_at: null,
    stopped_at: null,
    stop_reason: 'never_answered',
    metered_seconds: 0,
    charged_uc: 0,
    attempt_count: 2,
    seconds_of_balance_remaining: null,
    notebook_url: null,
  },
  [SCENARIO_IDS.failedOutput]: {
    state: 'failed',
    failure_code: 'output_failed',
    charged_uc: 3000,
    refunded_uc: 3000,
    file_url: null,
    content_type: null,
    bytes: null,
    width: null,
    height: null,
    duration_ms: null,
    completed_at: null,
  },
};

export type MockServer = {
  url: string;
  /** Every request the server handled, for assertions. */
  requests: Array<{ method: string; path: string; operationId: string | null; status: number }>;
  /** A session token the mock accepts. */
  sessionToken: string;
  /** An API key the mock accepts. */
  apiKey: string;
  /**
   * Sessions the caller may burn on an operation that revokes the credential presenting
   * it. See `DESTROYS_PRESENTING_CREDENTIAL` in conformance.ts: only a server can mint a
   * session, so a suite that checks `logout` needs tokens from the server.
   */
  disposableSessionTokens: string[];
  stop(): Promise<void>;
};

/* ------------------------------------------------------------------ examples */

/**
 * A value that satisfies `schema`, preferring the contract's own examples.
 *
 * A hand-written example in the contract is preferred over a generated value: it is
 * what a reader of the document expects to see, and the examples carry the figures
 * published on the landing page.
 */
export function sample(node: unknown, seed = 0, fieldName?: string): unknown {
  const s = deref<Record<string, unknown>>(node);
  if (s === null || typeof s !== 'object') return null;

  if (Array.isArray(s['examples']) && s['examples'].length > 0) {
    return freshenExpiry(s['examples'][seed % s['examples'].length], fieldName);
  }
  if ('example' in s) return freshenExpiry(s['example'], fieldName);
  if ('const' in s) return s['const'];
  if (Array.isArray(s['enum']) && s['enum'].length > 0) return s['enum'][0];

  if (Array.isArray(s['oneOf'])) return sample((s['oneOf'] as unknown[])[0], seed);
  if (Array.isArray(s['anyOf'])) return sample((s['anyOf'] as unknown[])[0], seed);
  if (Array.isArray(s['allOf'])) {
    // Merge the branches; the contract uses allOf only to attach a description to a $ref.
    const merged: Record<string, unknown> = {};
    for (const branch of s['allOf'] as unknown[]) {
      const value = sample(branch, seed);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        Object.assign(merged, value);
      } else if (value !== null) {
        return value;
      }
    }
    return Object.keys(merged).length > 0 ? merged : sampleByType(s, seed);
  }

  return sampleByType(s, seed, fieldName);
}

function firstType(s: Record<string, unknown>): string {
  const t = s['type'];
  if (Array.isArray(t)) {
    const concrete = (t as string[]).find((x) => x !== 'null');
    return concrete ?? 'null';
  }
  if (typeof t === 'string') return t;
  if (s['properties'] !== undefined) return 'object';
  if (s['items'] !== undefined) return 'array';
  return 'string';
}

function sampleByType(s: Record<string, unknown>, seed: number, fieldName?: string): unknown {
  switch (firstType(s)) {
    case 'object': {
      const out: Record<string, unknown> = {};
      const properties = (s['properties'] ?? {}) as Record<string, unknown>;
      const required = new Set((s['required'] as string[] | undefined) ?? []);
      for (const [name, sub] of Object.entries(properties)) {
        // Required fields always; optional ones too, so a consumer sees the full shape.
        // The name is passed down because a date-time means different things under
        // different names — see sampleString.
        const value = sample(sub, seed, name);
        if (value === undefined) continue;
        out[name] = value;
      }
      for (const name of required) {
        if (!(name in out)) out[name] = null;
      }
      return out;
    }
    case 'array': {
      const items = s['items'];
      if (items === undefined) return [];
      const min = typeof s['minItems'] === 'number' ? s['minItems'] : 1;
      const count = Math.max(min, 1);
      return Array.from({ length: count }, (_, i) => sample(items, seed + i, fieldName));
    }
    case 'integer':
    case 'number': {
      const min = typeof s['minimum'] === 'number' ? s['minimum'] : 0;
      const max = typeof s['maximum'] === 'number' ? s['maximum'] : min + 1000;
      return Math.min(Math.max(min, 1), max);
    }
    case 'boolean':
      return true;
    case 'null':
      return null;
    default:
      return sampleString(s, fieldName);
  }
}

/**
 * Field names whose date-time must be in the future to mean anything.
 *
 * These are generated live. A fixed instant would be in the past, and a client that
 * validates an x402 challenge's expiry could not complete the handshake. Fields that
 * record what happened keep the fixed instant, which tests that pin `created_at` or
 * `stopped_at` rely on.
 */
const FUTURE_DATED = /expires_at$|expires$|valid_until$|not_after$|deadline_at$|good_until$/;

/** An instant two minutes out, matching the `max_timeout_seconds: 120` in the challenge. */
function soon(): string {
  return new Date(Date.now() + 120_000).toISOString();
}

/**
 * Replaces an expiry in a hand-written example with a live one.
 *
 * A written example is otherwise served as it stands. An expiry is the exception: a
 * fixed instant is unpayable the day after it is written, so the mock serves the
 * contract's example with the clock moved on.
 *
 * Recursive, because the expiry is usually nested — `details.accepts[0].expires_at`.
 */
function freshenExpiry(value: unknown, fieldName?: string): unknown {
  if (typeof value === 'string') {
    const looksLikeInstant = /^\d{4}-\d{2}-\d{2}T/.test(value);
    if (fieldName !== undefined && FUTURE_DATED.test(fieldName) && looksLikeInstant) return soon();
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => freshenExpiry(item, fieldName));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = freshenExpiry(inner, key);
    }
    return out;
  }
  return value;
}

function sampleString(s: Record<string, unknown>, fieldName?: string): string {
  const pattern = typeof s['pattern'] === 'string' ? s['pattern'] : undefined;
  const format = typeof s['format'] === 'string' ? s['format'] : undefined;

  if (format === 'date-time') {
    if (fieldName !== undefined && FUTURE_DATED.test(fieldName)) return soon();
    return '2026-11-27T14:02:20.118Z';
  }
  if (format === 'date') return '2026-11-27';
  if (format === 'uri') return 'https://api.watt.locker/v1/example';

  if (pattern !== undefined) {
    const known: Array<[RegExp, string]> = [
      [/req_/, 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
      // `TokenStanding.balance_tokens`: whole tokens as a decimal string.
      [/^\^\[0-9\]\+\$$/, '250000'],
      [/\^0x\[0-9a-fA-F\]\{40\}/, '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1'],
      [/\^0x\[0-9a-f\]\{64\}/, `0x${'4f'.repeat(32)}`],
      [/\^0x\[0-9a-fA-F\]\{130\}/, `0x${'ab'.repeat(65)}`],
      // `TopupIntent.transfer.data`: calldata of any length. A real `transfer(to, n)`
      // so the sample is something a wallet would actually send.
      [
        /\^0x\[0-9a-fA-F\]\+\$/,
        `0xa9059cbb${'0'.repeat(24)}4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1${(20_000_000).toString(16).padStart(64, '0')}`,
      ],
      // `TopupSubmitRequest.tx_hash`, which takes either case.
      [/\^0x\[0-9a-fA-F\]\{64\}/, `0x${'4f'.repeat(32)}`],
      [/\^wk_/, `wk_${'0123456789ABCDEFGHJKMNPQRSTVWXYZ'.slice(0, 32)}`],
      [/\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}T/, '2026-11-27T14'],
      [/\^\[0-9a-f\]\{32\}/, 'a'.repeat(32)],
      // A neutral prefix. A real one (`ins_`) would make every id-shaped field look
      // like an instance id.
      [/\[0-9A-HJKMNP-TV-Z\]\{26\}/, 'obj_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
      [/a-z0-9\]\[a-z0-9-\]\{1,31\}/, 'rtx4090-24'],
      [/a-z0-9\]\[a-z0-9-\]\{1,47\}/, 'picture-wide'],
      [/A-Za-z0-9_\.:-/, 'idem-0123456789'],
      [/\^\[a-z\]\[a-z0-9_\]/, 'not_found'],
    ];
    for (const [probe, value] of known) {
      if (probe.test(pattern)) return value;
    }
    throw new Error(
      `mock: no sample value for pattern /${pattern}/. Add one to sampleString rather ` +
        `than letting the mock serve something the contract forbids.`,
    );
  }

  const min = typeof s['minLength'] === 'number' ? s['minLength'] : 0;
  const base = 'example';
  return base.length >= min ? base : base.padEnd(min, 'x');
}

/* -------------------------------------------------------------------- server */

type Stored = Record<string, unknown>;

function errorBody(code: string, message: string, status: number, details: unknown = null) {
  void status;
  return {
    error: {
      code,
      message,
      details,
      request_id: `req_${randomUUID().replace(/-/g, '').toUpperCase().slice(0, 26).replace(/[ILOU]/g, '0')}`,
      retry_after_seconds: null,
      docs: `https://watt.locker/docs/errors#${code}`,
    },
  };
}

/** The success status an operation declares, preferring 2xx with a body. */
function successStatus(op: Operation): string {
  const codes = Object.keys(op.responses).filter((c) => /^2\d\d$/.test(c));
  const withBody = codes.find((c) => op.responses[c]?.schema != null);
  return withBody ?? codes[0] ?? '200';
}

export async function startMock(options: MockOptions = {}): Promise<MockServer> {
  const clock = options.clock ?? testClock();
  const ids = options.ids ?? idFactory({ seed: 42 });
  const enforceAuth = options.enforceAuth ?? true;
  const enforceIdempotency = options.enforceIdempotency ?? true;

  const sessionToken = 'mock-session-0123456789abcdef';

  /*
   * Tokens `POST /v1/auth/logout` has revoked.
   *
   * The contract says: "Revokes the presenting session token. Other sessions are
   * untouched." The mock keeps that, so the suite's handling of `logout` is tested
   * against a server that really revokes.
   */
  const revoked = new Set<string>();

  /*
   * Two more sessions the mock accepts, for the suite to burn on `logout`.
   *
   * Only the server can mint a session, so a suite checking a credential-destroying
   * operation needs tokens from it. These two let `--mock` exercise every operation in
   * the contract, `logout` included.
   */
  const disposableSessionTokens = [
    'mock-session-disposable-1111111111',
    'mock-session-disposable-2222222222',
  ];
  const apiKey = `wk_${'0123456789ABCDEFGHJKMNPQRSTVWXYZ'.slice(0, 32)}`;

  const requests: MockServer['requests'] = [];
  /** Idempotency records, so a replay really does return the first body. */
  const idempotency = new Map<string, { status: number; body: string }>();
  /** A little state, so a lifecycle reads coherently. */
  const created = new Map<string, Stored>();

  const doc = contract();

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const method = (req.method ?? 'GET').toUpperCase();
      const path = (req.url ?? '/').split('?')[0]!;
      const requestId = `req_01JDPQ7W8Z4X0V9M3K2YT6B5AC`;

      const send = (status: number, body: unknown, extra: Record<string, string> = {}): void => {
        const text = body === null ? '' : JSON.stringify(body);
        res.writeHead(status, {
          'content-type': 'application/json',
          'x-request-id': requestId,
          ...extra,
        });
        res.end(text);
        requests.push({ method, path, operationId: matched?.operation.operationId ?? null, status });
      };

      const matched = match(method, path);
      if (matched === null) {
        const anyMethod = contract().paths[path] !== undefined;
        if (anyMethod) {
          send(405, errorBody('method_not_allowed', 'That path does not take this method.', 405));
        } else {
          send(404, errorBody('not_found', 'No such resource.', 404));
        }
        return;
      }

      const op = matched.operation;

      /* x402, before the generic auth gate.
       *
       * createOutput declares `security: [session, key, {}]`. The `{}` does not mean
       * "anonymous is fine"; it means "x402 is also a credential". An unauthenticated
       * call with no X-Payment gets the challenge; with one, it is paid for. Reading
       * the `{}` as an open endpoint would make this an open image-generation endpoint
       * with no account, which is a serious legal and safety risk. */
      if (enforceAuth && op.operationId === 'createOutput') {
        const credential = req.headers['authorization'];
        const payment = req.headers['x-payment'];
        const hasCredential = typeof credential === 'string' && credential.trim() !== '';
        if (!hasCredential && typeof payment !== 'string') {
          send(
            402,
            errorBody('payment_required', 'This output costs $0.003. Pay and retry.', 402, {
              accepts: [sample(doc.components['schemas']?.['PaymentRequirement'])],
            }),
            { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
          );
          return;
        }
      }

      /* auth */
      if (enforceAuth && !op.public) {
        const header = req.headers['authorization'];
        const token = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : '';
        if (token === '') {
          // `credentials`, not `accepts`: the latter is the x402 challenge's and holds
          // objects. See spec/errors.md §3.
          send(401, errorBody('unauthenticated', 'This needs a credential.', 401, {
            credentials: ['session', 'api_key', 'x402'],
          }));
          return;
        }
        if (token !== sessionToken && token !== apiKey && !disposableSessionTokens.includes(token)) {
          send(401, errorBody('api_key_invalid', 'That credential is not valid.', 401));
          return;
        }
        if (revoked.has(token)) {
          // The code every later request receives once its token is revoked.
          send(401, errorBody('session_revoked', 'That session was revoked.', 401));
          return;
        }
        // An API key can never manage keys, sign out a session, or move money off the
        // platform. This is read from the contract's own security block
        // (`op.sessionOnly`), so it covers session-only reads such as `listPayouts`,
        // `getPayout` and `getTopupIntent` as well as the writes.
        if (token === apiKey && op.sessionOnly) {
          send(403, errorBody('session_required', 'This needs a session, not a key.', 403, {
            required_credential: 'session',
          }));
          return;
        }
      }

      /* The request-edge integer check.
       *
       * Before anything looks at the body's meaning. A bigint column does not refuse a
       * decimal: PostgreSQL rounds 2.5 to 3, silently, so this is the only defence.
       * spec/ledger.md §2.2 has the measurement, and the conformance suite probes every
       * money field the contract accepts. */
      if (raw.trim() !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          send(400, errorBody('bad_request', 'That body is not valid JSON.', 400));
          return;
        }
        try {
          assertIntegerFields(parsed);
        } catch (error: unknown) {
          if (error instanceof MoneyError) {
            send(
              422,
              errorBody('validation_failed', 'One field is not an integer.', 422, {
                fields: [
                  {
                    path: error.field,
                    code: error.code,
                    message: error.message,
                  },
                ],
              }),
            );
            return;
          }
          throw error;
        }
      }

      /* idempotency */
      if (op.requiresIdempotencyKey && enforceIdempotency) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || key === '') {
          send(400, errorBody('idempotency_key_required', 'This call needs an Idempotency-Key header.', 400, {
            header: 'Idempotency-Key',
          }));
          return;
        }
        if (!/^[A-Za-z0-9_.:-]{8,255}$/.test(key)) {
          send(400, errorBody('idempotency_key_malformed', 'That Idempotency-Key is not well formed.', 400));
          return;
        }
        const scope = `${method} ${op.path} ${key}`;
        const prior = idempotency.get(scope);
        if (prior !== undefined) {
          res.writeHead(prior.status, {
            'content-type': 'application/json',
            'x-request-id': requestId,
            'idempotent-replay': 'true',
          });
          res.end(prior.body);
          requests.push({ method, path, operationId: op.operationId, status: prior.status });
          return;
        }
        // Fall through, and record below.
        const status = Number(successStatus(op));
        const body = buildBody(op, status, matched.params, created, ids, clock, raw);
        idempotency.set(scope, { status, body: body === null ? '' : JSON.stringify(body) });
        send(status, body);
        return;
      }

      /* body validation, enough to exercise a client's error handling */
      if (op.requestBodyRequired && raw.trim() === '') {
        send(400, errorBody('bad_request', 'This call needs a JSON body.', 400));
        return;
      }

      /* logout, which is the one operation that changes what a later request may do.
       *
       * Everything else the mock serves is stateless by design. This one is stateful
       * because the contract makes it so. "Other sessions are untouched", so only the
       * presenting token goes into the set. */
      if (op.operationId === 'logout') {
        const header = req.headers['authorization'];
        const presenting = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : '';
        if (presenting !== '') revoked.add(presenting);
        send(204, null);
        return;
      }

      const status = Number(successStatus(op));
      send(status, buildBody(op, status, matched.params, created, ids, clock, raw));
    });
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock: no address');

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    sessionToken,
    apiKey,
    disposableSessionTokens,
    async stop() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

/** The `$ref` name of a response schema, for keying the mock's little state store. */
function schemaName(node: unknown): string {
  if (node === null || typeof node !== 'object') return 'anonymous';
  const ref = (node as Record<string, unknown>)['$ref'];
  if (typeof ref === 'string') return ref.split('/').pop() ?? 'anonymous';
  return 'anonymous';
}

function buildBody(
  op: Operation,
  status: number,
  params: Record<string, string>,
  created: Map<string, Stored>,
  ids: IdFactory,
  clock: Clock,
  rawRequest: string,
): unknown {
  void ids;
  void clock;
  void rawRequest;
  const declared = op.responses[String(status)];
  if (declared === undefined || declared.schema == null) return null;

  // The media type's example first, then the schema's, then generation. The example is
  // the contract's own answer and the mock's job is to serve it — with any expiry moved
  // on to now, so a client that validates one can still complete the exchange.
  const body =
    declared.example === undefined
      ? (sample(declared.schema) as Record<string, unknown> | unknown)
      : freshenExpiry(structuredClone(declared.example));

  // Make a read reflect the id that was asked for, so a lifecycle reads coherently
  // rather than returning the same example id for every resource.
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    for (const [name, value] of Object.entries(params)) {
      const field = name.endsWith('_id') ? 'id' : name;
      if (field in record && typeof record[field] === 'string') record[field] = value;
    }
    // The scenario resources win over anything generated or stored: their whole purpose
    // is to say one specific thing about one specific id.
    const scenario = typeof record['id'] === 'string' ? SCENARIO_STATE[record['id'] as string] : undefined;
    if (scenario !== undefined) {
      Object.assign(record, scenario);
      return body;
    }

    // Keyed by the response's schema name as well as the id, because state is per
    // resource type: two resources can share an id, and one path prefix can serve two
    // types (/v1/topups serves both a TopupIntent and a Deposit).
    const family = schemaName(declared.schema);
    const idValue = record['id'];
    if (typeof idValue === 'string') {
      const key = `${family}#${idValue}`;
      const prior = created.get(key);
      if (prior !== undefined) Object.assign(record, prior);
      else created.set(key, { ...record });
    }
  }

  return body;
}

export { type Schema };
