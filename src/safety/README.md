# `src/safety`

Content screening, abuse detection, rate limits and sanctions screening. **A change can
be blocked on safety grounds, and the grounds are written down in advance in
[`GATES.md`](./GATES.md).**

Controls here are middleware and services that the rest of the system **calls**. Nothing
outside this directory re-implements a control that lives here.

## Read in this order

| File | What it is |
|---|---|
| [`policy.md`](./policy.md) | The screening policy. What is screened, the four decisions, the fail-closed rule, the money consequences, and the normative order of checks for `POST /v1/outputs`. |
| [`terms.md`](./terms.md) | Acceptable use on rented machines, and the mining economics worked through. |
| [`runbook.md`](./runbook.md) | Incident response, the abuse report path, and what a small team can actually commit to. |
| [`GATES.md`](./GATES.md) | The merge gates, the ranked launch blockers, and the vendor decisions for the operator. |

## The modules

| Module | What callers use |
|---|---|
| [`screening/`](./screening/) | `createScreener({ provider, incidents, clock, timeoutMs })` → `screenPrompt`, `screenResult`. Called by the output path, which the agent layer reaches over HTTP. |
| [`ratelimit/`](./ratelimit/) | `new Limiter({ store, clock, table, ... })` → `check`, `credit`. Called by the API middleware and the output path. |
| [`sanctions/`](./sanctions/) | `screenThenSettle({ screener, payerAddress, walletId, settle })`. Called by payments. |
| [`abuse/`](./abuse/) | `createDetector({ config, incidents })` → `evaluate`, `assess`. Driven by compute telemetry. |
| [`verify/`](./verify/) | `verifyPaidEndpointsAreGated({ baseUrl, probes })`. Run in CI against the output server and the agent layer. |
| [`incidents.ts`](./incidents.ts) | `IncidentStore`. The API provides the Postgres adapter. |

## Four requirements that are enforced in code

A safety requirement that depends on somebody remembering does not last. Four hold
without anybody's attention:

1. **No screening vendor means no delivery.** `StubScreeningProvider.supports()` returns
   false for the result gate, which the pipeline turns into a refusal. A deployment with
   no vendor configured cannot deliver a single generated image, clip or voice clip.
2. **A sanctioned payer cannot be settled.** `screenThenSettle` owns the settlement call,
   so the screen cannot be moved after it or skipped.
3. **A refusal that would be recorded nowhere throws.** `NullIncidentStore` fails on the
   first refusal instead of silently dropping incidents.
4. **An unclassified public endpoint fails a test.** Adding `{}` to a new operation fails
   `verify/open-endpoint.test.ts` until a human says whether it means "anonymous reads
   are fine" or "x402".

## What is real and what is a stub

| Control | State |
|---|---|
| Screening pipeline, fail-closed, both gates, all modalities | **Real and tested.** |
| Prompt-gate lexicon | **Real**, and a weak first layer by design. |
| Result-gate classification | **Stub that refuses.** Needs a vendor — `GATES.md` V-1. |
| Rate limiter, five dimensions | **Real and tested.** In-process store; shared store is G-15. |
| Sanctions ordering and decision matrix | **Real and tested.** |
| Sanctions list matching | **Real**, and ships empty — G-18. Indirect exposure is not screened at all — V-2. |
| Abuse detector | **Real and tested**, against an interface that compute does not implement yet — G-4. |
| Open-endpoint probe | **Real and tested**, including against servers that are deliberately broken. |
| Incident store | **Real**, in memory here; the API wires a Postgres adapter — G-10. |
| Tier 1 legal hold | **Set by the pipeline and honoured by the output sweep.** The default quarantine store is in memory; a durable one is needed before launch — G-1. |
| Reviewer console | **Not built** — G-7. |

## If you need a hook that is not here

Add it here rather than copying a control into the calling module. A local copy of a
safety control leads to two different answers to whether something was screened.
