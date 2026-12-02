/**
 * JSON-RPC 2.0 and the MCP handshake, by hand.
 *
 * The part of MCP a tool server needs is four methods over JSON-RPC 2.0 (`initialize`,
 * `ping`, `tools/list`, `tools/call`) plus the `notifications/initialized` notification.
 * Implementing that small surface here avoids a dependency and keeps the gateway inside
 * `erasableSyntaxOnly` with no build step.
 *
 * A tool that fails is not a JSON-RPC error. A JSON-RPC error means the call itself was
 * malformed (unknown method, bad params, unparseable frame) and says nothing about the
 * work. A tool whose work failed returns a successful `tools/call` result with
 * `isError: true` and the failure in its content, so an agent can read
 * `spend_cap_exceeded`, see that it is out of budget, and stop. Reporting a tool failure
 * as a JSON-RPC error would turn a money error into "internal error".
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';

/**
 * Versions this server will negotiate. On `initialize`, a client's requested version is
 * echoed when it is one of these. Otherwise ours is returned and the client decides
 * whether it can proceed, as the specification requires.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export const SERVER_INFO = { name: 'watt-mcp', title: 'WATT', version: '1.0.0' } as const;

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcSuccess = { jsonrpc: '2.0'; id: JsonRpcId; result: unknown };
export type JsonRpcFailure = {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
};
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export const JSON_RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

export function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

export function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** A tool as `tools/list` presents it. */
export type ToolDescriptor = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

/**
 * One block of a tool's reply.
 *
 * `image` and `audio` carry base64 so an agent can see or hear the output it paid for.
 * `GET /v1/outputs/{id}/file` needs a credential and an MCP client holds none, so the
 * content block is the only way the agent receives the bytes.
 */
export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string };

/** What a `tools/call` returns. `isError` is a tool failure, not a protocol failure. */
export type ToolResult = {
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** The text blocks of a result, joined. For a log line, or an assertion. */
export function textOf(result: ToolResult): string {
  return result.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export type ToolHost = {
  list(): ToolDescriptor[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Shown to an agent on `initialize`: the rules for spending money. */
  instructions(): string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a frame is a notification — no `id`, so no response is sent. */
export function isNotification(frame: JsonRpcRequest): boolean {
  return !('id' in frame) || frame.id === undefined;
}

export function validateFrame(value: unknown): JsonRpcRequest | JsonRpcFailure {
  if (!isPlainObject(value)) {
    return failure(null, JSON_RPC.invalidRequest, 'A JSON-RPC request must be an object.');
  }
  const id = (value['id'] ?? null) as JsonRpcId;
  if (value['jsonrpc'] !== '2.0') {
    return failure(id, JSON_RPC.invalidRequest, 'jsonrpc must be exactly "2.0".');
  }
  if (typeof value['method'] !== 'string') {
    return failure(id, JSON_RPC.invalidRequest, 'method must be a string.');
  }
  return value as unknown as JsonRpcRequest;
}

export function isFailure(value: JsonRpcRequest | JsonRpcFailure): value is JsonRpcFailure {
  return 'error' in value;
}

/**
 * Handle one request frame. Returns null for a notification, which gets no response.
 */
export async function dispatch(
  frame: JsonRpcRequest,
  host: ToolHost,
): Promise<JsonRpcResponse | null> {
  const id = (frame.id ?? null) as JsonRpcId;
  const params = isPlainObject(frame.params) ? frame.params : {};

  switch (frame.method) {
    case 'initialize': {
      const asked = params['protocolVersion'];
      const version =
        typeof asked === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : MCP_PROTOCOL_VERSION;
      return success(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: host.instructions(),
      });
    }

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;

    case 'ping':
      return success(id, {});

    case 'tools/list':
      return success(id, { tools: host.list() });

    case 'tools/call': {
      const name = params['name'];
      if (typeof name !== 'string') {
        return failure(id, JSON_RPC.invalidParams, 'tools/call needs a string "name".');
      }
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      try {
        return success(id, await host.call(name, args));
      } catch (error: unknown) {
        // Only an unknown tool or a bug reaches here. `host.call` turns every failure of
        // the work into an `isError` result so that an agent can read the error code.
        const message = error instanceof Error ? error.message : 'Unknown failure.';
        const code = /^mcp: no tool/.test(message) ? JSON_RPC.methodNotFound : JSON_RPC.internalError;
        return failure(id, code, message);
      }
    }

    default:
      if (isNotification(frame)) return null;
      return failure(id, JSON_RPC.methodNotFound, `No such method: ${frame.method}.`);
  }
}
