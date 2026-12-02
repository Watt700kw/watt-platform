/**
 * The conformance suite.
 *
 * Point this at any server that claims to implement `spec/openapi.yaml` and it reports
 * where the server and the contract disagree.
 *
 *     import { runConformance } from '#harness/index.ts';
 *     const report = await runConformance({ baseUrl: 'http://localhost:8787', ... });
 *     assert.deepEqual(report.failures, []);
 *
 * What it checks:
 *
 *   1. **Every declared operation exists.** A 404 or 405 on a path in the contract means
 *      the server is missing a route, which no amount of manual testing finds reliably.
 *   2. **Every response body validates against its declared schema.** Including the error
 *      bodies, because `spec/errors.md` §1 says there is one envelope in the whole
 *      product and a second shape would be found by a client, not by us.
 *   3. **`X-Request-Id` is on every response, including errors**, because it is the only
 *      thing a user can quote in a bug report.
 *   4. **The status code is one the operation declares.** A route that returns a
 *      perfectly good body under a status the contract does not list is still a broken
 *      contract.
 *   5. **Money fields are integers in every response.** A JSON number passes
 *      `type: integer` only if a validator is looking, so this is checked explicitly.
 *   6. **The idempotency contract.** A missing key on an operation that needs one is
 *      rejected; a replay returns the first body **byte-for-byte** with
 *      `Idempotent-Replay: true`.
 *   7. **Unauthenticated access is refused** where the contract requires a credential,
 *      and permitted where it does not.
 *
 * It sends no request that could spend money against a real balance: every probe is a
 * read, an unauthenticated call, or a mutating call with a key scoped to the run. To
 * exercise the mutating paths, pass `allowMutations: true` and point this at a
 * disposable environment.
 */

import { contract, operations, type Operation } from './contract.ts';
import { validate, explain, type Violation } from './jsonschema.ts';
import { isQuantityField } from './money.ts';
import { deref } from './contract.ts';

/**
 * Concrete resources the server can show us, so the suite can check the promises that
 * need a state it cannot create from outside.
 *
 * The caller supplies these from its own fixtures. Omitting them does not quietly skip
 * the promise: the report lists it as **unchecked**, and `--require-promises` turns that
 * into a failure.
 */
export type PromiseScenarios = {
  /** An instance that was allocated and never answered. Must have charged nothing. */
  neverStartedInstanceId?: string;
  /** An output that failed or was blocked. Must have been refunded in full. */
  failedOutputId?: string;
};

/**
 * Operations that destroy the credential presenting them.
 *
 * `POST /v1/auth/logout` revokes the presenting session token. Sent with the token the
 * rest of the run uses, it would make every later operation answer `401
 * session_revoked`, so it is sent with one of `disposableSessionTokens` instead. Without
 * one the operation is skipped with the reason. Ordering `logout` last is not used
 * because it would depend on the order of operations in the contract.
 *
 * `conformance.test.ts` asserts this list against the contract: any operation whose text
 * says it revokes the presenting credential must be in here.
 */
export const DESTROYS_PRESENTING_CREDENTIAL = ['logout'];

export type ConformanceOptions = {
  baseUrl: string;
  /** A session token the server accepts. Without it, only public operations are checked. */
  sessionToken?: string;
  /**
   * Tokens the suite may burn, one per operation in `DESTROYS_PRESENTING_CREDENTIAL`.
   *
   * Only the server under test can mint a session, so the caller supplies these. Each is
   * used for exactly one operation and never reused, and `sessionToken` is never sent to
   * an operation that would revoke it.
   */
  disposableSessionTokens?: string[];
  /** An API key the server accepts. */
  apiKey?: string;
  /**
   * Whether to send mutating requests. **Off by default**: pointed at production this
   * would create instances and charge money. On, it still only sends bodies built from
   * the contract's own examples.
   */
  allowMutations?: boolean;
  /** Only check these operation ids. */
  only?: string[];
  /** Skip these operation ids. */
  skip?: string[];
  /** Concrete values for path parameters, e.g. `{ instance_id: 'ins_…' }`. */
  pathValues?: Record<string, string>;
  /** Replaces `globalThis.fetch`, for a server reached some other way. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Resources that let the product-promise checks run. See PromiseScenarios. */
  scenarios?: PromiseScenarios;
  /** When true, a promise that could not be checked is a failure rather than a note. */
  requirePromises?: boolean;
};

