/**
 * Configuration for the agent gateway.
 *
 * This process holds a credential that can spend money, so two rules are enforced here:
 *
 * 1. It binds to loopback by default. An MCP server reachable on `0.0.0.0` with a WATT
 *    API key in it lets anyone on the network spend from that key.
 * 2. A non-loopback bind requires `WATT_MCP_TOKEN`. `loadConfig` throws otherwise.
 */

export type PreflightMode = 'cap' | 'off';

export type McpConfig = {
  /** Base URL of the WATT API: the mock, a local API server, or production. */
  apiUrl: string;
  /** An API key beginning `wk_`. Scoped, capped, killable. The normal credential. */
  apiKey: string | null;
  /**
   * A session token, for a human driving the tool set by hand. Even with one, the tool
   * set has no key-management and no payout tool: see `tools.ts`.
   */
  sessionToken: string | null;
  host: string;
  port: number;
  /** Required on `/mcp` when set, and mandatory when `host` is not loopback. */
  gatewayToken: string | null;
  /**
   * Whether to check the key's remaining daily budget before sending a charge.
   *
   * `'cap'` (the default) saves a round trip and gives the agent the same `402
   * spend_cap_exceeded` it would have got from the server. `'off'` sends everything and
   * lets `charge()` answer. Either way the server's answer is authoritative: this check
   * can only refuse, never permit.
   */
  preflight: PreflightMode;
  /** Serve the contract's `/v1/**` surface as a transparent pass-through. See `server.ts`. */
  proxyContract: boolean;
  /** An external command that signs an x402 payment. See `x402.ts`. */
  x402SignCommand: string | null;
  /** A hard ceiling on any single x402 payment, in micro-credits. */
  x402MaxPriceUc: number | null;
  requestTimeoutMs: number;
};

const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase());
}

function readInteger(raw: string | undefined, field: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`mcp: ${field} must be a non-negative integer, got "${raw}".`);
  }
  return Number.parseInt(text, 10);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const host = env['WATT_MCP_HOST']?.trim() ?? '127.0.0.1';
  const gatewayToken = env['WATT_MCP_TOKEN']?.trim() ?? null;

  if (!isLoopback(host) && (gatewayToken === null || gatewayToken === '')) {
    throw new Error(
      `mcp: refusing to bind ${host} without WATT_MCP_TOKEN. This process holds a WATT ` +
        `API key that can spend money, so an unauthenticated non-loopback listener is a ` +
        `spend-anything endpoint. Set WATT_MCP_TOKEN, or bind 127.0.0.1.`,
    );
  }

  const preflightRaw = env['WATT_PREFLIGHT']?.trim() ?? 'cap';
  if (preflightRaw !== 'cap' && preflightRaw !== 'off') {
    throw new Error(`mcp: WATT_PREFLIGHT must be "cap" or "off", got "${preflightRaw}".`);
  }

  const apiKey = env['WATT_API_KEY']?.trim() ?? null;
  if (apiKey !== null && apiKey !== '' && !apiKey.startsWith('wk_')) {
    throw new Error(
      `mcp: WATT_API_KEY must begin "wk_". A session token goes in WATT_SESSION_TOKEN; ` +
        `the two are not interchangeable and only one of them is capped.`,
    );
  }

  return {
    apiUrl: (env['WATT_API_URL']?.trim() ?? 'http://127.0.0.1:8787').replace(/\/+$/, ''),
    apiKey: apiKey === '' ? null : apiKey,
    sessionToken: env['WATT_SESSION_TOKEN']?.trim() || null,
    host,
    port: readInteger(env['WATT_MCP_PORT'], 'WATT_MCP_PORT') ?? 8788,
    gatewayToken: gatewayToken === '' ? null : gatewayToken,
    preflight: preflightRaw,
    proxyContract: (env['WATT_PROXY_CONTRACT']?.trim() ?? 'on') !== 'off',
    x402SignCommand: env['WATT_X402_SIGN_COMMAND']?.trim() || null,
    x402MaxPriceUc: readInteger(env['WATT_X402_MAX_PRICE_UC'], 'WATT_X402_MAX_PRICE_UC'),
    requestTimeoutMs: readInteger(env['WATT_TIMEOUT_MS'], 'WATT_TIMEOUT_MS') ?? 30_000,
  };
}
