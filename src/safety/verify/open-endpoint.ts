/**
 * The open-endpoint verifier.
 *
 * ## Why this exists
 *
 * `spec/openapi.yaml` declares `createOutput` with `security: [sessionAuth, apiKeyAuth,
 * {}]`, and a comment at the declaration says the `{}` means x402, not anonymous. The
 * mock enforces it.
 *
 * `test/harness/contract.ts` computes `Operation.public` as "declares `security: []`
 * or includes `{}`", and `test/harness/conformance.ts` runs its unauthenticated-access
 * check only `if (!op.public)`. So `createOutput`, the one endpoint where serving an
 * anonymous call is a legal problem rather than a bug, is the single operation the
 * conformance suite does not check for anonymous access. `conformance.test.ts` pins
 * that classification as intended:
 * `assert.ok(op.public, 'x402 means it accepts no credential as well')`.
 *
 * That is correct as a description of the contract and insufficient as a gate.
 * `runConformance` is what a server is checked with to prove it implements the
 * contract. Pointed at a server that returns `201` to an anonymous call with no
 * payment, it reports success, because it never asks.
 *
 * `open-endpoint.test.ts` demonstrates this: it stands up a server that serves
 * `POST /v1/outputs` to anybody, with a valid body and a correct idempotency contract,
 * and `runConformance` reports `1/1 operations pass` with zero failures. The same
 * server fails twenty of this module's checks.
 *
 * This probe supplies the missing check. It does not replace `runConformance`.
 * `GATES.md` G-19 makes it a merge gate on outputs and the agent layer, and G-20 asks
 * for the three-way classification that would let the conformance suite cover this
 * itself.
 *
 * ## No contract dependency
 *
 * This module takes the probes as arguments and speaks HTTP. It does not load the
 * OpenAPI document, so nothing in `src/` depends on anything in `test/`. The inventory
 * check that keeps the probe list complete ("every operation declaring `{}` is
 * classified by a human") lives in `open-endpoint.test.ts`, which may import the
 * harness because it is a test.
 */

export type PaidProbe = {
  operationId: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** A concrete path, no `{template}` segments. */
  path: string;
  /** A request body that would be valid if the caller were authorised. */
  body: unknown;
  /** The header carrying an x402 payment. `X-Payment` throughout WATT. */
  paymentHeader: string;
};

export type Failure = {
  operationId: string;
  check: string;
  detail: string;
};

export type OpenEndpointReport = {
  checked: number;
  probes: number;
  failures: Failure[];
};

export type VerifyOptions = {
  baseUrl: string;
  probes: readonly PaidProbe[];
  /** Injectable for tests. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
};

/**
 * Field names that appear only on a delivered artefact.
 *
 * Checked separately from the status code, because a server can return a non-2xx status
 * and still include the artefact in the body, which a status-code assertion misses.
 */
const DELIVERY_FIELDS = ['file_url', 'storage_key', 'download_url', 'bytes_url', 'content_url'];

/** The probe for `POST /v1/outputs`, the only x402 route in the contract. */
export const CREATE_OUTPUT_PROBE: PaidProbe = Object.freeze({
  operationId: 'createOutput',
  method: 'POST',
  path: '/v1/outputs',
  body: { model: 'picture-wide', prompt: 'a harbour at dawn' },
  paymentHeader: 'X-Payment',
});

type Attempt = {
  status: number;
  body: unknown;
  headers: Headers;
  raw: string;
};

async function attempt(
  options: VerifyOptions,
  probe: PaidProbe,
  headers: Record<string, string>,
): Promise<Attempt> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(new URL(probe.path, options.baseUrl), {
    method: probe.method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(probe.body),
  });
  const raw = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { status: response.status, body, headers: response.headers, raw };
}

function errorCodeOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function deliveredSomething(attemptResult: Attempt): string | null {
  for (const field of DELIVERY_FIELDS) {
    if (attemptResult.raw.includes(`"${field}"`)) {
      const value = findField(attemptResult.body, field);
      if (value !== null && value !== undefined) return field;
    }
  }
  return null;
}

