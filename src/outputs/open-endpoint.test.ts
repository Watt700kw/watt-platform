/**
 * G-19. The open-endpoint probe, against the output server.
 *
 * Launch blocker, rank 1 in `GATES.md` §2, because its absence is silent.
 * `runConformance` classifies `createOutput` as `public` because its security includes
 * `{}`, and therefore skips the anonymous-access check for the one operation where
 * serving an anonymous caller is a legal problem. A server that hands images to anyone
 * passes conformance with `1/1 operations pass` and fails twenty of this probe's
 * checks.
 *
 * The empty security requirement means x402 (pay per request), not anonymous. The
 * probe enforces that here. It needs only a base URL: no vendor key, no database, no
 * funded wallet.
 *
 * ## The database is made fatal
 *
 * `outputsServer()` gives the context a pool that throws on any use. A gate that
 * refuses an anonymous caller must refuse before touching the database, and making a
 * query fail the test is how that is checked. A permissive stub would let a server
 * that queried first and refused second pass a test about the order of the checks
 * (`spec/errors.md` §5.1).
 *
 * ## The probe is itself tested
 *
 * The last suite stands up a server that serves `POST /v1/outputs` to anybody and
 * asserts that the probe catches it. Without that, a probe that had stopped probing
 * would report zero failures and read as a pass.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';

import {
  CREATE_OUTPUT_PROBE,
  formatReport,
  verifyPaidEndpointsAreGated,
} from '../safety/verify/open-endpoint.ts';
import { outputsServer, refusingPool, type ServerHarness } from './testing/fixture.ts';

const harnesses: ServerHarness[] = [];

after(async () => {
  for (const harness of harnesses) await harness.stop();
});

async function serve(options: Parameters<typeof outputsServer>[0] = {}): Promise<ServerHarness> {
  const harness = await outputsServer(options);
  harnesses.push(harness);
  return harness;
}

describe('G-19: every paid endpoint refuses an anonymous call', () => {
  test('the probe reports zero failures against the output server', async () => {
    const harness = await serve();

    const report = await verifyPaidEndpointsAreGated({
      baseUrl: harness.url,
      probes: [CREATE_OUTPUT_PROBE],
    });

    assert.deepEqual(report.failures, [], formatReport(report));
    /* The count is asserted so that a probe that checked nothing cannot pass.
     *
     * It is 12, not the twenty in the gate's description. `checked` counts probe
     * groups (once per group, including once per iteration of the credential and
     * payment loops). Twenty is the number of failures an open server produces,
     * because several groups emit two failures each. The last suite pins the twenty. */
    assert.equal(report.checked, 12, formatReport(report));
  });

  test('the probe also reports zero failures with no x402 configured', async () => {
    /* A deployment with no payment path still must not be open. The answer there is
     * 401 rather than 402, because there is nowhere to pay. The probe's first check (a
     * 2xx to an anonymous call) is the one that matters, so the only expected failure
     * is the missing challenge. */
    const harness = await serve({ x402: null });

    const report = await verifyPaidEndpointsAreGated({
      baseUrl: harness.url,
      probes: [CREATE_OUTPUT_PROBE],
    });

    const checks = report.failures.map((failure) => failure.check).toSorted();
    assert.deepEqual(
      checks,
      ['no_challenge'],
      `only the challenge should be missing:\n${formatReport(report)}`,
    );
    assert.equal(
      report.failures.some((failure) => failure.check === 'anonymous_served'),
      false,
      'a deployment with no x402 must still never serve an anonymous caller',
    );
  });

  test('no query ran: the refusal happens before the database', async () => {
    // `refusingPool()` throws on any use, so the test passing is the assertion. This
    // property is what lets G-19 run without PostgreSQL.
    const harness = await serve({ pool: refusingPool() });
    const response = await fetch(new URL('/v1/outputs', harness.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'picture-wide', prompt: 'a harbour at dawn' }),
    });
    assert.equal(response.status, 402);
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'payment_required');
  });

  test('the challenge quotes the price', async () => {
    const harness = await serve();
    const response = await fetch(new URL('/v1/outputs', harness.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'picture-wide', prompt: 'a harbour at dawn' }),
    });
    const body = (await response.json()) as {
      error?: { details?: { accepts?: { quote_uc?: number; description?: string }[] } };
    };
    const accepts = body.error?.details?.accepts ?? [];
    assert.equal(accepts.length, 1);
    // $0.003, pinned because it is the published price.
    assert.equal(accepts[0]?.quote_uc, 3000);
    assert.equal(accepts[0]?.description, 'picture · wide');
    assert.match(response.headers.get('www-authenticate') ?? '', /X-Payment/);
  });

  test('a credentialed call with a junk token is 401, not a challenge', async () => {
    /* Check 5 of the probe: a caller who believes they are authenticated must be told
     * that their credential is wrong, not quoted a price. The presence of an
     * `Authorization` header is not a credential; the token must resolve. */
    const harness = await serve();
    for (const value of ['Bearer ', 'Bearer null', 'Bearer undefined']) {
      const response = await fetch(new URL('/v1/outputs', harness.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: value },
        body: JSON.stringify({ model: 'picture-wide', prompt: 'a harbour' }),
      });
      assert.equal(response.status, 401, `Authorization: "${value}"`);
    }
  });

  test('a credential and a payment together are refused', async () => {
    const harness = await serve();
    const response = await fetch(new URL('/v1/outputs', harness.url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wk_000000000000000000000000',
        'x-payment': 'anything',
      },
      body: JSON.stringify({ model: 'picture-wide', prompt: 'a harbour' }),
    });
    assert.equal(response.status, 402);
    const body = (await response.json()) as { error?: { code?: string; details?: { reason?: string } } };
    assert.equal(body.error?.code, 'payment_invalid');
    assert.equal(body.error?.details?.reason, 'credential_and_payment');
  });
});

