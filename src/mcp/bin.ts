#!/usr/bin/env node
/**
 * Start the agent gateway.
 *
 *     WATT_API_URL=https://api.watt.locker WATT_API_KEY=wk_... node src/mcp/bin.ts
 *
 * Everything is configured by environment variable; `config.ts` lists them and refuses
 * to start a non-loopback listener without `WATT_MCP_TOKEN`. `docs/agents.md` is the
 * install guide.
 */

import { startGateway } from './server.ts';
import { loadConfig } from './config.ts';
import { TOOLS } from './tools.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  const gateway = await startGateway({ config });

  console.error(`watt-mcp: listening on ${gateway.url}`);
  console.error(`watt-mcp:   MCP endpoint   POST ${gateway.url}/mcp`);
  console.error(`watt-mcp:   health         GET  ${gateway.url}/healthz`);
  if (config.proxyContract) {
    console.error(`watt-mcp:   contract       ${gateway.url}/v1/**  ->  ${config.apiUrl}/v1/**`);
  }
  console.error(`watt-mcp: ${TOOLS.length} tools, credential: ${config.apiKey === null ? (config.sessionToken === null ? 'none (x402 only)' : 'session') : 'api key'}`);
  if (config.apiKey === null && config.sessionToken === null && config.x402SignCommand === null) {
    console.error(
      'watt-mcp: warning — no WATT_API_KEY, no WATT_SESSION_TOKEN and no ' +
        'WATT_X402_SIGN_COMMAND. Reads will fail with unauthenticated and outputs will ' +
        'return the x402 challenge unpaid.',
    );
  }

  const shutdown = (signal: string): void => {
    console.error(`watt-mcp: ${signal}, stopping`);
    void gateway.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

await main();
