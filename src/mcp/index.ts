/**
 * The WATT agent layer: an MCP server over HTTP, and the x402 client surface.
 *
 *   config.ts       environment, and the one rule it refuses to start without
 *   errors.ts       the WATT error envelope, and whether a retry is worth anything
 *   format.ts       display formatting, per spec/ledger.md §12
 *   client.ts       a typed client for the operations the tool set needs, and no others
 *   budget.ts       the daily spend cap as the agent layer sees it
 *   quote.ts        pricing an output, and the checks that run before anything is charged
 *   idempotency.ts  keys derived from the work, not from the attempt
 *   x402.ts         challenge, pay, retry — and the rules for refusing to pay
 *   protocol.ts     JSON-RPC 2.0 and the MCP handshake
 *   tools.ts        the eighteen tools
 *   server.ts       POST /mcp, plus a transparent pass-through of the contract
 *   bin.ts          the entry point
 *
 * `docs/agents.md` is the install guide.
 */

export * from './config.ts';
export * from './errors.ts';
export * from './format.ts';
export * from './client.ts';
export * from './budget.ts';
export * from './quote.ts';
export * from './idempotency.ts';
export * from './x402.ts';
export * from './protocol.ts';
export * from './tools.ts';
export * from './server.ts';
