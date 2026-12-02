# WATT for agents

Metered compute for software that spends its own money. Rent one machine by the second,
or pay per output. No invoice, no sales call, no minimum.

This is the install guide for the **MCP server**, and the guide to the **x402** path for
an agent that has a wallet and no account at all.

> ## ⚠ There is no hosted service yet
>
> **`api.watt.locker` resolves but nothing answers on it, and nothing in this product has
> ever relayed a transaction to a chain.** Measured, not assumed: the apex `watt.locker`
> returns a redirect, the `api` subdomain returns nothing at all. Every command below that points at it will fail with a
> connection error, and that failure is the state of the world, not a bug in this
> document.
>
> What you can run today: the MCP gateway against a local server, the conformance suite
> against the contract mock, and the offline receipt verifier. Those are marked.
>
> This banner is removed when the endpoint answers. Until then, an agent following §2.2
> verbatim gets a connection refusal, which is not a documentation bug.

Everything here **except the hosted endpoint** has been run. If a command in this document
fails for any reason other than `api.watt.locker` being unreachable, that is a bug in this
document — report it rather than working around it.

**Code:** [`src/mcp/`](../src/mcp/). **Contract:**
[`spec/openapi.yaml`](../spec/openapi.yaml).

---

## 1. The four things to know before you spend anything

**Money is integer micro-credits.** One micro-credit is `$0.000001`, and every money
field is named `*_uc`. No field holds a decimal, a string or a float. A request with
`"max_price_uc": 2.5` is refused, never truncated.

**`spend_cap_exceeded` is HTTP 402, and it is not a rate limit.** Every API key has a
daily spend cap. A call that would cross it fails with `402 spend_cap_exceeded` and
**charges nothing** — not charged-then-refunded, nothing. Retrying before the cap resets
at UTC midnight cannot succeed. If you treat it as a `429` and back off, you will retry
until midnight and spend the whole of the next day's budget in the first second.

**A refund does not give the day's budget back.**

> Your balance comes back. The day's budget does not.

If an output fails, the money returns to your balance and the day's spend against your
key stays where it was. Otherwise a key with a $1 cap could spend $5 by failing four
outputs, and a cap that can be walked past is not a cap. So: **`watt_budget` never goes
up because something failed.**

**Send `max_price_uc` on every output.** It turns a surprising price into a refusal
rather than a charge. The check runs before anything is charged. There is no reason not
to send it.

---

## 2. Install

### 2.1 What you need

- **Node 22.18 or later.** TypeScript runs directly on Node's type stripping; there is no
  build step and no bundler.
