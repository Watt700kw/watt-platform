# `src/api` — the HTTP surface

The server's entry point, its router and error middleware, and the routes for sign-in,
balances, the ledger, API keys and receipts. Every route is declared in
[`openapi.yaml`](../../spec/openapi.yaml); a route the contract does not declare is not
served, and `coverage.test.ts` fails if one is.

## Running it

```
DATABASE_URL=postgresql://... IP_DIGEST_SALT=... node src/api/index.ts
```

Port 8787, which is what `openapi.yaml`'s local development server says. Startup applies
the migrations and begins the periodic jobs: hourly reconciliation, the outbox poller, the
hour-end receipt finaliser, the sweepers for holds, nonces, idempotency records and
published events, and the machine, deposit and community-host loops.

## The routes defined here

`GET /v1/health` · `POST /v1/auth/nonce` · `POST /v1/auth/verify` ·
`POST /v1/auth/logout` · `GET /v1/me` · `GET /v1/balance` · `GET /v1/ledger` ·
`GET|POST /v1/keys` · `GET|PATCH|DELETE /v1/keys/{key_id}` ·
`POST /v1/keys/{key_id}/disable` · `POST /v1/keys/{key_id}/enable` ·
`GET /v1/keys/{key_id}/usage` · `GET /v1/receipts` · `GET /v1/receipts/{receipt_id}`

`routes.ts` also mounts the routes that other modules define: machines (`src/compute`),
outputs (`src/outputs`), settlement reads and top-ups (`src/payments`) and community
hosts (`src/marketplace`). `coverage.test.ts` prints how many of the contract's
operations are served.

## The money edge

`parseBody` in `http.ts` walks every quantity field after `JSON.parse` and before any
handler sees the body, per `spec/ledger.md` §2.1.

A `bigint NOT NULL CHECK (>= 0)` column does not make this check redundant. PostgreSQL 16
stores `2.5` into such a column as `3`, `0.4` as `0`, and `(-2.5)::bigint` as `-3` (§2.2).
It rounds half away from zero, silently, and nothing downstream can tell a `3` that was
always `3` from one that was `2.5`.

If this check is removed, or moved after the handler, a client sending
`"amount_uc": 2.5` is charged three micro-credits for two and a half, and no constraint,
type or schema test notices.

`conformance.test.ts` is the merge gate: 29 money field names × five non-integers × three
mutating routes, plus 26 other quantity names, plus nested paths, array indices and money
sent as a string. One case checks the database afterwards, because a `2.5` that silently
became a `2` would pass a status check and still be a wrong charge.

## The error middleware

`spec/errors.md` §12, in `errors.ts` and `http.ts`:

- one `WattError` type and one factory per code; nothing throws a bare `Error` across a
  route boundary;
- unknown throws become `internal_error`, logged with the `request_id`, with the cause
  never serialised into the body. A `PgError`'s message can name a constraint, a table or
  a host, and §1.1 rule 4 forbids all three in a body;
- `X-Request-Id` on every response, 2xx included. It is accepted as a request header for
  correlation and regenerated if it is not a plausible id;
- `errors.test.ts` reads `spec/errors.md` and asserts, for every code, that the status
  matches column 2 and the money guarantee matches the Ledger column.

## Idempotency

`idempotent.ts` wraps the mutating routes, so §6.4 holds in one place rather than in each
handler.

A replay writes the stored bytes out; it does not re-serialise an object. Three
consequences are tested in `conformance.test.ts`:

- a retried `POST /v1/keys` does not mint a second key. The replay carries
  `secret: null`, because the plaintext secret is returned once and never stored;
- the `request_id` inside a replayed body is the original request's, while the
  `X-Request-Id` header is the current one. Clients must not assert they match;
- a stored error replays too. A first attempt that returned `402 insufficient_balance`
  replays as the same 402 with the same bytes. The exception is a status of 500 or above,
  plus 429. Those are not results, so they are not stored and the next attempt is a real
  attempt.

## What is in here

| File | What it is |
|---|---|
| `errors.ts` | The taxonomy: every code, its status, its money guarantee, and a factory each. |
| `http.ts` | Request ids, body parsing, the money edge, routing, and the error middleware. |
| `idempotent.ts` | §6 at the HTTP edge. |
| `routes.ts` | The operations above, and the route sets composed from other modules. |
| `index.ts` | `createApp`, the periodic jobs, and `main()`, which reads the environment and listens. |
| `boot.ts` | The environment the server needs, and the refusals. |
| `settlement.ts` | The adapters the settlement handlers need. |
| `pages.ts` | The dashboard pages and their vendored signing libraries, read once at startup. |
| `demo-credit.ts` | Promotional credit on first sign-in, for demo deployments only. |
| `conformance.test.ts` | The merge gate, the envelope, the credential rules and the replay semantics. |