export type Finding = {
  operationId: string;
  method: string;
  path: string;
  check: string;
  detail: string;
};

/**
 * Thrown when the server could not be reached at all.
 *
 * A server that is not listening is not a conformance finding. It is the run failing to
 * start, and is reported as such rather than as every operation failing.
 */
export class ServerUnreachable extends Error {
  readonly baseUrl: string;
  constructor(baseUrl: string, cause: unknown) {
    super(
      `conformance: ${baseUrl} did not answer (${(cause as Error)?.message ?? 'unknown error'}). ` +
        `Is the server running, and is --base pointing at it?`,
    );
    this.name = 'ServerUnreachable';
    this.baseUrl = baseUrl;
  }
}

export type ConformanceReport = {
  checked: number;
  passed: number;
  failures: Finding[];
  /** Operations not exercised, with the reason. */
  skipped: Array<{ operationId: string; reason: string }>;
  /**
   * The product promises, and whether each was verified against this server. These are
   * sentences on the website, so they belong in a suite that can fail a build.
   */
  promises: Array<{
    promise: string;
    /**
     * `kept` and `broken` are answers. The other two are distinct.
     *
     * `unchecked` means the caller could have checked it and did not: the operation is
     * in this run and no scenario id was given. That is what `--require-promises` fails
     * on.
     *
     * `out_of_scope` means the operation that would answer it is not in this run at all,
     * for example `getInstance` under `--for api`. A slice with no promise operations in
     * it does not fail for having none, because no id the caller could supply would
     * satisfy the flag.
     */
    status: 'kept' | 'broken' | 'unchecked' | 'out_of_scope';
    detail: string;
  }>;
};

const DEFAULT_PATH_VALUES: Record<string, string> = {
  key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  instance_id: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  output_id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  receipt_id: 'rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  deposit_id: 'dep_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  payout_id: 'pay_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  intent_id: 'tui_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  ssh_key_id: 'ssh_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  token_id: 'htk_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  machine_id: 'hmc_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  job_id: 'hjb_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  slug: 'rtx4090-24',
  hour: '2026-11-27T14',
};

function concretePath(op: Operation, values: Record<string, string>): string {
  let out = op.path;
  for (const name of op.pathParameters) {
    const value = values[name] ?? DEFAULT_PATH_VALUES[name];
    if (value === undefined) throw new Error(`conformance: no value for path parameter "${name}"`);
    out = out.replace(`{${name}}`, encodeURIComponent(value));
  }
  return out;
}

/** Every `*_uc`-style field in a response body must be an integer. */
function nonIntegerQuantities(body: unknown, path = ''): string[] {
  if (body === null || typeof body !== 'object') return [];
  if (Array.isArray(body)) {
    return body.flatMap((item, i) => nonIntegerQuantities(item, `${path}[${i}]`));
  }
  const out: string[] = [];
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    const here = path === '' ? key : `${path}.${key}`;
    if (isQuantityField(key) && typeof value === 'number' && !Number.isInteger(value)) {
      out.push(`${here} = ${value}`);
    }
    out.push(...nonIntegerQuantities(value, here));
  }
  return out;
}

/**
 * Every quantity-named property a request body accepts, as a dotted path.
 *
 * Walks the schema rather than a fixture, so a field nobody has written an example for is
 * still probed. `oneOf` branches are all walked: a body that can take `amount_uc` in only
 * one of its shapes still has to refuse a decimal there.
 */
function quantityPaths(node: unknown, seen = new Set<unknown>(), prefix = ''): string[] {
  const schema = deref<Record<string, unknown>>(node);
  if (schema === null || typeof schema !== 'object' || seen.has(schema)) return [];
  seen.add(schema);

  const out: string[] = [];
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    for (const branch of (schema[key] as unknown[] | undefined) ?? []) {
      out.push(...quantityPaths(branch, seen, prefix));
    }
  }

  const properties = (schema['properties'] as Record<string, unknown> | undefined) ?? {};
  for (const [name, sub] of Object.entries(properties)) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    if (isQuantityField(name)) out.push(path);
    out.push(...quantityPaths(sub, seen, path));
  }
  return [...new Set(out)];
}

function setPath(body: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let node: Record<string, unknown> = body;
  for (const part of parts.slice(0, -1)) {
    if (typeof node[part] !== 'object' || node[part] === null) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]!] = value;
}