- An **API key** beginning `wk_`, from the WATT web application, with a daily cap you are
  comfortable losing. Or no key at all, and a wallet — see [§6](#6-x402-paying-per-request-with-no-account).

```bash
git clone https://github.com/jbrand777/watt.git
cd watt
npm ci
node --version   # must print v22.18.0 or later
```

### 2.2 Start it

```bash
export WATT_API_URL=https://api.watt.locker
export WATT_API_KEY=wk_...            # your key
node src/mcp/bin.ts
```

It prints what it is serving and stays in the foreground:

```
watt-mcp: listening on http://127.0.0.1:8788
watt-mcp:   MCP endpoint   POST http://127.0.0.1:8788/mcp
watt-mcp:   health         GET  http://127.0.0.1:8788/healthz
watt-mcp:   contract       http://127.0.0.1:8788/v1/**  ->  https://api.watt.locker/v1/**
watt-mcp: 18 tools, credential: api key
```

### 2.3 Check it, before you point an agent at it

```bash
curl -s http://127.0.0.1:8788/healthz
```

```json
{"gateway":"ok","api_url":"https://api.watt.locker","credential":"key","preflight":"cap","x402_signer":null,"tools":18}
```

Then the MCP handshake, which is the thing your client will do:

```bash
curl -s -X POST http://127.0.0.1:8788/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize",
       "params":{"protocolVersion":"2025-06-18","capabilities":{},
                 "clientInfo":{"name":"curl","version":"1"}}}'
```

and the tool list:

```bash
curl -s -X POST http://127.0.0.1:8788/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

Eighteen tools. If you get `18`, you are done installing.

### 2.4 Connect a client

The transport is **streamable HTTP**, so the endpoint is a URL and not a command.

In Claude Code:

```bash
claude mcp add --transport http watt http://127.0.0.1:8788/mcp
claude mcp list
```

```
watt: http://127.0.0.1:8788/mcp (HTTP) - ✓ Connected
```

With a gateway token, add the header:

```bash
claude mcp add --transport http watt http://127.0.0.1:8788/mcp \
  --header "Authorization: Bearer $WATT_MCP_TOKEN"
```

Or, in any client that reads an MCP config file (`.mcp.json`, or your client's
equivalent):

```json
{
  "mcpServers": {
    "watt": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp"
    }
  }
}
```

If you set `WATT_MCP_TOKEN` (see [§3](#3-configuration)), add it:

```json
{
  "mcpServers": {
    "watt": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp",
      "headers": { "Authorization": "Bearer <WATT_MCP_TOKEN>" }
    }
  }
}
```

### 2.5 Try it without an account, against the contract

If you want to see the tools work before you have a key, point the gateway at the
contract mock. It is generated from `spec/openapi.yaml`, so it answers exactly as the
contract says — and it has no ledger, no provider and no chain, so **nothing it tells you
about money is real.** It is for checking that your client, the gateway and the tool
schemas fit together.

In one terminal:

```bash
node --input-type=module -e "
import { startMock } from './test/harness/mock.ts';
const mock = await startMock();
console.log('WATT_API_URL=' + mock.url);
console.log('WATT_API_KEY=' + mock.apiKey);
"
```

It prints the two lines to export — the port is chosen at random, so copy the ones it
printed. In another terminal:

```bash
export WATT_API_URL=http://127.0.0.1:<the port it printed>
export WATT_API_KEY=wk_0123456789ABCDEFGHJKMNPQRSTVWXYZ
export WATT_PREFLIGHT=off     # the mock has no cap to pre-flight against
node src/mcp/bin.ts
```

```bash
curl -s -X POST http://127.0.0.1:8788/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
       "params":{"name":"watt_make_output",
                 "arguments":{"model":"picture-wide","prompt":"a lighthouse in fog",
                              "max_price_uc":3000}}}'
