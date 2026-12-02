/**
 * The tool set, checked against the contract.
 *
 * The structural tests enforce that an API key can never manage keys and can never move
 * money off the platform. The forbidden operations are derived from `spec/openapi.yaml`
 * (every mutating operation tagged `keys`, and every operation tagged `payouts`), and no
 * tool may map to one. A new tool that broke the rule fails here.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { contract, operations } from '../../test/harness/contract.ts';
import { startMock, type MockServer } from '../../test/harness/mock.ts';

import { WattClient } from './client.ts';
import { textOf } from './protocol.ts';
import { resetModelCache, toolHost, TOOLS, type ToolContext } from './tools.ts';
import { staticSigner } from './x402.ts';
import { startCapLedger } from './testing/cap-ledger.ts';

/* --------------------------------------------------------- structure, from the contract */

describe('every tool is an operation in the contract', () => {
  const byId = new Map(operations().map((op) => [op.operationId, op]));

  it('maps onto exactly one declared operation', () => {
    for (const tool of TOOLS) {
      assert.ok(byId.has(tool.operationId), `${tool.name} claims operation ${tool.operationId}, which the contract does not declare`);
    }
  });

  it('has a unique name per tool', () => {
    const names = TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });

  it('declares a closed object input schema, so a typo is refused and not ignored', () => {
    for (const tool of TOOLS) {
      assert.equal(tool.inputSchema['type'], 'object', tool.name);
      assert.equal(tool.inputSchema['additionalProperties'], false, tool.name);
    }
  });

  it('has a description for every tool', () => {
    for (const tool of TOOLS) {
      assert.ok(tool.description.length > 40, tool.name);
      assert.ok(tool.title.length > 0, tool.name);
    }
  });
});

describe('an API key can never manage keys and never move money off the platform', () => {
  it('has no keys:write and no payouts:write to grant, per the contract', () => {
    const scopes = (contract().components['schemas']?.['ApiKeyScope'] as { enum: string[] }).enum;
    assert.ok(!scopes.includes('keys:write'), 'the contract grew a keys:write scope');
    assert.ok(!scopes.includes('payouts:write'), 'the contract grew a payouts:write scope');
  });

  it('asks only for scopes the contract can grant a key', () => {
    const scopes = new Set(
      (contract().components['schemas']?.['ApiKeyScope'] as { enum: string[] }).enum,
    );
    for (const tool of TOOLS) {
      for (const scope of tool.scopes) {
        assert.ok(scopes.has(scope), `${tool.name} wants "${scope}", which is not an ApiKeyScope`);
      }
    }
  });

  it('exposes no tool for any session-only operation', () => {
    // Derived from the contract: every mutating operation tagged `keys`, and everything
    // tagged `payouts`. A leaked key must not be able to widen its own access, and a
    // compromised agent must not be able to silence the switch that stops it.
    const sessionOnly = operations()
      .filter((op) => {
        const tag = op.tags[0] ?? '';
        const mutating = ['post', 'patch', 'put', 'delete'].includes(op.method);
        return (tag === 'keys' && mutating) || tag === 'payouts';
      })
      .map((op) => op.operationId);

    assert.ok(sessionOnly.length > 0, 'the contract has no session-only operations to protect');
    const exposed = TOOLS.map((t) => t.operationId).filter((id) => sessionOnly.includes(id));
    assert.deepEqual(exposed, [], `these tools reach a session-only operation: ${exposed.join(', ')}`);
  });

  it('matches the contract, which declares those operations session-only', () => {
    // The tests above show this layer does not reach key management or a payout. This
    // one shows the contract would refuse a key that tried. If `apiKeyAuth` appeared on
    // one of these operations, a leaked key could manage keys or request a payout.
    for (const operationId of [
      'createApiKey',
      'updateApiKey',
      'deleteApiKey',
      'disableApiKey',
      'enableApiKey',
      'createPayout',
    ]) {
      const op = operations().find((o) => o.operationId === operationId);
      assert.ok(op !== undefined, `the contract no longer declares ${operationId}`);
      const security = (op.raw['security'] ?? []) as Array<Record<string, unknown>>;
      assert.deepEqual(
        security.flatMap((entry) => Object.keys(entry)),
        ['sessionAuth'],
        `${operationId} must take a session and nothing else`,
      );
    }
  });

  it('reaches no operation outside the agent layer’s remit', () => {
    // Auth, top-ups and deposits belong to the API and payments surfaces; an agent uses
    // a key it was given. `getMe` is the read-only exception: it is the only way a key
    // can learn its own id and cap.
    const forbiddenTags = new Set(['auth', 'topups', 'payouts']);
    const byId = new Map(operations().map((op) => [op.operationId, op]));
    for (const tool of TOOLS) {
      const op = byId.get(tool.operationId)!;
      if (tool.operationId === 'getMe') continue;
      assert.ok(
        !forbiddenTags.has(op.tags[0] ?? ''),
        `${tool.name} reaches ${op.operationId}, tagged ${op.tags[0]}`,
      );
    }
  });
});