export async function runConformance(options: ConformanceOptions): Promise<ConformanceReport> {
  const call = options.fetchImpl ?? fetch;
  const base = options.baseUrl.replace(/\/$/, '');
  const values = { ...DEFAULT_PATH_VALUES, ...(options.pathValues ?? {}) };
  const timeoutMs = options.timeoutMs ?? 10_000;

  const failures: Finding[] = [];
  const skipped: ConformanceReport['skipped'] = [];
  const promises: ConformanceReport['promises'] = [];
  let checked = 0;
  let passed = 0;

  const all = operations().filter((op) => {
    if (options.only !== undefined && !options.only.includes(op.operationId)) return false;
    if (options.skip !== undefined && options.skip.includes(op.operationId)) return false;
    return true;
  });

  const fail = (op: Operation, check: string, detail: string): void => {
    failures.push({ operationId: op.operationId, method: op.method.toUpperCase(), path: op.path, check, detail });
  };

  async function request(
    op: Operation,
    init: {
      auth?: 'session' | 'key' | 'none';
      idempotencyKey?: string;
      body?: unknown;
      /** A session token to use instead of the shared one. See DESTROYS_PRESENTING_CREDENTIAL. */
      token?: string;
    } = {},
  ): Promise<{ status: number; headers: Headers; text: string; json: unknown }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const sessionToken = init.token ?? options.sessionToken;
    const auth = init.auth ?? (op.public ? 'none' : sessionToken !== undefined ? 'session' : 'none');
    if (auth === 'session' && sessionToken !== undefined) {
      headers['authorization'] = `Bearer ${sessionToken}`;
    }
    if (auth === 'key' && options.apiKey !== undefined) {
      headers['authorization'] = `Bearer ${options.apiKey}`;
    }
    if (init.idempotencyKey !== undefined) headers['idempotency-key'] = init.idempotencyKey;

    let payload: string | undefined;
    if (init.body !== undefined) {
      payload = JSON.stringify(init.body);
      headers['content-type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await call(`${base}${concretePath(op, values)}`, {
          method: op.method.toUpperCase(),
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          signal: controller.signal,
        });
      } catch (cause: unknown) {
        // Not reachable is not non-conformant. See ServerUnreachable.
        throw new ServerUnreachable(base, cause);
      }
      const text = await response.text();
      let json: unknown = null;
      if (text !== '') {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined; // signalled below as a body that is not JSON
        }
      }
      return { status: response.status, headers: response.headers, text, json };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Checks a response against everything the contract says about it. */
  function checkResponse(
    op: Operation,
    label: string,
    result: { status: number; headers: Headers; text: string; json: unknown },
  ): boolean {
    let ok = true;

    // 3. X-Request-Id, on everything.
    if (result.headers.get('x-request-id') === null) {
      fail(op, 'x-request-id', `${label}: no X-Request-Id header on a ${result.status}`);
      ok = false;
    }

    // 1 and 4. The status must be one the operation declares.
    const declared = Object.keys(op.responses);
    const status = String(result.status);
    if (!declared.includes(status) && !declared.includes('default')) {
      fail(op, 'status', `${label}: returned ${status}, which the contract does not declare (${declared.join(', ')})`);
      ok = false;
      return ok;
    }

    if (result.json === undefined) {
      fail(op, 'body', `${label}: a ${status} body that is not JSON: ${result.text.slice(0, 120)}`);
      return false;
    }

    const schema = op.responses[status]?.schema ?? null;
    if (schema === null) {
      if (result.text.trim() !== '' && status !== '200') {
        fail(op, 'body', `${label}: a ${status} declares no body and returned ${result.text.length} bytes`);
        ok = false;
      }
      return ok;
    }

    // 2. The body validates against its declared schema.
    let violations: Violation[];
    try {
      // The schemas are full of `#/components/...` references, so they need the whole
      // document to resolve against, not just themselves.
      violations = validate(result.json, schema, { root: contract() });
    } catch (error: unknown) {
      fail(op, 'schema', `${label}: the schema could not be applied — ${(error as Error).message}`);
      return false;
    }
    if (violations.length > 0) {
      fail(op, 'schema', `${label} (${status}): ${explain(violations)}`);
      ok = false;
    }

    // 5. Money is integers.
    const floats = nonIntegerQuantities(result.json);
    if (floats.length > 0) {
      fail(op, 'integer-money', `${label}: non-integer quantity field(s): ${floats.join(', ')}`);
      ok = false;
    }

    return ok;
  }

  /*
   * The pool of burnable tokens, consumed in order. A copy, because consuming it must not
   * change the caller's array.
   */
  const disposable = [...(options.disposableSessionTokens ?? [])];

  for (const op of all) {
    const mutating = ['post', 'patch', 'put', 'delete'].includes(op.method);

    /*
     * An operation that revokes the credential presenting it gets its own token or gets
     * skipped. It never gets the shared one.
     */
    let burn: string | undefined;
    if (DESTROYS_PRESENTING_CREDENTIAL.includes(op.operationId)) {
      burn = disposable.shift();
      if (burn === undefined && options.sessionToken !== undefined) {
        skipped.push({
          operationId: op.operationId,
          reason:
            'it revokes the credential presenting it, and no disposable token was given. ' +
            'Pass disposableSessionTokens (--disposable on the CLI) with a token the run ' +
            'may burn; the shared token is deliberately not sent here, because every ' +
            'operation after this one would then fail as 401.',
        });
        continue;
      }
    }

    if (mutating && options.allowMutations !== true) {
      skipped.push({
        operationId: op.operationId,
        reason: 'mutating, and allowMutations was not set',
      });
      continue;
    }
    if (!op.public && options.sessionToken === undefined) {
      skipped.push({ operationId: op.operationId, reason: 'needs a credential and none was given' });
      continue;
    }

    checked += 1;
    let ok = true;

    // 7. Unauthenticated access, where the contract requires a credential.
    if (!op.public) {
      const anonymous = await request(op, { auth: 'none', ...(op.requiresIdempotencyKey ? { idempotencyKey: `conf-anon-${op.operationId}` } : {}) });
      const permitted = [401, 403, 402];
      if (!permitted.includes(anonymous.status)) {
        fail(op, 'auth', `an unauthenticated call returned ${anonymous.status}; the contract requires a credential`);
        ok = false;
      } else {
        checkResponse(op, 'unauthenticated', anonymous);
      }
    }

    // 6. Idempotency: the key is required when the contract says so.
    //
    // Always authenticated, even on an operation that also accepts x402. Idempotency is
    // scoped to a wallet, and an unauthenticated call to POST /v1/outputs is answered
    // with the x402 challenge before any header is looked at. Probing it anonymously
    // would test the challenge, not the key.
    const authFor =
      burn !== undefined || options.sessionToken !== undefined
        ? ('session' as const)
        : ('none' as const);
    const withToken = burn === undefined ? {} : { token: burn };
    if (op.requiresIdempotencyKey && options.allowMutations === true && authFor === 'session') {
      // A credential-destroying operation that also required a key would need one token
      // per probe; `conformance.test.ts` asserts none does, so this stays simple.
      const withoutKey = await request(op, { auth: authFor, ...withToken, body: op.requestBodyRequired ? {} : undefined });
      if (withoutKey.status !== 400) {
        fail(op, 'idempotency', `a call with no Idempotency-Key returned ${withoutKey.status}, expected 400`);
        ok = false;
      } else {
        const code = (withoutKey.json as { error?: { code?: string } })?.error?.code;
        if (code !== 'idempotency_key_required') {
          fail(op, 'idempotency', `a call with no Idempotency-Key returned code "${code}", expected idempotency_key_required`);
          ok = false;
        }
        checkResponse(op, 'no idempotency key', withoutKey);
      }
    }

    // The main call.
    const key = `conf-${op.operationId}-${Date.now()}`;
    const main = await request(op, {
      auth: authFor,
      ...withToken,
      ...(op.requiresIdempotencyKey ? { idempotencyKey: key } : {}),
      ...(op.requestBodyRequired ? { body: {} } : {}),
    });
    if (!checkResponse(op, 'request', main)) ok = false;

    // 6. A replay returns the first body byte-for-byte.
    if (op.requiresIdempotencyKey && options.allowMutations === true && main.status < 500) {
      const replay = await request(op, {
        auth: authFor,
        ...withToken,
        idempotencyKey: key,
        ...(op.requestBodyRequired ? { body: {} } : {}),
      });
      if (replay.status !== main.status) {
        fail(op, 'idempotent-replay', `a replay returned ${replay.status}, the first attempt returned ${main.status}`);
        ok = false;
      } else if (replay.text !== main.text) {
        fail(op, 'idempotent-replay', 'a replay returned a different body; spec/ledger.md §6.4 requires byte-for-byte');
        ok = false;
      } else if (replay.headers.get('idempotent-replay') !== 'true') {
        fail(op, 'idempotent-replay', 'a replay did not set Idempotent-Replay: true');
        ok = false;
      }
    }

    if (ok) passed += 1;
  }

  /* ------------------------------------------------------------------ promises
   *
   * The product promises, checked against the running server. Each one is a sentence on
   * the website or in spec/errors.md §2, which is why it belongs in a suite that can fail
   * a build rather than in a document.
   */

  const notePromise = (
    promise: string,
    status: 'kept' | 'broken' | 'unchecked' | 'out_of_scope',
    detail: string,
  ): void => {
    promises.push({ promise, status, detail });
    if (status === 'broken' || (status === 'unchecked' && options.requirePromises === true)) {
      failures.push({
        operationId: '(promise)',
        method: '',
        path: '',
        check: status === 'broken' ? 'promise-broken' : 'promise-unchecked',
        detail: `${promise} — ${detail}`,
      });
    }
  };

  /**
   * "Integer micro-credits. Never floats, anywhere, at any layer."
   *
   * Mandatory and always run. A `bigint` column does not refuse a decimal: PostgreSQL
   * rounds 2.5 to 3, silently, so the request edge is the only defence. `spec/ledger.md`
   * §2.2 has the measurement. A server that accepts `"amount_uc": 2.5` charges a user
   * three micro-credits for two and a half.
   */
  const MONEY_PROMISE = 'A non-integer in a money field is refused, never rounded';
  if (options.allowMutations === true && options.sessionToken !== undefined) {
    const probed: string[] = [];
    const accepted: string[] = [];

    for (const op of all) {
      if (op.requestBodySchema === null) continue;
      if (!['post', 'patch', 'put'].includes(op.method)) continue;

      for (const path of quantityPaths(op.requestBodySchema)) {
        const body: Record<string, unknown> = {};
        setPath(body, path, 2.5);
        probed.push(`${op.operationId}:${path}`);

        const result = await request(op, {
          auth: 'session',
          ...(op.requiresIdempotencyKey ? { idempotencyKey: `conf-decimal-${op.operationId}-${path}`.replace(/\./g, '-').slice(0, 200) } : {}),
          body,
        });

        if (result.status < 300) {
          accepted.push(`${op.operationId} ${path} -> ${result.status}`);
          fail(op, 'integer-money', `accepted ${path} = 2.5 with ${result.status}. A bigint column rounds it to 3; see spec/ledger.md §2.2.`);
          continue;
        }

        // The documented refusal: 422 validation_failed with field code not_an_integer.
        const error = (result.json as { error?: { code?: string; details?: { fields?: Array<{ code?: string; path?: string }> } } })?.error;
        const fieldCodes = (error?.details?.fields ?? []).map((f) => f.code);
        const documented =
          result.status === 422 &&
          (error?.code === 'validation_failed' || error?.code === 'not_an_integer') &&
          (error?.code === 'not_an_integer' || fieldCodes.includes('not_an_integer'));

        if (!documented) {
          fail(
            op,
            'integer-money',
            `refused ${path} = 2.5 with ${result.status} "${error?.code}", but the contract ` +
              `documents 422 validation_failed with field code not_an_integer. It was ` +
              `refused, which is what matters most — but a client cannot tell why.`,
          );
        }
      }
    }

    if (probed.length === 0) {
      notePromise(
        MONEY_PROMISE,
        'out_of_scope',
        'no operation in this run takes a money field in its request body',
      );
    } else if (accepted.length > 0) {
      notePromise(MONEY_PROMISE, 'broken', `${accepted.length} of ${probed.length} money fields accepted 2.5: ${accepted.slice(0, 5).join('; ')}`);
    } else {
      notePromise(MONEY_PROMISE, 'kept', `${probed.length} money field(s) across the contract all refused 2.5`);
    }
  } else if (!all.some((op) => ['post', 'patch', 'put'].includes(op.method))) {
    notePromise(
      MONEY_PROMISE,
      'out_of_scope',
      'this run has no operation that takes a request body, so there is no edge to probe',
    );
  } else {
    notePromise(
      MONEY_PROMISE,
      'unchecked',
      'needs --mutations and a session token: probing it means sending request bodies',
    );
  }

  /**
   * "A machine that never answers is never charged."
   *
   * Needs a state the suite cannot create from outside, so the caller supplies the id.
   */
  const INSTANCE_PROMISE = 'A machine that never answered was charged nothing';
  const neverStarted = options.scenarios?.neverStartedInstanceId;
  const getInstance = all.find((o) => o.operationId === 'getInstance');
  if (getInstance === undefined) {
    // Not fixable by the caller: a slice without getInstance cannot check this. See the
    // `status` comment on ConformanceReport.
    notePromise(
      INSTANCE_PROMISE,
      'out_of_scope',
      'getInstance is not in this run, so nothing here could answer it',
    );
  } else if (neverStarted !== undefined && options.sessionToken !== undefined) {
    const result = await request(getInstance, { auth: 'session' });
    const instance = result.json as { answered_at?: unknown; charged_uc?: unknown; metered_seconds?: unknown } | null;
    if (result.status !== 200 || instance === null) {
      notePromise(INSTANCE_PROMISE, 'unchecked', `GET the instance returned ${result.status}`);
    } else if (instance.answered_at !== null) {
      notePromise(INSTANCE_PROMISE, 'unchecked', `${neverStarted} has answered_at set, so it is not the scenario`);
    } else if (instance.charged_uc !== 0 || instance.metered_seconds !== 0) {
      notePromise(INSTANCE_PROMISE, 'broken', `charged_uc=${String(instance.charged_uc)} metered_seconds=${String(instance.metered_seconds)} on an instance that never answered`);
    } else {
      notePromise(INSTANCE_PROMISE, 'kept', `${neverStarted}: answered_at null, charged_uc 0, metered_seconds 0`);
    }
  } else {
    notePromise(INSTANCE_PROMISE, 'unchecked', 'pass scenarios.neverStartedInstanceId to check it');
  }

  /**
   * "A failed output is free, enforced in the ledger and not in the UI."
   */
  const OUTPUT_PROMISE = 'A failed output left the user whole';
  const failedOutput = options.scenarios?.failedOutputId;
  const getOutput = all.find((o) => o.operationId === 'getOutput');
  if (getOutput === undefined) {
    notePromise(
      OUTPUT_PROMISE,
      'out_of_scope',
      'getOutput is not in this run, so nothing here could answer it',
    );
  } else if (failedOutput !== undefined && options.sessionToken !== undefined) {
    const result = await request(getOutput, { auth: 'session' });
    const output = result.json as { state?: unknown; charged_uc?: unknown; refunded_uc?: unknown } | null;
    if (result.status !== 200 || output === null) {
      notePromise(OUTPUT_PROMISE, 'unchecked', `GET the output returned ${result.status}`);
    } else if (output.state !== 'failed' && output.state !== 'blocked') {
      notePromise(OUTPUT_PROMISE, 'unchecked', `${failedOutput} is "${String(output.state)}", so it is not the scenario`);
    } else if (output.refunded_uc !== output.charged_uc) {
      notePromise(OUTPUT_PROMISE, 'broken', `charged_uc=${String(output.charged_uc)} but refunded_uc=${String(output.refunded_uc)} on a ${String(output.state)} output`);
    } else {
      notePromise(OUTPUT_PROMISE, 'kept', `${failedOutput}: ${String(output.state)}, refunded_uc equals charged_uc (${String(output.charged_uc)})`);
    }
  } else {
    notePromise(OUTPUT_PROMISE, 'unchecked', 'pass scenarios.failedOutputId to check it');
  }

  return { checked, passed, failures, skipped, promises };
}

/** A human-readable report, for a test failure message or a terminal. */
export function formatReport(report: ConformanceReport): string {
  const lines: string[] = [];
  lines.push(`conformance: ${report.passed}/${report.checked} operations pass`);
  if (report.skipped.length > 0) {
    lines.push(`conformance: ${report.skipped.length} skipped`);
  }
  if (report.promises.length > 0) {
    lines.push('');
    lines.push('product promises:');
    for (const p of report.promises) {
      const mark =
        p.status === 'kept'
          ? 'kept     '
          : p.status === 'broken'
            ? 'BROKEN   '
            : p.status === 'out_of_scope'
              ? 'n/a      '
              : 'unchecked';
      lines.push(`  ${mark} ${p.promise}`);
      lines.push(`            ${p.detail}`);
    }
  }
  for (const f of report.failures) {
    lines.push('');
    lines.push(`  ${f.method} ${f.path}  (${f.operationId})`);
    lines.push(`    [${f.check}] ${f.detail}`);
  }
  return lines.join('\n');
}
