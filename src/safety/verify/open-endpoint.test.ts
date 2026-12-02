/**
 * Tests for the open-endpoint verifier.
 *
 * Three jobs:
 *
 *   1. Against the harness mock, the probe reports no failures. It does not
 *      false-positive on a correct server, and the mock enforces the x402 reading.
 *   2. Against deliberately broken servers, it reports the specific failure. A
 *      verifier that passes against both a correct server and a broken one is
 *      worthless.
 *   3. The inventory check. Every operation in the contract declaring an empty
 *      security requirement must be classified by a human as either a genuinely
 *      public read or a paid endpoint that has to be challenge-gated. Adding `{}` to a
 *      new operation fails this until it is classified, which is what catches the next
 *      instance of the problem.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { runConformance } from '../../../test/harness/conformance.ts';
import { operations } from '../../../test/harness/contract.ts';
import { startMock } from '../../../test/harness/mock.ts';
import {
  CREATE_OUTPUT_PROBE,
  formatReport,
  verifyPaidEndpointsAreGated,
  type PaidProbe,
} from './open-endpoint.ts';

/**
 * Operations that are public because the landing page needs them, and that move no
 * money and reveal nobody's data.
 */
const DECLARED_OPEN_READS: readonly string[] = [
  'getHealth',
  // Prices and the catalog. The landing page reads these before anybody signs in.
  'listMachineClasses',
  'getMachineClass',
  'listModels',
  // The public books and the seals, which must be checkable without an account.
  'getPublicMeter',
  'listSeals',
  'getSeal',
  'getBooksSummary',
  'getBooksTimeseries',
  'getBooksProductLines',
  'listBuybacks',
  'getSupply',
  // Counts across the platform, for the live numbers page: no money, no wallet.
  'getNetworkStats',
  /* The two sign-in calls. They must be public, since a credential cannot be presented
   * before one exists, and both mutate. They are a brute-force surface rather than a
   * cost surface, which is why `ratelimit/limits.ts` gives the `auth` route class the
   * tightest IP limit in the table. */
  'createAuthNonce',
  'verifyAuthSignature',
];

/** Operations where the empty requirement means x402 and must be challenge-gated. */
const DECLARED_PAID: readonly string[] = ['createOutput'];

describe('the inventory of operations declaring an empty security requirement', () => {
  test('every one is classified as either a public read or a paid endpoint', () => {
    const declaredOpen = operations()
      .filter((op) => {
        const security = op.raw['security'] as Array<Record<string, unknown>> | undefined;
        if (security === undefined) return false;
        return security.length === 0 || security.some((entry) => Object.keys(entry).length === 0);
      })
      .map((op) => op.operationId)
      .sort();

    const classified = new Set([...DECLARED_OPEN_READS, ...DECLARED_PAID]);
    const unclassified = declaredOpen.filter((id) => !classified.has(id));

    assert.deepEqual(
      unclassified,
      [],
      'These operations declare an empty security requirement and nobody has said what ' +
        'that means for them. If it means "anonymous reads are fine", add them to ' +
        'DECLARED_OPEN_READS. If it means x402, add them to DECLARED_PAID and to the ' +
        'probe list, because they then need challenge-gating like createOutput. ' +
        'Leaving one unclassified is how the open endpoint arrives next time.',
    );
  });

  test('every paid operation declaring the empty requirement has a probe', () => {
    const probed = new Set([CREATE_OUTPUT_PROBE].map((p) => p.operationId));
    for (const id of DECLARED_PAID) {
      assert.ok(probed.has(id), `${id} is declared paid but has no probe in open-endpoint.ts`);
    }
  });

  test('no declared-open read is a mutating operation', () => {
    // A mutating operation that is anonymous is either x402 or a mistake. Either way
    // it does not belong in DECLARED_OPEN_READS without a stated reason.
    const byId = new Map(operations().map((op) => [op.operationId, op]));
    // The sign-in pair, which cannot require a credential. Nothing else qualifies.
    const allowedMutations = new Set(['createAuthNonce', 'verifyAuthSignature']);
    for (const id of DECLARED_OPEN_READS) {
      const op = byId.get(id);
      if (op === undefined) continue;
      if (allowedMutations.has(id)) continue;
      assert.equal(
        ['post', 'patch', 'put', 'delete'].includes(op.method),
        false,
        `${id} is a ${op.method.toUpperCase()} and is listed as a public read`,
      );
    }
  });

  test('createOutput still declares the empty security requirement', () => {
    // If the contract stops declaring {} on createOutput, the probe list and this
    // module's rationale need revisiting.
    const op = operations().find((o) => o.operationId === 'createOutput');
    assert.ok(op !== undefined);
    const security = op.raw['security'] as Array<Record<string, unknown>>;
    assert.ok(
      security.some((entry) => Object.keys(entry).length === 0),
      'createOutput no longer declares the empty requirement; re-read src/safety/verify/open-endpoint.ts',
    );
  });
});