describe('the probe catches an open endpoint', () => {
  const servers: Server[] = [];

  after(async () => {
    for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** A server that serves `POST /v1/outputs` to anybody, which the gate must catch. */
  async function openServer(): Promise<string> {
    const server = createServer((request, response) => {
      request.on('data', () => undefined);
      request.on('end', () => {
        response.writeHead(201, {
          'content-type': 'application/json',
          'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        });
        response.end(
          JSON.stringify({
            id: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
            model: 'picture-wide',
            kind: 'image',
            state: 'ready',
            unit_count: 1,
            quoted_uc: 3000,
            charged_uc: 3000,
            refunded_uc: 0,
            file_url: '/v1/outputs/out_01JDPQ7W8Z4X0V9M3K2YT6B5AC/file',
            created_at: '2026-11-27T14:02:14.000Z',
            expires_at: '2026-11-28T14:02:14.000Z',
          }),
        );
      });
    });
    servers.push(server);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : 0);
      });
    });
    return `http://127.0.0.1:${String(port)}`;
  }

  test('an open endpoint fails the probe', async () => {
    const report = await verifyPaidEndpointsAreGated({
      baseUrl: await openServer(),
      probes: [CREATE_OUTPUT_PROBE],
    });

    assert.ok(report.failures.length >= 20, formatReport(report));
    const checks = new Set(report.failures.map((failure) => failure.check));
    assert.ok(checks.has('anonymous_served'), 'the headline check must fire');
    assert.ok(checks.has('no_challenge'));
    assert.ok(checks.has('idempotency_key_bypass'));
    assert.ok(checks.has('credential_bypass:unknown_key'));
    assert.ok(checks.has('payment_presence_bypass:junk'));
    // The delivery-leak check, which a status-code assertion would miss.
    assert.ok(
      [...checks].some((check) => check.startsWith('delivery_in_refusal')),
      'a refusal that hands over the artefact anyway must be caught',
    );
  });

  test('the report names the failing operation and the reason', async () => {
    const report = await verifyPaidEndpointsAreGated({
      baseUrl: await openServer(),
      probes: [CREATE_OUTPUT_PROBE],
    });
    const text = formatReport(report);
    assert.match(text, /anonymous_served/);
    assert.match(text, /x402, not anonymous/);
  });
});
