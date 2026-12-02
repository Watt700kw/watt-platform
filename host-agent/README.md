The host agent: the program a community host installs on its own machine to rent out
its GPUs through WATT. **The install guide is [`docs/host-agent.md`](../docs/host-agent.md)**;
the design is [`docs/marketplace.md`](../docs/marketplace.md) §6–§9.

TypeScript on Node 22.18 or newer, run directly by Node's type stripping, with no runtime
dependencies: what is in `src/` is all that runs as root on a host's machine.

| File | What it is |
|---|---|
| `src/main.ts` | The command line: `register`, `run`, `status`. |
| `src/agent.ts` | Registration, the heartbeat, the job feed, the start and removal pipelines, the cut-off watchdog. |
| `src/jobs.ts` | Desired state against actual state: the convergence rule, as a pure function. |
| `src/validate.ts` | Everything the platform sends, checked field by field before it reaches a command. |
| `src/engine.ts` | The container contract (`runArgs`) and the container engine's CLI. |
| `src/checks.ts` | The pre-rental check and the VRAM scrub. |
| `src/firewall.ts` | The isolation rules: the bridge, `WATT-ISOLATION`, `WATT-INPUT`, IPv6 off, egress limits. |
| `src/image.ts` | The image digests this release may run, and the start script it shares with the product. |
| `src/inventory.ts` | The machine: GPUs from the driver's query tool, the engine's facts, sizes. |
| `src/exec.ts` | The one place a program is run: `execFile`, an argument array, a fixed list of programs. |
| `src/api.ts`, `src/config.ts`, `src/state.ts`, `src/status.ts`, `src/log.ts`, `src/constants.ts` | HTTP, the two files a host writes, the state file, `status`, the journal, the numbers. |
| `systemd/watt-agent.service` | The unit. |
| `test/` | `node:test` suites, with fake engine, driver, firewall and traffic-control programs on a `PATH` of their own (`test/fakes/`), a fake platform, and suites against the real platform, which need `DATABASE_URL`: `test/platform.test.ts` for the wire, and the stories end to end — the whole of it in `test/story.test.ts`, the agent going silent, restarting and having its token revoked mid-rental in `test/story-*.test.ts`, on the deployment of `test/deployment.ts`. |

The suites run with the repository's (`npm test`); `npm test` in this directory runs them alone.
