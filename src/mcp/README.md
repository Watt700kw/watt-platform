# `src/mcp` — the agent layer

The MCP server over HTTP, and the x402 client surface.

The install guide is [`docs/agents.md`](../../docs/agents.md). This file is for someone
changing the code.

```
config.ts       environment, and the one rule it refuses to start without
errors.ts       the WATT error envelope, and whether a retry is worth anything
format.ts       display formatting, per spec/ledger.md §12
client.ts       a typed client for the operations the tool set needs, and no others
budget.ts       the daily spend cap as the agent layer sees it
quote.ts        pricing an output, and the checks that run before anything is charged
idempotency.ts  keys derived from the work, not from the attempt
x402.ts         challenge, pay, retry — and the rules for refusing to pay
protocol.ts     JSON-RPC 2.0 and the MCP handshake
tools.ts        the eighteen tools
server.ts       POST /mcp, plus a transparent pass-through of the contract
bin.ts          the entry point
testing/        a cap-enforcing upstream, for the $1 test. Not production code.
```

## Five rules to preserve

**1. `spend_cap_exceeded` is 402 and never retryable.** `errors.ts`. An agent has to tell
"I am out of budget, stop" from "slow down and retry". Return 429, or mark the 402
retryable, and a well-behaved agent retries until its cap resets at midnight.
`errors.test.ts` asserts the status by reading the tables in `spec/errors.md`.

**2. A refund does not return the day's budget.** `budget.ts`. Remaining budget comes
from the key's monotonic `spent_uc` for the UTC day and never from the balance. Without
this a key with a $1 cap spends $5 by failing four outputs. `cap.test.ts` covers it:
four failed outputs, the balance back in full, the budget still spent, a fifth output
refused.

**3. No `keys:write`, no `payouts:write`, no tool for either.** `client.ts` has no method
that could call them and `tools.ts` has no tool. A leaked key must not widen its own
access and a compromised agent must not be able to silence the switch that stops it.
`tools.test.ts` derives the forbidden set from the contract — every mutating operation
tagged `keys`, everything tagged `payouts` — so a tool added later that broke the rule
fails there.

**4. The empty security requirement on `createOutput` means x402, not anonymous.**
`x402.ts`. OpenAPI cannot express "optional credential, but then you must pay", so the
contract says it in a comment at the declaration and the mock enforces it. Nothing here
expects a 2xx from an unpaid, uncredentialed call. Reading it the other way would make
`POST /v1/outputs` an open generation endpoint with no account.

**5. The order of checks on an output is the contract's.** `quote.ts` runs the half a
client can run (the body, then the registry, then the ceiling, then the cap) and
`charge()` runs the rest. A caller with no credential and no payment is told the price,
not that a header is missing.

## Two design decisions

**The pre-flight cap check can only refuse.** `charge()` holds the authoritative check
inside the transaction that writes the money; `budget.ts` exists so an agent can find out
it is out of budget without spending a round trip, and so it gets the identical 402 when
it is. `cap.test.ts` runs the whole $1 scenario in both modes and asserts the money
outcome is the same, because a pre-flight check that changed what was spent would be a
second source of truth about money. When the budget cannot be read, the check stands
down: unknown is not zero.

**`/v1/**` is a transparent pass-through, so the gateway can be tested against the
contract.** `test/harness/conformance.ts` checks a contract server. Pointing it at the
gateway proves the gateway relays the contract without corrupting it: a proxy that
re-serialised a body, dropped a header, normalised a number or attached its own credential
would fail. The pass-through injects nothing. The gateway's key is for the tools, never
for whoever reaches the port.

## Running it

```bash
WATT_API_URL=http://127.0.0.1:8787 WATT_API_KEY=wk_... node src/mcp/bin.ts
node --test --test-reporter=spec "src/mcp/*.test.ts"
npm run check
```

## `testing/cap-ledger.ts`

A cap-enforcing upstream: `spec/ledger.md` §7.1 steps 6–10, §9.1 step 7, and the check
order from `spec/errors.md` §5.1. It has no double entry, no postings table, no receipts,
no provider, no chain and no database.

The spend-cap tests need an upstream that enforces a cap, and `test/harness/mock.ts` has
no ledger: it serves any number of outputs and never mentions a cap. No production code
imports this file, and `cap.test.ts` validates its responses against the contract's own
schemas so it cannot drift into answering something the contract forbids.