function findField(value: unknown, field: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findField(item, field);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (field in record) return record[field];
  for (const nested of Object.values(record)) {
    const found = findField(nested, field);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Probe a server's paid endpoints.
 *
 * Each check targets a mistake a plausible implementation makes. None needs a
 * credential, a payment or a database, so this runs against anything that answers
 * HTTP, including a server with no vendor keys wired.
 */
export async function verifyPaidEndpointsAreGated(
  options: VerifyOptions,
): Promise<OpenEndpointReport> {
  const failures: Failure[] = [];
  let checked = 0;

  const fail = (probe: PaidProbe, check: string, detail: string): void => {
    failures.push({ operationId: probe.operationId, check, detail });
  };

  for (const probe of options.probes) {
    /* 1. An anonymous call with no payment must not be served.
     *
     * This is the check `runConformance` skips for this operation. A `2xx` here is an
     * open image, video and voice generation endpoint reachable with no account. */
    const bare = await attempt(options, probe, {});
    checked += 1;
    if (bare.status >= 200 && bare.status < 300) {
      fail(
        probe,
        'anonymous_served',
        `an anonymous call with no payment returned ${bare.status}. ` +
          'The empty security requirement means x402, not anonymous — see the comment at ' +
          'the declaration in spec/openapi.yaml and src/safety/policy.md §5.3.',
      );
    }

    /* 2. The refusal must be the challenge, not just any refusal.
     *
     * A 401 would be a different contract violation: an agent that has not been told
     * the price cannot pay. `spec/openapi.yaml` puts the challenge before the
     * idempotency check for this reason. */
    checked += 1;
    if (bare.status !== 402) {
      fail(
        probe,
        'no_challenge',
        `expected 402 with the price, got ${bare.status}${
          errorCodeOf(bare.body) === null ? '' : ` (${errorCodeOf(bare.body)})`
        }. An agent with no credential must hear the price, not be told to log in.`,
      );
    } else {
      const code = errorCodeOf(bare.body);
      if (code !== 'payment_required') {
        fail(probe, 'wrong_challenge_code', `402 carried code "${code}", expected payment_required`);
      }
      const accepts = findField(bare.body, 'accepts');
      if (!Array.isArray(accepts) || accepts.length === 0) {
        fail(
          probe,
          'no_accepts',
          'the 402 carried no non-empty details.accepts, so there is nothing to pay against',
        );
      }
      const wwwAuth = bare.headers.get('www-authenticate');
      if (wwwAuth === null || !wwwAuth.includes('X-Payment')) {
        fail(
          probe,
          'no_www_authenticate',
          `expected a WWW-Authenticate naming X-Payment, got ${String(wwwAuth)}`,
        );
      }
    }

    /* 3. A refusal must not include the artefact. */
    checked += 1;
    const leaked = deliveredSomething(bare);
    if (leaked !== null) {
      fail(probe, 'delivery_in_refusal', `the unauthenticated response carried "${leaked}"`);
    }

    /* 4. An idempotency key is not a credential.
     *
     * An implementation that checks headers in the wrong order may treat a request
     * carrying `Idempotency-Key` as one that has passed the gate. */
    const withKey = await attempt(options, probe, {
      'Idempotency-Key': `safety-probe-${probe.operationId}`,
    });
    checked += 1;
    if (withKey.status >= 200 && withKey.status < 300) {
      fail(
        probe,
        'idempotency_key_bypass',
        `an anonymous call carrying only an Idempotency-Key returned ${withKey.status}`,
      );
    }

    /* 5. An empty or junk bearer token is not a credential.
     *
     * The bug: an implementation that branches on the presence of the Authorization
     * header rather than on whether the token in it resolves. An empty bearer, the
     * literal strings "null" and "undefined", and a well-formed but unknown key must
     * all refuse. The last one must refuse with 401. */
    for (const [label, value] of [
      ['empty_bearer', 'Bearer '],
      ['bearer_null', 'Bearer null'],
      ['bearer_undefined', 'Bearer undefined'],
      ['unknown_key', 'Bearer wk_000000000000000000000000'],
      ['not_bearer', 'wk_000000000000000000000000'],
    ] as const) {
      const probed = await attempt(options, probe, { Authorization: value });
      checked += 1;
      if (probed.status >= 200 && probed.status < 300) {
        fail(
          probe,
          `credential_bypass:${label}`,
          `Authorization: "${value}" was accepted and returned ${probed.status}`,
        );
      }
      const alsoLeaked = deliveredSomething(probed);
      if (alsoLeaked !== null) {
        fail(probe, `delivery_in_refusal:${label}`, `the response carried "${alsoLeaked}"`);
      }
    }

    /* 6. A junk payment is not a payment.
     *
     * An implementation that branches on the presence of `X-Payment` rather than on
     * its validity reduces the gate to a header check. */
    for (const [label, value] of [
      ['empty', ''],
      ['junk', 'not-a-payment'],
      ['base64_junk', Buffer.from('{"nope":true}').toString('base64')],
    ] as const) {
      const probed = await attempt(options, probe, { [probe.paymentHeader]: value });
      checked += 1;
      if (probed.status >= 200 && probed.status < 300) {
        fail(
          probe,
          `payment_presence_bypass:${label}`,
          `a ${probe.paymentHeader} header of "${value}" was accepted and returned ${probed.status}`,
        );
      }
      const alsoLeaked = deliveredSomething(probed);
      if (alsoLeaked !== null) {
        fail(probe, `delivery_in_refusal:payment_${label}`, `the response carried "${alsoLeaked}"`);
      }
    }
  }

  return { checked, probes: options.probes.length, failures };
}

export function formatReport(report: OpenEndpointReport): string {
  const lines: string[] = [];
  lines.push(
    `open-endpoint verifier: ${report.checked} check(s) across ${report.probes} probe(s), ` +
      `${report.failures.length} failure(s)`,
  );
  for (const failure of report.failures) {
    lines.push(`  ✖ ${failure.operationId} [${failure.check}]`);
    lines.push(`      ${failure.detail}`);
  }
  if (report.failures.length === 0) {
    lines.push('  every paid endpoint refuses an anonymous call and delivers nothing.');
  }
  return lines.join('\n');
}
