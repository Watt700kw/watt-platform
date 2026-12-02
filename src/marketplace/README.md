Community hosts: people renting out their own GPUs through WATT
(`docs/marketplace.md`). Charges only through `src/ledger`, and never on the word of a host.

| File | What it is |
|---|---|
| `routes.ts` | The host's operations (a session) and the agent's four (a host token). |
| `hosts.ts`, `tokens.ts` | Becoming a host, host tokens, machines, drain. |
| `agent.ts`, `validate.ts` | Register, heartbeat, the job feed, job events; every field checked. |
| `provider.ts`, `jobs.ts` | The community network as a `MachineProvider`, and the jobs it writes. |
| `prober.ts`, `loops.ts` | The platform's own probe; the lost detector, deadlines, stopper and check scheduler. |
| `customers.ts` | The checks a community rental passes before anything is held. |
| `earnings.ts`, `payouts.ts` | What is owed and payable; the operator's payout, recorded against the chain. |
| `testing.ts` | A whole deployment and a scriptable host agent, for this directory's tests. |

The operator's command line is `scripts/host-ops.ts`.