describe('the tool set covers what an agent needs', () => {
  it('has a tool for every required operation', () => {
    // Balance, models, make output, read output, list outputs, list machines, rent,
    // list instances, read instance, end instance, SSH key management, receipts.
    const required = [
      'getBalance',
      'listModels',
      'createOutput',
      'getOutput',
      'listOutputs',
      'listMachineClasses',
      'createInstance',
      'listInstances',
      'getInstance',
      'stopInstance',
      'createSshKey',
      'deleteSshKey',
      'listSshKeys',
      'listReceipts',
    ];
    const have = new Set(TOOLS.map((t) => t.operationId));
    for (const id of required) assert.ok(have.has(id), `no tool for ${id}`);
  });

  it('marks the one tool that ends something as destructive', () => {
    const end = TOOLS.find((t) => t.name === 'watt_end_instance')!;
    assert.equal(end.annotations?.destructiveHint, true);
    const make = TOOLS.find((t) => t.name === 'watt_make_output')!;
    assert.equal(make.annotations?.readOnlyHint, false);
  });

  it('marks every read-only tool as read-only, so an agent can tell what spends', () => {
    const spending = new Set(['watt_make_output', 'watt_rent_machine', 'watt_end_instance', 'watt_add_ssh_key', 'watt_remove_ssh_key']);
    for (const tool of TOOLS) {
      if (spending.has(tool.name)) continue;
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    }
  });
});

/* ------------------------------------------------------------- behaviour, against the mock */