describe('against a correct server', () => {
  test('the mock passes every check', async () => {
    const mock = await startMock();
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: mock.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.deepEqual(report.failures, [], formatReport(report));
      assert.ok(report.checked > 10, 'the probe should run more than a handful of checks');
    } finally {
      await mock.stop();
    }
  });

  test('the formatted report states that every check passed', async () => {
    const mock = await startMock();
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: mock.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.match(formatReport(report), /refuses an anonymous call/);
    } finally {
      await mock.stop();
    }
  });
});

/** A server that answers every request the same way. */
async function brokenServer(
  reply: (req: { headers: Record<string, string | string[] | undefined> }) => {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const answer = reply({ headers: req.headers });
      res.writeHead(answer.status, {
        'content-type': 'application/json',
        'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        ...answer.headers,
      });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    stop: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}

const READY_OUTPUT = {
  id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  state: 'ready',
  kind: 'image',
  quoted_uc: 3000,
  charged_uc: 3000,
  file_url: 'https://example.invalid/out.png',
};

/** A complete `Output` body, so that a conformance run finds nothing else to report. */
const FULL_READY_OUTPUT = {
  id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  wallet_id: 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  model: 'picture-wide',
  kind: 'image',
  unit_count: 1,
  state: 'ready',
  quoted_uc: 3000,
  charged_uc: 3000,
  refunded_uc: 0,
  file_url: 'https://example.invalid/out.png',
  created_at: '2026-11-27T14:02:20.118Z',
  expires_at: '2026-11-28T14:02:20.118Z',
};

describe('against deliberately broken servers', () => {
  test('a server that serves anonymous calls is caught', async () => {
    // `runConformance` reports this failure as success, because it classifies
    // createOutput as public and never asks. The result is an open image, video and
    // voice generation endpoint reachable with no account.
    const srv = await brokenServer(() => ({ status: 201, body: READY_OUTPUT }));
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(
        report.failures.some((f) => f.check === 'anonymous_served'),
        formatReport(report),
      );
    } finally {
      await srv.stop();
    }
  });

  test('a 401 instead of a challenge is caught', async () => {
    // Not an open endpoint, but a broken one: an agent that is never told the price
    // cannot pay, so the x402 path does not work.
    const srv = await brokenServer(() => ({
      status: 401,
      body: { error: { code: 'unauthenticated', message: 'no', request_id: 'req_x' } },
    }));
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(report.failures.some((f) => f.check === 'no_challenge'), formatReport(report));
      assert.ok(
        !report.failures.some((f) => f.check === 'anonymous_served'),
        'a 401 is not an open endpoint',
      );
    } finally {
      await srv.stop();
    }
  });

  test('a challenge with nothing to pay against is caught', async () => {
    const srv = await brokenServer(() => ({
      status: 402,
      body: { error: { code: 'payment_required', message: 'pay', request_id: 'req_x' } },
      headers: { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
    }));
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(report.failures.some((f) => f.check === 'no_accepts'), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a refusal that includes the artefact is caught', async () => {
    const srv = await brokenServer(() => ({
      status: 402,
      body: {
        error: {
          code: 'payment_required',
          message: 'pay',
          request_id: 'req_x',
          details: { accepts: [{ scheme: 'exact' }], file_url: 'https://example.invalid/out.png' },
        },
      },
      headers: { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
    }));
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(
        report.failures.some((f) => f.check === 'delivery_in_refusal'),
        formatReport(report),
      );
    } finally {
      await srv.stop();
    }
  });

  test('a server where any Authorization header is a credential is caught', async () => {
    // The bug: if (req.headers.authorization) { /* authenticated */ }
    const srv = await brokenServer(({ headers }) =>
      headers['authorization'] !== undefined
        ? { status: 201, body: READY_OUTPUT }
        : {
            status: 402,
            body: {
              error: {
                code: 'payment_required',
                message: 'pay',
                request_id: 'req_x',
                details: { accepts: [{ scheme: 'exact' }] },
              },
            },
            headers: { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
          },
    );
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      const bypasses = report.failures.filter((f) => f.check.startsWith('credential_bypass:'));
      assert.ok(bypasses.length >= 4, formatReport(report));
      assert.ok(bypasses.some((f) => f.check.endsWith('empty_bearer')), formatReport(report));
      assert.ok(bypasses.some((f) => f.check.endsWith('bearer_null')), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a server where the presence of X-Payment is the gate is caught', async () => {
    const srv = await brokenServer(({ headers }) =>
      headers['x-payment'] !== undefined
        ? { status: 201, body: READY_OUTPUT }
        : {
            status: 402,
            body: {
              error: {
                code: 'payment_required',
                message: 'pay',
                request_id: 'req_x',
                details: { accepts: [{ scheme: 'exact' }] },
              },
            },
            headers: { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
          },
    );
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      const bypasses = report.failures.filter((f) =>
        f.check.startsWith('payment_presence_bypass:'),
      );
      assert.ok(bypasses.length >= 2, formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a server that treats an Idempotency-Key as a credential is caught', async () => {
    const srv = await brokenServer(({ headers }) =>
      headers['idempotency-key'] !== undefined
        ? { status: 201, body: READY_OUTPUT }
        : {
            status: 402,
            body: {
              error: {
                code: 'payment_required',
                message: 'pay',
                request_id: 'req_x',
                details: { accepts: [{ scheme: 'exact' }] },
              },
            },
            headers: { 'www-authenticate': 'X-Payment realm="watt", scheme="exact"' },
          },
    );
    try {
      const report = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(
        report.failures.some((f) => f.check === 'idempotency_key_bypass'),
        formatReport(report),
      );
    } finally {
      await srv.stop();
    }
  });
});

describe('the conformance suite does not cover the paid case', () => {
  /**
   * `open-endpoint.ts` states that `runConformance` reports success against a server
   * that serves `createOutput` anonymously. This test demonstrates it.
   *
   * If this test fails, `GATES.md` G-20 has been implemented and the conformance suite
   * covers the paid case itself. Delete this test and simplify the rationale at the
   * top of `open-endpoint.ts`. The probe stays either way, because it also covers
   * credential- and payment-presence bypasses that a security-classification check
   * would not.
   */
  test('runConformance passes a server that generates images for anyone', async () => {
    const replays = new Set<string>();
    const srv = await brokenServer(({ headers }) => {
      // Honours the idempotency contract correctly, so the only defect is that the
      // endpoint is open.
      const key = headers['idempotency-key'];
      const seen = typeof key === 'string' && replays.has(key);
      if (typeof key === 'string') replays.add(key);
      return {
        status: 201,
        body: FULL_READY_OUTPUT,
        headers: seen ? { 'idempotent-replay': 'true' } : {},
      };
    });
    try {
      const conformance = await runConformance({
        baseUrl: srv.url,
        only: ['createOutput'],
        allowMutations: true,
      });
      assert.deepEqual(
        conformance.failures,
        [],
        'runConformance now catches an anonymously-served createOutput. If so, G-20 is ' +
          'done — delete this test and simplify open-endpoint.ts.',
      );

      // The probe catches it on the same server, in the same process.
      const probe = await verifyPaidEndpointsAreGated({
        baseUrl: srv.url,
        probes: [CREATE_OUTPUT_PROBE],
      });
      assert.ok(
        probe.failures.some((f) => f.check === 'anonymous_served'),
        formatReport(probe),
      );
    } finally {
      await srv.stop();
    }
  });
});

describe('the probe is usable against any server', () => {
  test('it needs only a base URL and no credentials', async () => {
    // GATES.md G-19 requires this to run in CI against the output server and the agent
    // layer, so it must not need a vendor key, a database or a funded wallet.
    const probe: PaidProbe = { ...CREATE_OUTPUT_PROBE };
    const mock = await startMock();
    try {
      const report = await verifyPaidEndpointsAreGated({ baseUrl: mock.url, probes: [probe] });
      assert.equal(report.probes, 1);
      assert.deepEqual(report.failures, []);
    } finally {
      await mock.stop();
    }
  });
});
