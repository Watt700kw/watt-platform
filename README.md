# WATT

Rent a whole GPU with a wallet and pay for it by the second, in USDG on Robinhood Chain.

This repository is the platform: the API, the meter that bills each second, the ledger
every charge is written to, the dashboard, and the marketplace where a person can rent
out a GPU of their own. It is published so that anyone can read how a rental is billed.

- Site: https://www.watt.locker
- Chain: Robinhood Chain (chain id 4663)
- Settlement: USDG
- Token: $WATT, `0xe7f2fd9c17ec5488358d41b44e5526f748e0063a` (see `docs/token/`)

## What is in here

| Path | What it is |
|---|---|
| `spec/` | The API contract (`openapi.yaml`), the data model, the ledger rules and the error codes. The tests hold the code to them. |
| `src/ledger` | Balances, holds, charges and refunds, in whole micro-credits (1 uc = $0.000001). Append-only. |
| `src/compute` | Renting a machine: the catalog, the rental lifecycle, the per-second meter, SSH keys. |
| `src/payments`, `src/chain` | Deposits read from the chain and credited after twelve confirmations. |
| `src/auth` | Sign-in by a signed message, sessions, and API keys with a daily spending cap. |
| `src/token` | What holding $WATT gives a wallet (`docs/token/TIERS.md`). |
| `src/marketplace`, `host-agent/` | Community hosts: a person lists a GPU and is paid a share of every metered second (`docs/marketplace.md`). |
| `src/mcp` | An MCP server, so an agent can rent, use and stop a machine by itself (`docs/agents.md`). |
| `src/safety` | Rate limits, sanctions screening, and the gates on generated content. |
| `src/outputs`, `src/providers` | Pay-per-output generation and the adapters behind it. |
| `web/` | The dashboard and the live numbers page. |
| `test/` | The contract harness and the end-to-end journey. |

## What is not in here

**No supplier adapter.** Part of the compute a deployment sells can be rented from other
suppliers. Which ones, and the adapters that talk to them, belong to the deployment and
are not in this tree. The seam is `MachineProvider` in `src/compute/ports.ts`; an adapter
registers itself with `registerMachineSupplier` (`src/providers/machines.ts`) and is
loaded at boot from `WATT_SUPPLIER_MODULES`. With none, the platform still runs: it
serves community hosts and refuses supplier rentals honestly, charging nothing.

**No production catalog.** Prices and costs live in a deployment's database. The catalog
in `test/harness/fixtures/` is invented test data.

## The rules the code is held to

- **Integers only.** Money is whole micro-credits. `npm run guard:money` refuses a float,
  a `toFixed` or a `Math.round` in the money directories.
- **The meter starts when the machine answers**, not when it is requested. A machine that
  never answers is never charged, and the database refuses a row that says otherwise.
- **Every charge is a ledger entry.** A balance can be recomputed from its entries.
- **A rental cannot outrun its balance.** Each machine holds its own runway; when the
  balance runs out the machine is stopped.
- **The contract is the contract.** Every route is declared in `spec/openapi.yaml`, and
  the suite fails on a route the contract does not declare or a field it does not name.

## Running it

Node 22 and PostgreSQL 16.

```bash
npm ci
```

```bash
export DATABASE_URL=postgresql://watt:watt@127.0.0.1:5432/watt
```

```bash
npm run check
```

`npm run check` is the spec lint, the money guard, the ownership guard, the linter, the
typechecker, the schema check and every test. `.env.example` lists what a deployment sets.

## Status

Live: rentals billed by the second, wallet sign-in, USDG deposits, API keys for agents,
$WATT tiers, the live numbers page. Built and not open to the public: the host
marketplace. Held behind a safety gate until child-safety screening is in place: image
and video generation.

## Security

Report a vulnerability privately to contact@watt.locker. Please do not open a public
issue for one.

## Licence

MIT. See `LICENSE`.
