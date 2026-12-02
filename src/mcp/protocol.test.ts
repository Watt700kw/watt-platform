/**
 * JSON-RPC 2.0 and the MCP handshake.
 *
 * The key case is the last test: a tool whose work failed must come back as a successful
 * call with `isError: true`, not as a JSON-RPC error. An agent can read
 * `spend_cap_exceeded` from the former and nothing from the latter.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  dispatch,
  isFailure,
  isNotification,
  JSON_RPC,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  validateFrame,
  type JsonRpcRequest,
  type ToolHost,
  type ToolResult,
} from './protocol.ts';

const host: ToolHost = {
  list: () => [
    {
      name: 'watt_balance',
      title: 'Balance',
      description: 'the balance',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  call: (name: string): Promise<ToolResult> => {
    if (name === 'watt_balance') {
      return Promise.resolve({ content: [{ type: 'text', text: '$1.0000' }] });
    }
    if (name === 'watt_make_output') {
      return Promise.resolve({
        content: [{ type: 'text', text: 'spend_cap_exceeded: out of budget' }],
        isError: true,
        structuredContent: { error: { code: 'spend_cap_exceeded' }, http_status: 402 },
      });
    }
    throw new Error(`mcp: no tool called "${name}".`);
  },
  instructions: () => 'house rules',
};

function frame(method: string, params?: unknown, id: number | string | null = 1): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

describe('frame validation', () => {
  it('refuses anything that is not a 2.0 request object', () => {
    for (const bad of [null, 42, 'hello', [], { method: 'ping' }, { jsonrpc: '1.0', method: 'ping' }]) {
      const checked = validateFrame(bad);
      assert.ok(isFailure(checked), JSON.stringify(bad));
      assert.equal(checked.error.code, JSON_RPC.invalidRequest);
    }
  });

  it('refuses a request with no method name', () => {
    const checked = validateFrame({ jsonrpc: '2.0', id: 1 });
    assert.ok(isFailure(checked));
  });

  it('distinguishes a notification from a request', () => {
    assert.equal(isNotification({ jsonrpc: '2.0', method: 'notifications/initialized' }), true);
    assert.equal(isNotification(frame('ping')), false);
  });
});

describe('initialize', () => {
  it('echoes a protocol version it supports', async () => {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      const answer = await dispatch(frame('initialize', { protocolVersion: version }), host);
      assert.ok(answer !== null && 'result' in answer);
      assert.equal((answer.result as { protocolVersion: string }).protocolVersion, version);
    }
  });

  it('answers with its own version when asked for one it does not know', async () => {
    const answer = await dispatch(frame('initialize', { protocolVersion: '1999-01-01' }), host);
    assert.ok(answer !== null && 'result' in answer);
    assert.equal((answer.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSION);
  });

  it('declares the tools capability and returns the spending rules', async () => {
    const answer = await dispatch(frame('initialize', {}), host);
    assert.ok(answer !== null && 'result' in answer);
    const result = answer.result as Record<string, unknown>;
    assert.deepEqual(result['capabilities'], { tools: { listChanged: false } });
    assert.equal(result['instructions'], 'house rules');
    assert.equal((result['serverInfo'] as { name: string }).name, 'watt-mcp');
  });
});

describe('the rest of the handshake', () => {
  it('answers ping', async () => {
    const answer = await dispatch(frame('ping'), host);
    assert.deepEqual(answer, { jsonrpc: '2.0', id: 1, result: {} });
  });

  it('sends no response to a notification', async () => {
    assert.equal(await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }, host), null);
    assert.equal(await dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled' }, host), null);
  });

  it('refuses an unknown method', async () => {
    const answer = await dispatch(frame('tools/invent'), host);
    assert.ok(answer !== null && 'error' in answer);
    assert.equal(answer.error.code, JSON_RPC.methodNotFound);
  });

  it('sends no response to an unknown notification', async () => {
    assert.equal(await dispatch({ jsonrpc: '2.0', method: 'notifications/unheard-of' }, host), null);
  });

  it('lists the tools', async () => {
    const answer = await dispatch(frame('tools/list'), host);
    assert.ok(answer !== null && 'result' in answer);
    assert.equal((answer.result as { tools: unknown[] }).tools.length, 1);
  });
});

describe('tools/call', () => {
  it('requires a tool name', async () => {
    const answer = await dispatch(frame('tools/call', { arguments: {} }), host);
    assert.ok(answer !== null && 'error' in answer);
    assert.equal(answer.error.code, JSON_RPC.invalidParams);
  });

  it('returns a result', async () => {
    const answer = await dispatch(frame('tools/call', { name: 'watt_balance' }), host);
    assert.ok(answer !== null && 'result' in answer);
    assert.deepEqual((answer.result as ToolResult).content, [{ type: 'text', text: '$1.0000' }]);
  });

  it('reports an unknown tool as method-not-found', async () => {
    const answer = await dispatch(frame('tools/call', { name: 'watt_pay_me' }), host);
    assert.ok(answer !== null && 'error' in answer);
    assert.equal(answer.error.code, JSON_RPC.methodNotFound);
  });

  it('reports a failed tool as a result, so an agent can read the error code', async () => {
    // A JSON-RPC error says the call was malformed and carries nothing an agent can act
    // on. A result with `isError: true` carries `spend_cap_exceeded`, and the agent
    // stops spending.
    const answer = await dispatch(frame('tools/call', { name: 'watt_make_output' }), host);
    assert.ok(answer !== null && 'result' in answer, 'a failed tool must not be a JSON-RPC error');
    const result = answer.result as ToolResult;
    assert.equal(result.isError, true);
    assert.equal(
      (result.structuredContent?.['error'] as { code: string }).code,
      'spend_cap_exceeded',
    );
    assert.equal(result.structuredContent?.['http_status'], 402);
  });
});