```

```
picture · wide: $0.0030 for 1 × image
output out_01JDPQ7W8Z4X0V9M3K2YT6B5AC: ready
charged $0.0030
file: https://api.watt.locker/v1/outputs/out_01JDPQ7W8Z4X0V9M3K2YT6B5AC/file
```

---

## 3. Configuration

Everything is an environment variable. The gateway **refuses to start** on a bad one
rather than starting with a guess.

| Variable | Default | What it does |
|---|---|---|
| `WATT_API_URL` | `http://127.0.0.1:8787` | Where the WATT API is. |
| `WATT_API_KEY` | none | Your key. Must begin `wk_`. |
| `WATT_SESSION_TOKEN` | none | A session token instead, for a human driving the tools by hand. **A session has no daily cap and no kill switch** — prefer a key. |
| `WATT_MCP_HOST` | `127.0.0.1` | Listen address. |
| `WATT_MCP_PORT` | `8788` | Listen port. `0` picks a free one. |
| `WATT_MCP_TOKEN` | none | A bearer token required on `/mcp`. **Mandatory if `WATT_MCP_HOST` is not loopback** — the gateway will not start otherwise. |
| `WATT_PREFLIGHT` | `cap` | `cap` checks your remaining daily budget before sending a charge; `off` sends everything and lets the server answer. Either way the server decides. |
| `WATT_PROXY_CONTRACT` | `on` | Serve `/v1/**` as a transparent pass-through to `WATT_API_URL`. `off` serves only `/mcp`. |
| `WATT_X402_SIGN_COMMAND` | none | A command that signs an x402 payment. See [§6](#6-x402-paying-per-request-with-no-account). |
| `WATT_X402_MAX_PRICE_UC` | none | A hard ceiling, in micro-credits, on any single x402 payment. |
| `WATT_TIMEOUT_MS` | `30000` | How long to wait on the API. |

### Two things the gateway will not do

**It will not listen on a non-loopback address without `WATT_MCP_TOKEN`.** This process
holds a credential that can spend money; an unauthenticated listener on `0.0.0.0` is a
spend-anything endpoint for everyone on your network. Refusing to start is the only
enforcement that cannot be ignored.

**It will not attach your key to a `/v1/**` request.** The pass-through is transparent:
credentials go through exactly as they arrive, or not at all. Your key is for the tools.

---

## 4. The tools

Eighteen, each one exactly one operation in the contract.

| Tool | What it does |
|---|---|
| `watt_budget` | Who this credential is, and how much of today's cap is left. **Call this first.** |
| `watt_balance` | The credits balance. `available_uc` is what can be spent now. |
| `watt_list_models` | What you can buy per piece, with the price of one unit. |
| `watt_list_machines` | Machine classes and their rates per hour. |
| `watt_make_output` | One line of text in, one output back. |
| `watt_get_output` | State, and the file URL once it is ready. |
| `watt_fetch_output` | The bytes. An image comes back as an image you can look at. |
| `watt_list_outputs` | Your outputs, newest first. |
| `watt_rent_machine` | Rent one machine, metered by the second. |
| `watt_list_instances` | Your machines and what each has cost. |
| `watt_get_instance` | One machine: state, metered seconds, charge so far. |
| `watt_instance_access` | How to reach it over SSH. |
| `watt_end_instance` | Stop the meter. Always safe to retry. |
| `watt_list_ssh_keys` | The keys that can be installed on a machine. |
| `watt_add_ssh_key` | Register an OpenSSH **public** key. |
| `watt_remove_ssh_key` | Remove one. |
| `watt_list_receipts` | Your charges, each with its seal. |
| `watt_get_receipt` | One receipt and the line inside its leaf hash. |

### What is not here, and why

**There is no tool that creates, edits, disables or enables an API key, and no tool that
requests a payout.** That is not an oversight and it is not a roadmap item. An API key
cannot be granted `keys:write` or `payouts:write` — those scopes do not exist — and both
operations require a session. A leaked key must not be able to mint another key or widen
its own access, and a compromised agent must not be able to silence the switch that stops
it or move money off the platform.

Manage keys and take money out in the web application, with a wallet signature.

### Using a machine

```
watt_list_ssh_keys        → or watt_add_ssh_key with your .pub file
watt_list_machines        → pick a class, read the rate
watt_rent_machine         → needs at least one ssh_key_id
watt_get_instance         → poll until state is "running"
watt_instance_access      → ssh in
watt_end_instance         → stop the meter
```

The meter starts when the machine **answers**, not when you ask for it. A machine that
never answers is never charged — `answered_at: null`, `charged_uc: 0`, and the database
refuses any other combination.

A machine has no up-front total, so the daily cap is enforced on each meter tick rather
than at rent time. `watt_rent_machine` refuses only when there is no budget left at all,
and warns you when there is less than ten minutes of that machine's rate. **If the cap is
reached while a machine is running, the machine is stopped.** Watch
`seconds_of_balance_remaining` on `watt_get_instance`.

### Idempotency, and the one surprise in it

Every mutating tool sends an `Idempotency-Key`. If you do not supply one, the gateway
derives it from a digest of the work — the model, the prompt, the unit count and the
params for an output; the instance id for a stop.

That is the safe default: **a retry loop cannot run up a bill.** Retry `watt_make_output`
with the same arguments and you get the first output back, charged once, with
`idempotent_replay: true` on the result.

The surprise is the other side of it: **two identical prompts within seven days return
the same output.** If you want a second, different sample of the same prompt, pass your
own `idempotency_key`:

```json
{ "model": "picture-wide", "prompt": "a lighthouse in fog", "idempotency_key": "sample-2" }
```

`watt_rent_machine` is the one place to be careful. The gateway derives a key there too,
so a retried rent does not start a second machine — but if you genuinely want a second
machine, pass a fresh `idempotency_key` for it.

---

## 5. Reading a failure

Every failure comes back as a tool result with `isError: true` and a `structuredContent`
you can switch on:

```json
{
  "error": {
    "code": "spend_cap_exceeded",
    "message": "This costs $0.2000 and only $0.0000 of today's budget is left. Nothing was charged. The cap resets at 2026-11-28T00:00:00.000Z.",
    "details": {
      "api_key_id": "key_01JDPQ7W8Z4X0V9M3K2YT6B5AC",
      "daily_cap_uc": 1000000,
      "spent_today_uc": 1000000,
      "requested_uc": 200000,
      "remaining_uc": 0,
      "resets_at": "2026-11-28T00:00:00.000Z"
    },
    "request_id": "req_01JDPQ7W8Z4X0V9M3K2YT6B5AC"
  },
  "http_status": 402,
  "ledger_effect": "none",
  "charged_uc": 0,
  "retry": {
    "retryable": false,
    "after_seconds": null,
    "same_idempotency_key": false,
    "reason": "This key is out of budget for the UTC day and nothing was charged. Retrying cannot succeed before the cap resets; this is not a rate limit."
  }
}
```

**Switch on `error.code`. Never parse `error.message`.** Codes are stable forever;
messages are for showing to a human.

`ledger_effect` is the money guarantee for that code, straight from
[`spec/errors.md`](../spec/errors.md) §2, so you never have to read a table to find out
whether you paid:

| `ledger_effect` | `charged_uc` | What it means |
|---|---|---|
| `none` | `0` | **Zero postings were written.** Your balance is byte-identical to before the call. Not charged-then-refunded — nothing. |
| `reversed` | `0` | A charge was committed and automatically refunded. Net zero to you. **The day's budget does not come back.** |
| `charged` | `null` | The charge stands and the work happened. `output_not_ready` is this: poll, do not re-ask. |
| `unknown` | `null` | Only `internal_error`. A 500 says nothing about the ledger — but every money write is one transaction, so it is fully applied or not at all, never half. Retry with the **same** `Idempotency-Key` and you will learn which. |

`retry.same_idempotency_key` is worth reading. When it is `false`, retrying with the key
that produced this error returns **this same error**, from the idempotency record,
without doing any work — because the contract stores error responses and replays them
byte for byte. Only `>= 500` and `429` are not stored, and those are exactly the cases
where the same key gets you a fresh attempt.

### The codes you will actually meet

| Code | HTTP | Do this |
|---|---|---|
| `spend_cap_exceeded` | 402 | **Stop spending.** Out of budget for the UTC day. Nothing charged. Not a rate limit. |
| `insufficient_balance` | 402 | Top up. Nothing charged. |
| `payment_required` | 402 | An x402 challenge. `details.accepts` holds the price and how to pay. See §6. |
| `api_key_disabled` | 403 | **The human pulled the kill switch.** Only the owning wallet can raise it. Stop; do not retry; do not try another credential. |
| `api_key_invalid` | 401 | Your key is wrong or deleted. Not the same thing as the switch being down. |
| `api_key_scope_insufficient` | 403 | The key lacks a scope this tool needs. `details.required_scope` says which. **Grantable** — this is the one where a scope exists. |
| `session_required` | 403 | **No scope would help.** This operation needs a signed-in wallet session, and no key reaches it at any scope. `details` carries `required_credential: "session"` and no scopes at all — not the one needed, because none exists, and not yours either, because a scope list beside a 403 is an invitation to go hunting. Do not retry. A human with the wallet has to do it. |
| `rate_limited` | 429 | Slow down. `retry_after_seconds` says how long. This *is* the retry one. |
| `validation_failed` | 422 | Your arguments are wrong. `details.fields` says which and why. Nothing charged. |
| `prompt_rejected` | 422 | Screening refused the prompt before any work. Nothing charged, ours or the provider's. |
| `output_failed` | 502 | The provider broke it. **Already refunded, automatically.** The day's budget is not refunded. |
| `output_blocked` | 451 | Screening refused the result. Refunded. |
| `output_not_ready` | 409 | Not a failure. Poll `watt_get_output`. |
| `model_unknown` | 404 | Check `watt_list_models`. |
| `ssh_key_required` | 422 | Renting needs at least one SSH key. A machine you cannot reach still bills. |
| `instance_limit_reached` | 409 | One running machine per wallet at launch. |
| `instance_start_failed` | 409 | Allocated and never answered, twice. **Charged nothing** — there is nothing to refund because nothing happened. |

The full taxonomy is [`spec/errors.md`](../spec/errors.md). No tool invents a code that
is not in it.

### A loop that behaves

```
budget = watt_budget()
if budget.remaining_today_uc == 0: stop until budget.resets_at

price = watt_list_models()[model].price_uc_per_unit * unit_count
if price > budget.remaining_today_uc: stop

result = watt_make_output(model, prompt, max_price_uc = price)

if result.isError:
    code = result.structuredContent.error.code
    if code == "spend_cap_exceeded":  stop until resets_at    # never retry
    if code == "api_key_disabled":    stop, and tell a human  # never retry
    if result.structuredContent.retry.retryable:
        wait(retry.after_seconds or backoff)
        retry — with the same key if retry.same_idempotency_key, else a new one
    else:
        stop and report
```

---

## 6. x402: paying per request, with no account

An agent with a wallet and no WATT account can buy one output. The protocol is three
steps and the gateway does all three.

```
1. POST /v1/outputs, no credential, no payment
2. 402 payment_required, with details.accepts — the price and where to send it
3. the identical request again, with X-Payment set
4. 201, with the output
```

**Outputs only.** A per-second meter has no up-front price to put in a challenge, so you
cannot rent a machine over x402.

### What you must not misread

`POST /v1/outputs` declares `security: [sessionAuth, apiKeyAuth, {}]` in the contract,
and **the empty requirement means x402 — it does not mean anonymous.** OpenAPI cannot
express "optional credential, but then you must pay". A request with neither a credential
nor a payment is always refused, with the price. There is no free output.

### Setting it up

The gateway does not sign. It never holds your private key, and that is deliberate: it
shells out to a command you provide.

```bash
export WATT_API_URL=https://api.watt.locker
unset WATT_API_KEY                                 # no account at all
export WATT_X402_SIGN_COMMAND=/usr/local/bin/watt-x402-sign
export WATT_X402_MAX_PRICE_UC=50000                # never pay more than $0.05 a request
node src/mcp/bin.ts
```

The command's contract is two lines:

- **stdin:** one payment requirement, as JSON — the object from `details.accepts`.
- **stdout:** the `X-Payment` header value, and nothing else.

A non-zero exit, or empty output, is `payment_invalid` and nothing is charged. The
command is run with a fixed argument vector and never through a shell, so nothing in a
challenge can become a command.

**What the header value has to be.** Base64 of a JSON object, at most 8192 characters:

```json
{
  "scheme": "exact",
  "network": "eip155:4663",
  "payload": {
    "authorization": { "from": "0x…", "to": "0x…", "value": "3000",
                       "validAfter": "…", "validBefore": "…", "nonce": "0x…" },
    "signature": "0x…"
  }
}
```

`scheme` and `network` are optional, but if you send them they must be `exact` and
`eip155:4663`. `authorization` and `signature` may sit at the top level instead of under
`payload` — both nestings are accepted. `authorization` is the EIP-3009
`TransferWithAuthorization` struct you signed, with `value` in base units and `to` the
address from `pay_to`.

The gateway checks the invariants before it sends anything — non-empty, within 8192
characters, valid base64, decodes to a JSON object — and names your signer in the error
if not. **The mistake people actually make is printing a log line on stdout**, which the
base64 check catches with that in the message. Send progress messages to stderr.

Here is the shape, with the signing left to your wallet:

```bash
#!/usr/bin/env bash
# /usr/local/bin/watt-x402-sign
# stdin: one PaymentRequirement as JSON.  stdout: the X-Payment header value.
set -euo pipefail

requirement="$(cat)"

# Read what you are being asked to pay, and to whom. Check it yourself — this script is
# your last line of defence before a signature.
asset=$(printf '%s' "$requirement" | jq -r .asset)
amount=$(printf '%s' "$requirement" | jq -r .amount)
pay_to=$(printf '%s' "$requirement" | jq -r .pay_to)
network=$(printf '%s' "$requirement" | jq -r .network)

[ "$network" = "eip155:4663" ] || { echo "wrong chain: $network" >&2; exit 1; }
[ "$asset" = "USDG" ]          || { echo "wrong asset: $asset"   >&2; exit 1; }

# Sign an EIP-3009 TransferWithAuthorization for `amount` of `asset` to `pay_to`, using
# the nonce and validity window in the requirement, and base64 the payload.
#   your-wallet sign-x402 --amount "$amount" --to "$pay_to" <<< "$requirement"
```

The requirement on stdin looks like this:

```json
{
  "scheme": "exact",
  "network": "eip155:4663",
  "asset": "USDG",
  "asset_address": "0x…",
  "amount": "3000",
  "amount_decimals": 6,
  "pay_to": "0x…",
  "resource": "/v1/outputs",
  "description": "picture · wide",
  "max_timeout_seconds": 120,
  "nonce": "0x…",
  "quote_uc": 3000,
  "expires_at": "2026-11-27T14:04:11Z"
}
```

`amount` is a **decimal string of base units** with its decimal count beside it —
`"3000"` at 6 decimals is 0.003 USDG. It is a string because an 18-decimal amount does
not fit in a 64-bit integer and because nothing should be tempted to do arithmetic on it.
`quote_uc` is the same price in micro-credits.

### What the gateway refuses to pay

A challenge is an instruction from a server to move money. The gateway checks all of this
**before** your signer is ever called, so a refusal costs you nothing:

- a scheme other than `exact`;
- **an asset other than `USDG`.** Pay-per-call settles in USDG, so WATT never issues an
  ETH challenge for an output. Being willing to sign one anyway would mean answering a
  challenge the product does not send, which only a wrong or hostile server would ask
  for. (The contract's `AssetSymbol` does allow `ETH`; this narrowing is deliberate and
  has been reported.)
- a network you excluded;
- a challenge that has already expired;
- a `quote_uc` above `max_price_uc` on the call, or above `WATT_X402_MAX_PRICE_UC`.

When it refuses, you get the original `402` back with the price intact and
`details.x402.declined_reasons` saying why. You can then decide for yourself.

### What x402 does not get you

**No daily cap.** The cap is a property of an API key, and an x402 payer has no key — the
contract gives it a wallet of kind `x402_payer` with no session and no API keys. So on
this path `max_price_uc` and `WATT_X402_MAX_PRICE_UC` are your **only** spending limits.
Set them.

One upside: if an output you paid for over x402 then fails, the refund lands on that
wallet, keyed on your address. It is spendable by your next x402 call from the same
address and claimable by signing in with it.

---

## 7. Checking this yourself

Two things you can run without asking anyone. **Both of these work today** — neither needs
`api.watt.locker`: the conformance suite runs against the contract mock with `--mock`, and the
receipt verifier makes no network calls at all, on purpose.

**The conformance suite**, against whatever the gateway is pointed at. It checks that
every operation the contract declares answers, that every body matches its declared
schema — error bodies included — that `X-Request-Id` is on every response, that every
status is one the contract declares, that money fields are integers, and that an
idempotent replay returns the first body byte for byte:

```bash
node --test src/mcp/server.test.ts
```

**The cap.** An agent with a $1 daily cap tries to spend $5 and ends the day having spent
exactly $1:

```bash
node --test --test-reporter=spec src/mcp/cap.test.ts
```

Everything:

```bash
npm run check
```

---

## 8. Where the rules are written down

| Document | What it settles |
|---|---|
| [`spec/openapi.yaml`](../spec/openapi.yaml) | Every endpoint, request, response and error. |
| [`spec/errors.md`](../spec/errors.md) | Every error code, its HTTP status, and **what the ledger did**. |
| [`spec/ledger.md`](../spec/ledger.md) | The money rules. Integer micro-credits, truncation in your favour, idempotency, double entry. |
| [`spec/data-model.md`](../spec/data-model.md) | The tables behind the resources. |

The claim "check it yourself" is only worth something because of the last column of
`spec/errors.md` §2: for every error code, what the ledger did. Three values, and
**`none` means zero postings were written and your balance is byte-identical to before
the call.** It is a promise, not a hope.