describe('the tools against the contract mock', () => {
  let mock: MockServer;
  let ctx: ToolContext;
  let host: ReturnType<typeof toolHost>;

  before(async () => {
    mock = await startMock();
  });

  after(async () => {
    await mock.stop();
  });

  beforeEach(() => {
    resetModelCache();
    mock.requests.length = 0;
    ctx = {
      client: new WattClient({ baseUrl: mock.url, apiKey: mock.apiKey }),
      // `preflight` is `'off'` because the mock has no ledger. The budget it reports on
      // `/v1/me` is generated from the contract's schema: `credential.type: "session"`
      // together with `remaining_today_uc: 1`, a state the product cannot be in. The
      // pre-flight check is exercised against a real cap in `cap.test.ts`. These tests
      // check that the tools map onto the contract correctly.
      preflight: 'off',
      signer: null,
      x402MaxPriceUc: null,
      now: () => new Date('2026-11-27T14:02:20.118Z'),
    };
    host = toolHost(ctx);
  });

  it('lists every tool with a schema', () => {
    const listed = host.list();
    assert.equal(listed.length, TOOLS.length);
    assert.equal(listed.length, 18);
    for (const tool of listed) assert.ok(tool.inputSchema !== undefined, tool.name);
  });

  it('reads the balance the contract publishes', async () => {
    const result = await host.call('watt_balance', {});
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.['balance_uc'], 4_199_475);
    assert.match(textOf(result), /\$4\.1994/);
  });

  it('lists the models with their published prices', async () => {
    const result = await host.call('watt_list_models', {});
    assert.match(textOf(result), /picture-wide {2}\$0\.0030 per image/);
  });

  it('makes an output and reports the price it quoted', async () => {
    const result = await host.call('watt_make_output', {
      model: 'picture-wide',
      prompt: 'a lighthouse in fog',
      max_price_uc: 3_000,
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(result.structuredContent?.['quote_uc'], 3_000);
    assert.equal(result.structuredContent?.['paid_with'], 'account');
    assert.match(textOf(result), /picture · wide: \$0\.0030/);
  });

  it('derives the idempotency key from the work, so a retry is not a second charge', async () => {
    const args = { model: 'picture-wide', prompt: 'a lighthouse in fog' };
    const first = await host.call('watt_make_output', args);
    const second = await host.call('watt_make_output', args);
    assert.equal(first.structuredContent?.['idempotency_key'], second.structuredContent?.['idempotency_key']);
    assert.equal(second.structuredContent?.['idempotent_replay'], true);
    assert.match(textOf(second), /replay of an earlier identical call/);
  });

  it('lets an agent ask for a second output from the same prompt with its own key', async () => {
    const args = { model: 'picture-wide', prompt: 'a lighthouse in fog' };
    const first = await host.call('watt_make_output', args);
    const second = await host.call('watt_make_output', { ...args, idempotency_key: 'sample-number-two' });
    assert.notEqual(
      first.structuredContent?.['idempotency_key'],
      second.structuredContent?.['idempotency_key'],
    );
    assert.notEqual(second.structuredContent?.['idempotent_replay'], true);
  });

  it('refuses a price above the ceiling without sending anything', async () => {
    const result = await host.call('watt_make_output', {
      model: 'picture-wide',
      prompt: 'x',
      max_price_uc: 10,
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.['http_status'], 422);
    assert.equal(result.structuredContent?.['charged_uc'], 0);
    assert.equal(
      mock.requests.filter((r) => r.method === 'POST' && r.path === '/v1/outputs').length,
      0,
      'nothing should have been sent',
    );
  });

  it('refuses an unknown model locally, with the code the contract names', async () => {
    const result = await host.call('watt_make_output', { model: 'picture-widee', prompt: 'x' });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'model_unknown');
    assert.equal(result.structuredContent?.['http_status'], 404);
  });

  it('never pre-flights a stop, because refusing one would leave the meter running', async () => {
    const capped = toolHost({ ...ctx, preflight: 'cap' });
    const result = await capped.call('watt_end_instance', {
      instance_id: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(
      mock.requests.filter((r) => r.path === '/v1/me').length,
      0,
      'a stop must not consult the budget first',
    );
  });

  it('derives the stop key from the instance, so a doubled stop is one stop', async () => {
    const first = await host.call('watt_end_instance', { instance_id: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC' });
    const second = await host.call('watt_end_instance', { instance_id: 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC' });
    assert.equal(first.structuredContent?.['idempotency_key'], second.structuredContent?.['idempotency_key']);
    assert.equal(second.structuredContent?.['idempotent_replay'], true);
  });

  it('refuses to rent with no SSH key, because a machine you cannot reach still bills', async () => {
    const result = await host.call('watt_rent_machine', { machine_class: 'rtx4090-24', ssh_key_ids: [] });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'ssh_key_required');
    assert.equal(mock.requests.filter((r) => r.path === '/v1/instances').length, 0);
  });

  it('refuses both a class and auto, which would be two different requests', async () => {
    const result = await host.call('watt_rent_machine', {
      machine_class: 'rtx4090-24',
      auto: true,
      min_memory_gb: 24,
      ssh_key_ids: ['ssh_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
    });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'validation_failed');
  });

  it('rents a machine and says the meter has not started', async () => {
    const result = await host.call('watt_rent_machine', {
      machine_class: 'rtx4090-24',
      ssh_key_ids: ['ssh_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), /metered from the moment it answers/);
  });

  it('refuses to forward a private key to a server', async () => {
    const result = await host.call('watt_add_ssh_key', {
      label: 'oops',
      public_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'ssh_key_invalid');
    assert.equal(
      mock.requests.filter((r) => r.method === 'POST' && r.path === '/v1/ssh-keys').length,
      0,
      'a private key must never leave this process',
    );
  });

  it('reports an unknown tool as a thrown error, not as a tool failure', async () => {
    await assert.rejects(host.call('watt_pay_me', {}), /no tool called/);
  });

  it('gives an agent the spending rules, including the one about refunds', () => {
    const instructions = host.instructions();
    assert.match(instructions, /spend_cap_exceeded \(402\)/);
    assert.match(instructions, /NOT a rate limit/);
    assert.match(instructions, /budget does not/);
    assert.match(instructions, /cannot manage API keys/);
  });
});

/* ----------------------------------------------------- the x402 reading, against the mock */

describe('an unauthenticated output request', () => {
  let mock: MockServer;

  before(async () => {
    mock = await startMock();
  });
  after(async () => {
    await mock.stop();
  });

  beforeEach(() => resetModelCache());

  it('is answered with the price and never served for free', async () => {
    // `security: [session, key, {}]`, where the empty requirement means x402. With no
    // credential and no payment the answer is 402 with the price, never a 201.
    const host = toolHost({
      client: new WattClient({ baseUrl: mock.url }),
      preflight: 'cap',
      signer: null,
      x402MaxPriceUc: null,
      now: () => new Date('2026-11-27T14:02:20.118Z'),
    });
    const result = await host.call('watt_make_output', { model: 'picture-wide', prompt: 'a lighthouse' });
    assert.equal(result.isError, true);
    const error = result.structuredContent?.['error'] as { code: string; details: Record<string, unknown> };
    assert.equal(error.code, 'payment_required');
    assert.equal(result.structuredContent?.['http_status'], 402);
    assert.ok(Array.isArray(error.details['accepts']), 'the challenge must carry the price');
    assert.equal(result.structuredContent?.['charged_uc'], 0);
  });

  it('is served once it is paid for', async () => {
    const host = toolHost({
      client: new WattClient({ baseUrl: mock.url }),
      preflight: 'cap',
      signer: staticSigner('eyJwYXltZW50Ijp0cnVlfQ=='),
      x402MaxPriceUc: null,
      // Two minutes before the mock's challenge expires. `PaymentRequirement` carries no
      // example in the contract, so the mock generates `expires_at` from the schema's
      // `date-time` format and serves the one fixed instant it uses everywhere:
      // 2026-11-27T14:02:20.118Z. A client that checks expiry, as this one does, cannot
      // complete the handshake against the mock unless its clock is before that.
      now: () => new Date('2026-11-27T14:00:00.000Z'),
    });
    const result = await host.call('watt_make_output', {
      model: 'picture-wide',
      prompt: 'a lighthouse, paid for',
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(result.structuredContent?.['paid_with'], 'x402');
    assert.equal((result.structuredContent?.['x402'] as { paid: boolean }).paid, true);
    assert.match(textOf(result), /Paid over x402/);
  });
});

/* ------------------------------------------------- fetching the bytes that were paid for */

describe('fetching the output itself', () => {
  /**
   * `GET /v1/outputs/{id}/file` needs a credential and an MCP client holds none, so a
   * tool fetches the file for the agent. The reply is an MCP image block, which a vision
   * model can read.
   */
  it('returns an image as an image block', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 1_000_000, balanceUc: 10_000_000 });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date('2026-11-27T14:02:20.118Z'),
      });

      const made = await host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a lighthouse',
        max_price_uc: 3_000,
      });
      assert.notEqual(made.isError, true, textOf(made));
      const outputId = made.structuredContent?.['id'] as string;

      const fetched = await host.call('watt_fetch_output', { output_id: outputId });
      assert.notEqual(fetched.isError, true, textOf(fetched));
      assert.equal(fetched.structuredContent?.['content_type'], 'image/png');
      assert.equal(fetched.structuredContent?.['inlined'], true);

      const image = fetched.content.find((block) => block.type === 'image');
      assert.ok(image !== undefined, 'the reply must carry an image block');
      assert.equal(image.type === 'image' ? image.mimeType : null, 'image/png');
      // A real PNG: the base64 of the eight-byte signature.
      assert.ok(
        image.type === 'image' && Buffer.from(image.data, 'base64').subarray(0, 8).equals(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        ),
      );
    } finally {
      await ledger.stop();
    }
  });

  it('refuses to inline a file over the size limit', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 1_000_000, balanceUc: 10_000_000 });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date('2026-11-27T14:02:20.118Z'),
      });
      const made = await host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a big one',
        max_price_uc: 3_000,
      });
      const outputId = made.structuredContent?.['id'] as string;

      const fetched = await host.call('watt_fetch_output', { output_id: outputId, max_bytes: 1 });
      assert.notEqual(fetched.isError, true);
      assert.equal(fetched.structuredContent?.['inlined'], false);
      assert.equal(fetched.content.some((block) => block.type === 'image'), false);
      assert.match(textOf(fetched), /over the 1-byte limit/);
    } finally {
      await ledger.stop();
    }
  });

  it('describes a video instead of inlining it as base64', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 1_000_000, balanceUc: 10_000_000 });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date('2026-11-27T14:02:20.118Z'),
      });
      const made = await host.call('watt_make_output', {
        model: 'clip-5s',
        prompt: 'a clip',
        max_price_uc: 40_000,
      });
      const outputId = made.structuredContent?.['id'] as string;

      const fetched = await host.call('watt_fetch_output', { output_id: outputId });
      assert.equal(fetched.structuredContent?.['content_type'], 'video/mp4');
      assert.equal(fetched.structuredContent?.['inlined'], false);
      assert.match(textOf(fetched), /no inline form/);
    } finally {
      await ledger.stop();
    }
  });

  it('reports output_not_ready as retryable', async () => {
    resetModelCache();
    const ledger = await startCapLedger({
      dailyCapUc: 1_000_000,
      balanceUc: 10_000_000,
      failPrompts: ['this one breaks'],
    });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url, apiKey: ledger.apiKey }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date('2026-11-27T14:02:20.118Z'),
      });
      const made = await host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'this one breaks',
        max_price_uc: 3_000,
      });
      assert.equal(made.isError, true);
      const outputId = (made.structuredContent?.['error'] as { details: Record<string, unknown> })
        .details['output_id'] as string;

      const fetched = await host.call('watt_fetch_output', { output_id: outputId });
      assert.equal(fetched.isError, true);
      assert.equal((fetched.structuredContent?.['error'] as { code: string }).code, 'output_not_ready');
      assert.equal(
        (fetched.structuredContent?.['retry'] as { retryable: boolean }).retryable,
        true,
        'not ready is a poll, not a failure',
      );
    } finally {
      await ledger.stop();
    }
  });
});
