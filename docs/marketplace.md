# Community hosts: renting out your own GPU on WATT

**Status:** design for the MVP and what follows it. Nothing here is a contract until its
additions land in `spec/` with the usual discipline (§14, §22). Where this document and a
file in `spec/` disagree, the file in `spec/` wins and this document is wrong.

**What it adds.** Today WATT resells machines it rents from machine suppliers. This adds a
second kind of supply: people who own a GPU install a small agent, list the GPU, and are
paid for every metered second a customer uses it. Customers choose it knowingly; nothing
about renting from a machine supplier changes.

Related: [`spec/ledger.md`](../spec/ledger.md) · [`spec/data-model.md`](../spec/data-model.md) ·
[`spec/errors.md`](../spec/errors.md) · [`spec/openapi.yaml`](../spec/openapi.yaml) ·
[`src/compute/ports.ts`](../src/compute/ports.ts) · [`src/safety/terms.md`](../src/safety/terms.md)

---

## 0. How to read this

Every MVP decision is an **operator decision**, numbered `D-n`, collected in §2 and cited
where it is used. Each one says what it is, why, and what changing it costs. None of them
is load-bearing in a way the operator cannot revisit; the ones that are expensive to
change later say so.

Words used in one sense only:

| Word | Meaning |
|---|---|
| **machine supplier** | A business WATT rents machines from today, through a `MachineProvider` adapter in `src/providers/`. Never named in anything a customer reads. |
| **host** | A person or business that rents out their own GPUs through WATT. One wallet, one host. |
| **machine** | One computer a host runs the agent on. |
| **GPU** | One card on a machine, listed under one machine class. One rental uses exactly one. |
| **agent** | The program under `host-agent/` that runs on a machine (§6). |
| **job** | One container the agent is told to run on one GPU: a customer's rental, or a verification (§7.7). |
| **community hosted** | What a customer sees on a machine that runs on a host's GPU. The internal provider slug is `community`. |
| **the operator** | Whoever runs WATT. Approves host payouts and decides disputes. |

Everything a host or its agent sends is **attacker-controlled input**. The host has root on
the machine, can modify the agent, and can answer any question we ask about the machine
with any answer it likes. This document says, for every check, whether a lying host can
pass it, and does not treat a check as proof of anything it cannot prove.

---

## 1. The shape of it

```
 customer                     WATT platform                              host's machine
 ────────                     ─────────────                              ──────────────
 POST /v1/instances ──▶ createInstance ──▶ community provider
   hosting: community        hold, row     allocate: pick a ready GPU,
                                           write host_jobs (assigned) ──▶ agent long-polls /jobs
                                                                          pre-rental check, scrub
                                                                          container: our image, one GPU,
                                                                          the customer's keys only,
                                                                          one SSH port
                             prober ◀──── TCP + SSH banner on ip:port ◀── "started"
 GET …/access ◀── answered  poll: running + access
 ssh root@ip -p port ─────────────────────────────────────────────────▶ the container
                             meter (every 5 s): bills to the last good
                             heartbeat; 75% of each charge accrues to
                             the host as provider_payable              ◀── heartbeat every 15 s
 stop ──────────────────▶ stopInstance: order removal, final tick ───▶ agent stops, removes,
                                                                          reports removed
 host: request payout ─▶ operator approves, sends USDG by hand,
                         records the transfer; the ledger moves what
                         is owed to the host into payouts_clearing
```

Four properties carry the design, and each is enforced somewhere a later code path cannot
walk around:

1. **The meter is the platform's.** It starts when the platform sees the machine answer,
   and for a community machine it never bills past the last heartbeat the platform
   received while the machine was verifiably serving (§11). No time the host reports is
   ever used to bill anybody.
2. **The host's money is a provider cost.** Each charge on a community machine already
   carries a provider-cost leg; the payee of that leg is the host (§12). Margin stays
   derivable from the ledger alone, as `spec/ledger.md` §4.3 requires.
3. **Customers opt in.** A request that does not say `hosting: "community"` can never land
   on a host's GPU (§10.4). Existing clients are unaffected by construction.
4. **The container gives a host nothing and a customer nothing of the host's.** One GPU,
   our image by digest, the customer's keys only, no mounts, no privileges, a network that
   cannot reach the host's LAN (§8). What this does *not* do — protect a customer from the
   host — is said plainly to both of them (§15, §16).

---

## 2. Operator decisions

Each is the MVP value. "Changing it" names what has to move.

| # | Decision | Why | Changing it |
|---|---|---|---|
| **D-1** | A host signs in with their wallet, as a customer does. The **payout address is that wallet's address**, never an address typed into a form. The wallet is screened against the sanctions list when it becomes a host, with the inbound rules a depositing wallet gets, and **live at every payout**, never from a cached determination (`src/safety/policy.md` §5.2.1). | A stolen session cannot redirect earnings; one screening pipeline, not two. | A separate payout address needs its own ownership proof (a signature from it) and its own screening. |
| **D-2** | The host creates a **host token** in the dashboard, with a session (never an API key). `wh_` + 32 Crockford base32 characters, shown once, only its SHA-256 digest stored. It authenticates **only** the four agent endpoints (§7), and on its first registration it is **bound to one machine for good**. One live token per machine. | A leaked token can impersonate one machine, never a fleet, never a customer, never a payout. | A fleet token (one per host) trades blast radius for convenience. |
| **D-3** | **WATT sets the price.** A community GPU is sold at the catalog rate of its machine class (`machine_classes.rate_uc_per_hour`). Hosts do not set prices. | One price per class keeps `watt/auto`, receipts and the published catalog unchanged. | Host-set prices are phase 4 (§21), with the margin floor `MARGIN_FLOOR_BPS` as the ceiling rule. |
| **D-4** | The host earns **75% (`HOST_SHARE_BPS = 7_500`) of what the customer is charged** for each metered second on their GPU, **locked on the job at assignment**, rounded **up** (it is a provider cost, `spec/ledger.md` §3), accrued in the ledger as owed to that host. Nothing for idle time, verification, or seconds the platform could not confirm. | The share is a fraction of the customer's own charge, so the host can never earn on a second nobody paid for. | A new value applies to new jobs only, exactly as a rate change never touches a running instance. Per-class or per-host shares are a column on `host_gpu_models` or `hosts`. |
| **D-5** | **Payouts are made by hand by the operator, on the host's request**, in `USDG` to the host's wallet, and recorded against what is owed. No on-chain automation: the treasury signer does not exist. | It is the only way to pay anyone today, and every payout gets a human review while the network is small. | When a treasury signer exists, the same ledger entries are written and the send is automated (§21 phase 4). |
| **D-6** | Payout rules: **minimum $20** (`20_000_000` uc); **one open request per host**; a rental's earnings mature at the **later** of 7 days after each accrual and **96 hours after the rental ended** (the 72-hour dispute window of D-17 plus a day's margin), so nothing earned on a rental is payable while that rental is running or can still be disputed; the host share of a rental under an open dispute is **held**; **WATT pays the gas** (network fee `0` to the host). | Maturity is counted from the end of the rental as well as from each accrual: counted from accruals alone, a rental longer than about four days would make its first days' earnings payable before its dispute window had even opened. The minimum bounds the operator's work and the gas we absorb. | The minimum, the windows and the fee are constants in `src/marketplace/constants.ts`, deliberately not database constraints, so changing one is a deploy rather than a migration. One open request per host is a unique index (§13.1). Capping community rentals at 72 hours instead is the alternative this replaced. |
| **D-7** | Host requirements (§5): Linux on x86-64 with cgroup v2; a GPU whose model maps to a class we sell, MIG off, nothing else running on it; a driver that supports **CUDA 12.4 or newer**; the container engine (`docker` 24 or newer) with the GPU container toolkit and **per-container disk quotas**; per listed GPU, at least the class's `vcpus`, `ram_gb` and `disk_gb` plus a reserve for the host; a **public IPv4 address reachable on a declared TCP port range**, which must also be **the address the machine's requests to WATT come from**. **Hosts with no inbound reachability (carrier-grade NAT, no port forwarding) are out of scope.** One machine per public IPv4. At most 8 GPUs per machine. | Everything a customer was promised by the class, and a path for their SSH connection, without a relay. | NAT traversal needs a relay through the jump host (§21 phase 4). Several machines per address needs non-overlapping port ranges enforced together. |
| **D-8** | The agent is **TypeScript on Node 22 with no runtime dependencies**, under `host-agent/`, with a systemd unit and an install guide. It runs as root. It **embeds** the start script, the **exact image digest or digests it may run** and the container flags; the platform can choose only which of those compiled-in digests to run and with which customer keys, so a new image is a new agent release the host installs. Registration requires a GPU container toolkit at or above the version that carries the published container-escape fixes (`MIN_GPU_TOOLKIT_VERSION`). **No auto-update, no remote shell.** | A host can read exactly what will run as root on their machine. Container escapes through the GPU toolkit have been triggered by an image's own configuration, so letting the platform name any digest in a third party's repository would give a compromised platform more than a customer has; a pinned digest and a patched toolkit keep it to a customer's power. | Auto-update would make the platform a remote root on every host; it needs signed releases and a host opt-in. Raising the toolkit floor is a constant and a registration refusal. |
| **D-9** | Containers run **the same image and start script the product uses for its supplier machines** — the adapter whose CUDA floor is 12.4 (`DEFAULT_IMAGE`, `DEFAULT_MIN_CUDA`, `START_SCRIPT`) — by digest, one GPU each, no host mounts, no extra privileges, resource limits equal to the class, one published SSH port, an isolated network, VRAM scrubbed between rentals, removed on stop (§8). | One image means one set of customer instructions and one CUDA floor (§5). | A WATT-built image (open question 2) changes the digest and nothing else. |
| **D-10** | **Customers opt in**: `hosting: "community"` on `POST /v1/instances`, default `supplier`. Community availability is shown separately; the dashboard shows the notice in §16 and asks for one acknowledgement before the first community rental, recorded once per wallet (`community_acknowledgements`, §13.1) with the notice's version. | Nobody lands on a host's GPU without having been told what that means. | Making `community` a default would be a change to existing clients' behaviour and is ruled out without a version bump. |
| **D-11** | The customer meter stays the platform's own: from `answered_at` to stop, and for a community job it **never bills a second the platform did not confirm**: the billed seconds are capped at `last_good_at`, the platform receipt time of the last heartbeat that reported the job running while its SSH endpoint answered our probe, less every gap the platform saw unconfirmed (§11.1). The cap limits the seconds, never the instant: a tick, its charge and its receipt keep the real instant. Host-reported time is never read. | A host that stops answering stops being paid at the same instant the customer stops paying, and a gap the platform could not confirm is never billed afterwards. | — |
| **D-12** | **A rental the platform cannot confirm**: a machine with no authenticated heartbeat for **60 s**, or a running rental with no good heartbeat for **60 s** even while its machine heartbeats, ends as `provider_dropped` at that moment; the customer is billed only the confirmed seconds; the host earns nothing past them; the reliability record shows it where it is corroborated (§17). | Four missed heartbeats is long enough to ride out a lost packet, short enough that a customer whose machine vanished is not left wondering. Per rental as well as per machine, because a rental whose heartbeats stopped being good would otherwise run unbilled until the customer stopped it. | One constant. A longer value is not more billing — the cap already stopped it — only a longer wait for the customer. |
| **D-13** | Intervals: heartbeat **15 s**; jobs long-poll **25 s**; external probe **60 s**, three failures end a rental; accept a job within **60 s**, have it running within **10 min**; stop within **30 s**; an agent that has gone **60 s** without a successful heartbeat **pauses** every WATT container — **at once** when the platform refuses the machine for good (its token revoked or unknown, the host or the machine suspended) — and one cut off for **30 min** removes them. Full table §7.2. | Each is bounded on both sides in §7.2. A paused container cannot be used unbilled while the platform cannot see it, and a refusal for good is not a lost packet to ride out. | Constants, in one file per side. |
| **D-14** | Verification: a **full check** at registration and every 24 h while idle (a GPU unchecked for 36 h is not allocatable), run by the platform through an SSH login to a verification container; an **agent-run pre-rental check** before every rental. **The MVP accepts that a dishonest host can fake anything that happens inside its own machine** (§9). The first release verifies **reachability** from outside (a TCP connect and the SSH banner on a platform-chosen port of the verification container) together with the agent's own check; the SSH login of §9.2 is the next increment. | We check what a customer would notice and what honest hosts get wrong, and say what we cannot check. Reachability is the one check a host cannot fake, so it is the one the first release cannot ship without. | Stronger proofs are phase 4: memory-hard proofs of VRAM, attestation on hardware that offers it. |
| **D-15** | **Promotional credit cannot pay for a community machine.** `createInstance` refuses `hosting: "community"` while the wallet holds any granted credit, and the meter accrues the host's share only on the deposit-funded part of each charge, so promotional credit can never become a host's withdrawable earnings. | Free wallets plus free credit plus a host you control is a money printer (`src/safety/terms.md` §4.3, `src/safety/GATES.md` G-5). | Lifting it needs G-5 decided for all rentals first. |
| **D-16** | **No self-dealing**: a rental is never placed on a machine whose host wallet is the customer's wallet. | Renting your own GPU earns nothing (you pay 100%, earn 75%) and pollutes the reliability record. | — |
| **D-17** | **Disputes** in the MVP are opened by the operator from a customer's report to `contact@watt.locker`, within **72 hours** of the rental ending. Upheld: the customer is refunded and the host's share of the refunded entries is reversed. Rejected: nothing moves. Either way, the reliability record shows it. | Rare, human, and the evidence (heartbeats, probes, jobs) is all on our side. | A customer-facing dispute endpoint is phase 3. |
| **D-18** | Reliability: a machine is on **probation for its first 5 rentals** (allocated after established machines of the class); one whose completion rate over its last 20 rentals falls **below 80%** is flagged to the operator, who decides on a suspension. A drop counts against a machine only when something **corroborates** it: heartbeats lost machine-wide without the containers' egress being saturated, or failures across **at least 3 distinct customer wallets**. **No host is ever suspended automatically on one wallet's rentals.** | Customers get the machines that finish rentals; new hosts still get work. A customer can end a rental from inside (stop `sshd`, firewall the port, saturate the uplink), so an uncorroborated drop is as likely the customer's doing as the host's. | Thresholds in constants; automatic suspension once the corroboration rule has run for a while; a public reliability figure per offer is phase 3. |
| **D-19** | The site and terms text in §16 is published **as written**, after counsel has read it. | The facts in it are what a customer needs before choosing; a paraphrase drifts. | Edit §16 and the page together. |
| **D-20** | Rollout is **invite-only** until phase 3 (§21): hosts are an allowlist of wallets (`community_allowlist`, role `host`); at most **10 machines per host**. | The operator reviews every payout by hand; the network must stay that size. | A constant and the allowlist. |
| **D-21** | The `community` provider row is created **disabled**. Nothing is sold on a host's GPU until the operator runs `UPDATE providers SET enabled = true WHERE slug = 'community'`, and the same statement with `false` stops every new community rental at once. In phase 1 a customer must also be on the allowlist (role `customer`). | Shipping the code must not be the same act as opening the market. | One row and the allowlist. |

---

## 3. Identifiers

New tables follow `spec/data-model.md` §1: prefixed ULIDs, `timestamptz(3)`, `CHECK`-based
enumerations, integers for every quantity.

| Prefix | Table | Prefix | Table |
|---|---|---|---|
| `hst_` | `hosts` | `hjb_` | `host_jobs` |
| `htk_` | `host_tokens` | `hck_` | `host_checks` |
| `hmc_` | `host_machines` | `hev_` | `host_events` |
| `hgm_` | `host_gpu_models` | `hdp_` | `host_disputes` |
| `hgp_` | `host_gpus` | `hpr_` | `host_payout_requests` |

A host token is `wh_` + 32 Crockford base32 characters (160 bits), like an API key's `wk_`
(§2.4 of the data model). Its list prefix is `wh_` + the first 8 characters.

`host_jobs.id` is what `instances.provider_instance_id` holds for a community rental, so the
lifecycle's existing `poll(providerInstanceId)` and `destroy(providerInstanceId)` address
a job directly.

---

## 4. A host's lifecycle

```
sign in with wallet ─▶ POST /v1/host (accept host terms, live sanctions screen)
   │                     creates hosts + its payee providers row
   ▼
create a token ─▶ POST /v1/host/tokens  (shown once)
   │
install the agent, write the token ─▶ agent: POST /v1/host/agent/register
   │                                     token bound to the new machine; GPUs mapped to classes
   ▼
verification job per GPU ─▶ prober logs in, checks, passes ─▶ machine online, GPUs ready
   │
rentals ─▶ heartbeats, jobs, events; earnings accrue per metered second
   │
GET /v1/host/earnings ─▶ POST /v1/host/payout-requests ─▶ operator approves, sends, records
   │
drain ─▶ POST /v1/host/machines/{id}/drain ─▶ no new rentals; running ones finish
retire ─▶ DELETE /v1/host/machines/{id} (refused while a container may still exist)
```

**Becoming a host** writes two rows in one transaction: the `hosts` row and a `providers`
row that is the host's **payee** (`slug = 'host-' || lower(ulid)`, `kind = 'compute'`,
`settlement = 'on_chain'`). The payee row exists so the host's earnings post against
`provider_cost / <payee>` and `provider_payable / <payee>` exactly as a machine supplier's
cost does (§12). It never routes a rental, has no offers, and its slug never appears in a
response (`spec/data-model.md` §4.1).

**Screening** (D-1): `POST /v1/host` screens the wallet's address live and records the
result on `wallets.sanctions_status`, as a deposit does. `blocked` refuses with
`wallet_sanctioned`. `flagged` becomes a host and opens an incident, and every payout
refuses it, because a payout is the one path that refuses `flagged`
(`src/safety/policy.md` §5.2.1).

---

## 5. Host requirements

The **Checked by** column says where the requirement is tested. **Fakeable** says whether a
dishonest host can pass that test without meeting the requirement — the answer is almost
always yes, and §9 says what we do about it.

| Requirement | Why | Checked by | Fakeable |
|---|---|---|---|
| Linux, x86-64, cgroup v2 | The image is x86-64; limits and telemetry read cgroup v2. | Agent inventory at registration. | Yes, trivially; misreporting it only breaks the host's own machine. |
| Each listed GPU's model maps to a row of `host_gpu_models` (exact driver-reported model name → class), with at least `min_memory_bytes` | A customer buys a class and must get that card. | Inventory, then the full check's memory fill and benchmark (§9). | Yes. Nothing checks the benchmark's result, so a modified agent can answer it instantly (§9.1). The customer sees the card they got, and a mismatch is a dispute. |
| MIG disabled; no other process on a listed GPU | One rental owns one whole GPU. | Inventory at registration; every heartbeat reports compute processes per GPU; the pre-rental check. | Yes. A host sharing the card is caught by the customer, not by us. |
| A driver that supports CUDA 12.4 or newer | The image's own floor (`DEFAULT_MIN_CUDA`): below it the GPU container toolkit refuses to start it. | Inventory, then the full check starts the image on the GPU. | Misreporting fails the full check: the image does not start. |
| The container engine, version 24 or newer, with the GPU container toolkit (`--gpus device=<uuid>` works) | How the agent runs a rental. | Full check. | No, for an honest agent: the verification container either starts or it does not. |
| The GPU container toolkit at or above `MIN_GPU_TOOLKIT_VERSION` (D-8) | Container escapes through the toolkit have been published and fixed; an older toolkit lets a customer's image reach the host. | Inventory at registration (`engine.gpu_toolkit_version`). | Yes, by misreporting; it only endangers the host's own machine. |
| The engine's `live-restore` enabled, and the driver and engine packages held while the machine is listed | Without it a routine package upgrade restarts the engine, which kills every rental, or replaces the driver under running containers. | Inventory at registration (`engine.live_restore`); the install guide tells hosts to hold the packages and upgrade only after draining. | Yes; a host who upgrades under a rental drops it, and the reliability record shows it. |
| Per-container disk quota (`--storage-opt size=…` works; in practice an XFS data root mounted with `pquota`) | One rental must not be able to fill the disk under another, or the host's. | Full check: the verification container is started with the quota and reports its root filesystem size. | Yes, by a modified agent. |
| Per listed GPU: the class's `vcpus`, `ram_gb`, `disk_gb`, plus a host reserve of at least 2 vCPUs and 8 GB RAM, plus 60 GB free for the image | The class is a promise about the whole machine slice, not the card. | Inventory sums: `vcpus − reserve ≥ Σ class vcpus` and likewise for RAM; free disk ≥ Σ `disk_gb` + 60. | Yes. Customers notice an oversubscribed machine; that is a dispute (§17). |
| A public IPv4 address, reachable from the internet on every port of a declared range of at least *GPUs + 1* ports (100 recommended), directly or through port forwarding the host controls, **and the address the machine's own requests to WATT come from** | The customer connects straight to it; there is no relay in the MVP. An address is listed only by a machine that reaches WATT from it, so nobody can list a stranger's server, or hold an address against its owner. | `hm_ipv4_public` in the schema refuses private, shared, loopback, link-local, documentation and multicast ranges; every registration must come from the declared address, as the proxy in front of the API saw it (`WATT_TRUSTED_PROXY_HOPS`); the full check's prober connects to a port in the range. | No for the address: it is where the host's own uplink is. What answers on the port is the host's choice (§9.1). |
| Outbound HTTPS to the API | Heartbeats and jobs. | Registration itself. | — |
| Stable power and network while listed; drain before maintenance | A rental that vanishes costs the customer their work. | The reliability record (§17). | — |
| Strongly recommended, not enforceable: a machine used for nothing else; a current kernel and driver; user namespace remapping in the container engine | A customer is root in a container on this machine (§18.2). | The agent reports `userns_remap`; it is shown to the host, not required. | — |

---

## 6. The host agent

### 6.1 Program

```
host-agent/
  README.md                 what is where; the install guide is docs/host-agent.md (§6.5)
  package.json              "type": "module", "engines": { "node": ">=22.18.0" }, no dependencies
  src/
    main.ts                 the loop: register once, then heartbeat, jobs, events
    config.ts               /etc/watt-agent/agent.json and /etc/watt-agent/token
    api.ts                  node:https client, timeouts, retries, one request in flight
    inventory.ts            OS, driver, GPUs, engine, sizes
    engine.ts               the container engine CLI through execFile (never a shell)
    firewall.ts             the isolation rules (§8.3)
    jobs.ts                 desired state against actual state, converge
    checks.ts               the pre-rental check and VRAM scrub (§9.3)
    image.ts                the allowlisted repository, the embedded start script
    state.ts                /var/lib/watt-agent/state.json: machine id, seq, boot id
    log.ts                  journald-friendly lines; never the token
  systemd/watt-agent.service
  test/                     node:test, with fake engine and driver executables on PATH
```

Run as `node /opt/watt-agent/src/main.ts` (type stripping, as the API itself runs). Every
external command goes through `child_process.execFile` with an argument array; nothing
the platform sends is ever placed in a shell string or a command position.

The commands it runs, and nothing else, by the names of the executables it calls — the
GPU driver's query tool and the container engine's CLI:

| Purpose | Command |
|---|---|
| GPU inventory and health | `nvidia-smi --query-gpu=index,uuid,name,memory.total,pci.bus_id,driver_version,mig.mode.current,temperature.gpu,utilization.gpu,memory.used --format=csv,noheader,nounits`, `nvidia-smi --query-compute-apps=gpu_uuid,pid --format=csv,noheader`, and the CUDA version from `nvidia-smi`'s header |
| Engine facts | `docker info --format '{{json .}}'`; the GPU container toolkit's version from `nvidia-ctk --version` (or `nvidia-container-cli --version`) |
| Images | `docker pull <repository>@sha256:<digest>`, `docker image inspect` |
| Jobs | `docker run …` (§8.1), `docker stop -t 10`, `docker rm -f -v`, `docker pause` / `unpause` (§7.8 step 5), `docker ps -a --no-trunc -q --filter label=watt.machine`, `docker inspect` |
| Network | `docker network inspect` / `create` once; `iptables` / `ip6tables` for the `WATT-ISOLATION` and `WATT-INPUT` chains and the IPv6 drops (§8.3), checked with `-C` and `-S`; `tc` for the per-container egress limit on `br-watt` (§8.3) |
| Connection counts | `conntrack -L` filtered to the container's address, read in memory and reduced to counts (§7.4); the entries themselves are never stored, logged or sent |

### 6.2 Configuration

`/etc/watt-agent/agent.json` (0644, root), written by the host. Examples in this document
use a documentation address, `203.0.113.7`, which is exactly the kind of address the
schema refuses for a real machine (`hm_ipv4_public`, §13.1):

```json
{
  "api_url": "https://api.watt.locker",
  "public_ipv4": "203.0.113.7",
  "ssh_port_first": 40000,
  "ssh_port_last": 40099,
  "gpus": "all",
  "reserve_vcpus": 2,
  "reserve_ram_gb": 8,
  "uplink_mbps": 500,
  "label": "rig in the garage"
}
```

`uplink_mbps` is the machine's upload bandwidth: the per-container egress limit of §8.3 is
an even split of it after the host's reserved share, and there is no other way for the
agent to know it.

`/etc/watt-agent/token` (0600, root), holding the `wh_…` token and nothing else. The agent
refuses to start if the token file is readable by anyone but root, if `api_url` is not
`https://` (except a loopback address, for development), or if `public_ipv4` is not a
public unicast address.

### 6.3 The systemd unit

```ini
[Unit]
Description=WATT host agent
Wants=network-online.target
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
ExecStart=/usr/bin/node /opt/watt-agent/src/main.ts
Restart=always
RestartSec=5
User=root
Environment=DOCKER_CONFIG=/var/lib/watt-agent/engine
NoNewPrivileges=yes
ProtectSystem=full
ProtectHome=yes
PrivateTmp=yes
StateDirectory=watt-agent

[Install]
WantedBy=multi-user.target
```

It runs as root because it drives the container engine and the firewall, and the engine's
socket is root-equivalent anyway; the install guide says so rather than implying a
privilege separation that does not exist. `ProtectSystem=full` rather than `strict`:
`strict` would make `/run` read-only, where the engine's socket and the firewall's lock
file live. `/etc` is read-only to the agent either way, so it cannot rewrite its own
configuration. `DOCKER_CONFIG` keeps the engine CLI's client state out of `/root`, which
`ProtectHome` hides.

### 6.4 What it never does

- Run an image outside its compiled-in repository allowlist, or one named by tag rather
  than digest.
- Add a mount, a device other than the one GPU, a capability, `--privileged`, host
  networking, host PID or IPC namespaces, or the engine socket — whatever the platform
  sends. These flags are constants in `engine.ts` and are not parameters.
- Put any key but the job's `public_keys` into a container, or accept a key line that has
  options, a comment, a newline or an algorithm outside `ssh-ed25519`,
  `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`, `ssh-rsa` (the set `ssh_keys` accepts).
- Read, copy or report anything from inside a customer's container: no files, no process
  names, no command lines, no destination addresses. Telemetry is counts (§7.4). The
  connection counts are derived from the container's conntrack entries **in memory**:
  the agent compares destinations against the mining-pool endpoint list shipped with each
  release and counts distinct peers, and neither the entries nor any address leaves the
  process.
- Open a port of its own, run a command the platform names, or update itself.
- Log the token.

### 6.5 The install guide (`docs/host-agent.md`)

1. Check the requirements in §5, with the commands that show each one.
2. Put the container engine's data root on an XFS filesystem mounted with `pquota`
   (a dedicated disk or partition), so per-container quotas work. Set `"live-restore":
   true` in the engine's `daemon.json`, and hold the GPU driver and the engine packages
   (`apt-mark hold …`) for as long as the machine is listed: upgrade only after draining
   it, or the upgrade restarts the engine under running rentals.
3. Open the port range inbound on the host firewall and forward it on the router, to this
   machine.
4. Install Node 22, copy the agent to `/opt/watt-agent`, write the two files in §6.2,
   `systemctl enable --now watt-agent`.
5. Watch `journalctl -u watt-agent -f`: registration, the image pull, verification. The
   dashboard shows the machine as verifying, then online.
6. Before maintenance: drain in the dashboard, wait for running rentals to end.
7. To leave: drain, `systemctl disable --now watt-agent`, remove the containers labelled
   `watt.machine`, delete `/opt/watt-agent`, `/etc/watt-agent`, `/var/lib/watt-agent`,
   then retire the machine (which revokes its token) in the dashboard.

The guide states the risks in §18.2 in the host's own terms, before step 1.

---

## 7. The agent protocol

### 7.1 Transport and authentication

- HTTPS only, against `api_url`. JSON bodies, `Content-Type: application/json`,
  `User-Agent: watt-agent/<version>`. Bodies over 64 KiB are refused (`payload_too_large`).
- `Authorization: Bearer wh_…` on every request. The token resolves to exactly one host
  and, once registered, exactly one machine. A host token presented on any other route is
  `401 unauthenticated`; a session or API key presented on an agent route is
  `401 unauthenticated` with `details.credentials: ["host_token"]`.
- **No `Idempotency-Key`.** Every `POST` carries `seq`, a counter the agent persists and
  increments per request, **retries included**: a retry is a new request with a fresh
  `seq`. The platform keeps `host_machines.last_seq`. A request whose `seq` is not greater
  than `last_seq` changes nothing and is answered `409 host_seq_stale` with
  `details.last_seq`, so an agent whose `state.json` was lost or restored from a backup
  resynchronises instead of being ignored for ever. What makes a repeated report harmless
  is the job's state, not the counter: an event the job's state no longer allows is
  `409 conflict` and changes nothing (§7.6), and a heartbeat states the whole machine, so
  a second one with the same content is a no-op. The agent sends one `POST` at a time;
  only the long-poll `GET` may overlap it. These four operations join the exemption table
  in `spec/errors.md` §5, with that reason.
- `boot_id` (the kernel's `/proc/sys/kernel/random/boot_id`) is sent on every `POST`. A
  machine that reboots changes it once; a `boot_id` the platform has already replaced
  arriving again means two agents are using one token. The machine is suspended, a
  `token_conflict` event and a `host_anomaly` incident are written, and the host is told
  to rotate the token.
- Every response carries `server_time`. The agent uses it for logs only. **No instant the
  agent sends is used to bill, pay or order anything.**
- Rate limits per token: heartbeat 1 per 5 s (burst 3), everything else 60 per minute.
  Excess is `429 rate_limited` with `retry_after_seconds`. **As built**
  (`src/marketplace/limits.ts`): heartbeats 1 per 5 s, burst 3; the job feed 60 a minute,
  burst 10, and at most two held at once; registrations and job events together 60 a
  minute, burst 30, since a machine of eight GPUs reports twenty-four events in its first
  seconds; and at most two of a token's requests in flight at once (`429
  concurrency_limited`). They are applied **before the token is looked up**, keyed by the
  digest of the token as presented, so a flood is turned away without a database read.
  Every agent transaction waits at most three seconds for a lock and is otherwise refused
  `503 service_unavailable`, so no request of a host's holds one of the API's pool
  connections waiting on its machine. The host's own routes, on a session, are held to
  the API's limit table: reads to `read`, writes to `rent`, a payout request to `money`.
- Every field is validated against the operation's schema before a handler runs: types,
  lengths, enumerations, integer ranges. Model names are matched exactly against
  `host_gpu_models`; versions against a semantic-version pattern; `container_id` is an
  opaque string of at most 128 characters; `detail` strings at most 200. Nothing an agent
  sends is rendered in the dashboard without escaping.

### 7.2 Intervals and timeouts

| Name | Value | Side | Lower bound | Upper bound |
|---|---|---|---|---|
| `HEARTBEAT_SECONDS` | 15 s | agent | Each heartbeat is a write per machine; 1,000 machines at 15 s is 67 a second. | Up to one interval is unbilled per rental (§11.1). |
| `HOST_LOST_AFTER_MS` | 60 s | platform | Four intervals: one lost packet must not end a rental. | A customer whose machine vanished waits this long to be told. |
| `JOBS_WAIT_SECONDS` | 25 s | both | — | Under the 60 s idle timeout of the platform's HTTP front. |
| `PROBE_INTERVAL_MS` | 60 s | platform | One TCP connection per running rental per minute. | Three failures end the rental: three minutes of a dead port at most. |
| `JOB_ACCEPT_WITHIN_MS` | 60 s | platform | Four heartbeats; the long-poll normally delivers in under a second. | The customer's start is waiting. |
| `JOB_RUNNING_WITHIN_MS` | 10 min | platform | The image is pre-pulled (§7.4), so a start is seconds; a cold pull is not allowed to happen here. | Inside the lifecycle's 15-minute `START_DEADLINE_MS`. |
| `STOP_WITHIN_MS` | 30 s | agent | `docker stop -t 10` plus removal and a scrub. | Past it, `removal_unconfirmed` is recorded. |
| `FIRST_PROBE_GRACE_MS` | 60 s | platform | `sshd` in a fresh container takes seconds to listen. | Probe failures before a rental's first success count only after it; with three failures that is under 80 s for a container nobody can reach. |
| `CHECK_VALID_MS` | 24 h (hard 36 h) | platform | — | A GPU unchecked for 36 h is not allocatable. |
| `CHECK_DEADLINE_MS` | 5 min | platform | The check script's own deadline. | A verification job past it is ordered removed and its `host_checks` row marked `expired`, so a prober that died mid-check does not hold a GPU and a port for ever. |
| `MACHINE_VERIFY_WITHIN_MS` | 3 h | platform | Time for a host to fix a port forward and retry. | A machine that has never passed its check by then is retired and its address released, so nobody can squat another host's address with a machine that never verifies. |
| `AGENT_PAUSE_AFTER_MS` | 60 s | agent | `HOST_LOST_AFTER_MS`: the platform has already ended the rentals. | Past it the agent pauses every WATT container (`docker pause`), so a machine cut off from the platform cannot be used unbilled. |
| `AGENT_ORPHAN_AFTER_MS` | 30 min | agent | Rides out a platform outage of any ordinary length. | Past it the agent stops and removes every WATT container: it is serving customers nobody can bill. |
| HTTP timeouts | connect 10 s, response 30 s (long-poll 35 s) | agent | — | — |
| Retries | heartbeat: every 15 s regardless; other requests: 1 s doubling to 60 s, with jitter | agent | — | — |

### 7.3 `POST /v1/host/agent/register`

Once per machine, and again whenever the inventory changes (a new card, a new driver, a
new address). Re-registering with a bound token updates that machine; it never creates a
second one. Three rules keep a re-registration from moving the ground under a rental:

- **A changed address, port range or GPU set is refused while any job on the machine is
  open** (`409 host_machine_busy`, `details.job_count`). Changing the address or the range
  under a running rental would make the prober, which connects only inside the declared
  range at the declared address, fail it; dropping a GPU that has a job would orphan it.
- **An accepted change puts the machine back into `verifying`** and its GPUs back to
  `unverified`, so a rental never lands at an address or on a card no check has seen.
  Unchanged fields (a new driver patch, a label) leave the machine as it is.
- **A machine that has not passed a check within `MACHINE_VERIFY_WITHIN_MS` (3 h) is
  retired** and its address released, so an address cannot be squatted by a machine that
  never verifies.

An agent older than `min_agent_version` is refused at registration (`409
host_agent_outdated`) and refused **new allocations**, but its heartbeats and events are
still accepted for the jobs it already has: raising the floor must not end every running
rental on every outdated machine a minute later.

**A new token for a machine that has none.** A token presented for the first time binds
to a new machine — or, when it was created as a rotation of a machine's token
(`host_tokens.rotates_token_id`, §14), to that machine, revoking the old token in the same
transaction.

```json
{
  "seq": 1,
  "boot_id": "6f1c2b3a-2f0e-4f7d-9e55-1d2c3b4a5f60",
  "agent_version": "0.1.0",
  "label": "rig in the garage",
  "public_ipv4": "203.0.113.7",
  "ssh_port_first": 40000,
  "ssh_port_last": 40099,
  "os": { "arch": "x86_64", "kernel": "6.8.0-49-generic", "cgroup_version": 2 },
  "engine": { "version": "27.3.1", "gpu_runtime": true, "gpu_toolkit_version": "1.17.8",
              "storage_quota": true, "live_restore": true, "userns_remap": false },
  "driver": { "version": "550.120", "cuda_version": "12.4" },
  "vcpus": 32,
  "ram_gb": 128,
  "disk_free_gb": 1700,
  "reserve_vcpus": 2,
  "reserve_ram_gb": 8,
  "gpus": [
    { "index": 0, "gpu_uuid": "GPU-5d1f…", "model_name": "<as the driver reports it>",
      "memory_bytes": 25757220864, "pci_bus_id": "00000000:01:00.0",
      "mig_enabled": false, "processes_count": 0 }
  ]
}
```

`201` the first time, `200` after:

```json
{
  "server_time": "2026-12-01T10:00:00.000Z",
  "machine_id": "hmc_01JE…",
  "state": "verifying",
  "accepted_gpus": [ { "gpu_uuid": "GPU-5d1f…", "gpu_id": "hgp_01JE…", "machine_class": "rtx4090-24" } ],
  "refused_gpus": [],
  "heartbeat_seconds": 15,
  "jobs_wait_seconds": 25,
  "image": { "ref": "<repository>@sha256:<digest>" },
  "min_agent_version": "0.1.0"
}
```

`refused_gpus[].reason` is one of `model_not_sold`, `memory_below_class`, `mig_enabled`,
`in_use`, `machine_too_small`, `limit_reached`, `listed_elsewhere` (another machine already
lists a GPU with that UUID: the UUID is the host's word, so the first machine to list it
holds it until it stops reporting it or is retired, and the operator can retire a
squatter). A machine with no acceptable GPU, or one that fails a machine-level
requirement, is refused whole — and one of those requirements is that **the registration
comes from `public_ipv4`**, the address the proxy in front of the API saw it from,
checked before anything is looked up, so the refusal is the same whether or not another
machine is listed there:

| Status | Code | When |
|---|---|---|
| 401 | `host_token_invalid` | No live token with that digest. |
| 403 | `host_token_revoked` | The host revoked it. Distinct from invalid for the reason `api_key_disabled` is: "wrong token" and "the host pulled it" need different remedies. |
| 403 | `host_suspended` | The host or this machine is suspended. `details.reason`. |
| 409 | `host_agent_outdated` | `{ "agent_version", "min_agent_version" }`. Registration only; see above. |
| 409 | `host_machine_busy` | The address, the port range or the GPU set changed while a job is open. |
| 409 | `host_seq_stale` | `seq` is not greater than `last_seq`. `{ "last_seq" }`. |
| 409 | `conflict` | `public_ipv4` is held by another live machine (behind the same address); another registration bound this token first (`details.reason: token_bound_meanwhile`); or another machine listed one of these GPUs at the same moment (`gpu_listed_meanwhile`). |
| 422 | `host_requirements_unmet` | `{ "unmet": [ { "requirement": "cuda_version", "found": "12.2", "required": ">=12.4" } ] }`. Nothing is created; the token stays unbound. |
| 422 | `validation_failed` | A field fails its schema. |

### 7.4 `POST /v1/host/agent/heartbeat`

Every 15 s. It carries the machine's whole actual state, so the platform never has to
remember what the agent last said.

```json
{
  "seq": 18234,
  "boot_id": "6f1c2b3a-2f0e-4f7d-9e55-1d2c3b4a5f60",
  "agent_version": "0.1.0",
  "driver_version": "550.120",
  "cuda_version": "12.4",
  "disk_free_gb": 1512,
  "images_present": ["sha256:<digest>"],
  "gpus": [
    { "gpu_uuid": "GPU-5d1f…", "present": true, "temperature_celsius": 61,
      "utilization_per_mille": 970, "memory_used_bytes": 20401094656,
      "processes_count": 1, "hardware_faults_count": 0 }
  ],
  "jobs": [
    { "job_id": "hjb_01JE…", "state": "running", "container_id": "e3b0c44298fc…",
      "ssh_port": 40017,
      "sample": { "window_ms": 15000, "cpu_util_per_mille": 412,
                  "egress_bytes": 1048576, "ingress_bytes": 65536, "egress_packets": 1200,
                  "distinct_egress_hosts_count": 3, "distinct_ingress_hosts_count": 1,
                  "admin_port_connections_count": 0, "pool_connections_count": 0,
                  "ssh_sessions_count": 1 } }
  ]
}
```

`jobs[].state` is the container as the agent sees it: `starting`, `running`, `exited`
(with `exit_code` and `oom_killed`), `removed`. A container the agent has paused (§7.8) is
reported `starting`, never `running`: it serves nobody. `sample` is the `InstanceSample` shape of
`src/safety/abuse/telemetry.ts` in wire spelling: counts and rates, **never addresses**.
Bytes and packets come from the `WATT-ISOLATION` chain's counters and the container's
cgroup; the four connection counts (`distinct_egress_hosts_count`,
`distinct_ingress_hosts_count`, `admin_port_connections_count`, `pool_connections_count`)
come from the container's conntrack entries, reduced to counts in memory (§6.4).

`gpus[].hardware_faults_count` counts **hardware and driver faults only**: the GPU
falling off the bus, double-bit ECC errors, failed row remapping, link errors. The error
classes a customer's own program raises — an illegal memory access, a kernel that faults
or times out (driver error classes 13, 31, 43 and their kind) — are not counted, so a
customer cannot mark a host's GPU broken by writing a bad kernel.

`200`:

```json
{
  "server_time": "2026-12-01T10:00:15.004Z",
  "machine_state": "online",
  "heartbeat_seconds": 15,
  "jobs_version": 42,
  "image": { "ref": "<repository>@sha256:<digest>" },
  "min_agent_version": "0.1.0"
}
```

What the platform does with one, in one transaction that locks the machine, then its
GPUs, then its jobs (the order of §10.5), and **only records**:

1. Authenticate; refuse a suspended or retired machine; apply the `seq` and `boot_id`
   rules (§7.1). Set `last_heartbeat_at` to **the platform's** receipt time `t`.
2. For each job the platform believes is `running` on this machine, the heartbeat is
   **good for that job** if it lists the job as `running` with the `container_id` the
   job started with, the job's GPU is healthy, the job's first external probe has
   succeeded and its most recent one did (`probe_failures_count = 0`), **and the prober
   is healthy** (§10.3). Then `host_jobs.last_good_at = t` — and if anything was seen
   not good since the previous good heartbeat (a failed probe, a heartbeat that was not
   good for this job, the prober itself unhealthy: `last_bad_at > last_good_at`), the
   gap is unconfirmed: `unconfirmed_ms += t − previous last_good_at`, so the seconds the
   platform did not see served are never billed afterwards (§11.1). A heartbeat that is
   not good for a job sets `last_bad_at = t` and leaves `last_good_at` where it was.
   While the prober is unhealthy no heartbeat is good: the cap is frozen and nothing new
   is billed or earned until it recovers, because a heartbeat is the host's own word.
   **Nor is the first heartbeat after a silence**: one that arrives
   `HEARTBEAT_GAP_UNCONFIRMED_MS` (60 s) or more after the machine's previous accepted
   heartbeat is good for no job, whatever it says, so the silence is unconfirmed once a
   good one follows. Cut off that long, an agent has paused every container (§7.8), and
   it sends that heartbeat before it resumes them; the lost detector, which would
   otherwise have ended the rentals at that point, stands down after the API starts and
   during a silence of ours (§10.3), and a silence it stood down for was never seen
   served.
3. A job reported `exited`, or a running job the heartbeat no longer lists, is **marked
   ended** with `container_exited` (§17.1) and ordered removed. A job the platform has
   ordered removed and the heartbeat reports `removed`, or no longer lists, gets
   `removed_at`.
4. A GPU reported absent or with a new **hardware fault** (`hardware_faults_count` grew)
   is marked `unhealthy`, and a rental on it is marked ended with `gpu_fault`. A GPU with
   processes while it has no job is marked `unhealthy` too. An error class caused by the
   customer's own program never marks a GPU (above).
5. If `jobs_version` differs from what the agent last fetched, the agent calls
   `GET /jobs` at once. `image` is the digest the agent should have pulled before a GPU
   is allocatable: a GPU is offered only once its machine reports that digest present.

The transaction never stops an instance. A job it marks ended is stopped **after it
commits**, by the stop loop of §10.3: `stopInstance` locks the balance, the instance and
the job on other pool connections, and called inside a transaction that already holds the
job's row it would wait on its own caller — a wait PostgreSQL cannot see, the one
`src/compute/metering.ts` describes.

Errors: as §7.3, plus `409 host_machine_unregistered` for a token that was never bound.

### 7.5 `GET /v1/host/agent/jobs?since_version=41&wait_seconds=25`

The desired state, level-triggered: every job that should exist on this machine, and every
job that should not. The platform holds the request up to `wait_seconds` (≤ 25) and
answers as soon as `jobs_version` passes `since_version`.

```json
{
  "server_time": "2026-12-01T10:00:15.410Z",
  "jobs_version": 42,
  "jobs": [
    {
      "job_id": "hjb_01JE…",
      "kind": "rental",
      "desired_state": "running",
      "gpu_uuid": "GPU-5d1f…",
      "ssh_port": 40017,
      "image": { "ref": "<repository>@sha256:<digest>" },
      "public_keys": ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI…"],
      "limits": { "vcpus": 8, "ram_gb": 48, "disk_gb": 50, "shm_gb": 16, "pids_count": 8192 },
      "check_nonce": "4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f",
      "accept_by": "2026-12-01T10:01:15.410Z",
      "running_by": "2026-12-01T10:10:15.410Z"
    },
    { "job_id": "hjb_01JD…", "kind": "rental", "desired_state": "removed" }
  ]
}
```

A `verification` job has the same shape, its own `check_nonce`, and in `public_keys` a
single ephemeral key generated for that check (§9.2). The port is chosen by the platform
from the machine's range, never by the agent, so **no part of the address a customer is
given comes from the agent at rental time**.

### 7.6 `POST /v1/host/agent/jobs/{job_id}/events`

One state report per call:

```json
{ "seq": 18240, "boot_id": "6f1c…", "event": "accepted" }
{ "seq": 18241, "boot_id": "6f1c…", "event": "check_passed",
  "check": { "nonce": "4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f", "gpu_uuid": "GPU-5d1f…",
             "memory_bytes": 25757220864, "scrubbed_bytes": 24469359820, "elapsed_ms": 8123 } }
{ "seq": 18242, "boot_id": "6f1c…", "event": "started", "container_id": "e3b0c44298fc…", "ssh_port": 40017 }
{ "seq": 18250, "boot_id": "6f1c…", "event": "exited", "exit_code": 137, "oom_killed": false }
{ "seq": 18251, "boot_id": "6f1c…", "event": "removed" }
{ "seq": 18252, "boot_id": "6f1c…", "event": "failed", "failure": "check_failed", "detail": "no device visible" }
```

`failure` is one of `image_missing`, `check_failed`, `start_error`, `port_in_use`,
`gpu_unavailable`. `200` returns `{ "job_id", "state", "desired_state" }`. An event the
job's state does not allow is `409 conflict` and changes nothing (the agent re-reads
`/jobs`): that, not `seq`, is what makes a repeated report harmless. A job that is not on
this machine is `404 not_found`, whether or not it exists elsewhere. `started` must name
the port the platform chose; any other is refused, because the address a customer is
given never comes from the agent. Like the heartbeat, an event that ends a job only
records it; the instance is stopped after commit.

### 7.7 The job state machine

```
            accepted            check_passed          started (+ probe ok)
 assigned ───────────▶ accepted ──────────▶ starting ──────────────▶ running
    │                     │                    │                        │
    │ accept_by passes    │ check_failed /     │ running_by passes /    │ order: removed
    │                     │ failed             │ failed                 ▼
    └──────────────▶ failed ◀────────────────┘                     stopping ──removed──▶ removed
                        │                                               │
                        └── removed (agent confirms no container) ──────┤
                                                           host lost ──▶ lost ──removed──▶ (removed_at)
```

- A job **occupies its GPU and its port until `removed_at`**: the agent has confirmed no
  container exists. `failed` and `lost` keep occupying until then, because a container may
  still be running on a machine we cannot see. Two unique indexes make "one container per
  GPU, one per port" a constraint rather than a check (§13).
- `desired_state` is the platform's order; `state` is what the agent last proved. They
  differ exactly while an order is in flight.
- `running` is set when the agent reports `started`. `poll` reports the machine running
  only once the prober's first TCP connect and SSH banner read on `public_ipv4:ssh_port`
  has also succeeded (`probe_ok_at`), so the meter's zero is a platform observation
  (§10.2).

### 7.8 Restart and reconciliation, agent side

On start, and after any gap in contact:

1. List containers labelled `watt.machine=<machine_id>` (running or not) and read
   `state.json`.
2. Register if the inventory changed; otherwise heartbeat with what is actually there —
   including containers that exited while the agent was down.
3. Fetch `/jobs` and converge: a container whose job is desired `running` and is running
   is kept; **every other WATT container is stopped and removed** (a job desired removed,
   a job the platform does not list, a container with no job); a desired job that never
   had a container is started only if its state is still `assigned` or `accepted` and
   `running_by` has not passed.
4. A rental container is never restarted. If it died with the machine, the platform has
   already ended the rental at its last good heartbeat (§17.1), and a restarted container
   would be a machine nobody is billed for, with whatever the customer left in it.
5. Cut off from the platform for `AGENT_PAUSE_AFTER_MS` (60 s, the platform's own
   `HOST_LOST_AFTER_MS`), the agent **pauses** every WATT container: the platform has
   ended those rentals, and a container that keeps running is GPU time nobody is billed
   for — which a customer could buy by flooding the host's uplink until heartbeats stop.
   Back in contact, a paused container is unpaused only if `/jobs` still lists its job as
   desired running; otherwise it is removed. While paused it is reported `starting` in the
   heartbeat, never `running`, so the heartbeat that ends a cut-off — sent before anything
   is resumed — is good for no rental; the platform holds that first heartbeat after a
   minute's silence to the same rule whatever the agent says (§7.4). At `AGENT_ORPHAN_AFTER_MS` (30 min) every
   WATT container is removed regardless. A heartbeat or a feed refused **for good** —
   `host_token_revoked`, `host_token_invalid`, `host_suspended` — pauses them at once
   rather than a minute later: under each the platform counts none of the machine's
   heartbeats, and a revoked token or a token conflict has already ended every rental on it.

---

## 8. The container contract

### 8.1 The run

```sh
docker run --detach \
  --name watt-<job_id> \
  --label watt.job=<job_id> --label watt.machine=<machine_id> \
  --gpus device=<gpu_uuid> \
  --network watt --publish 0.0.0.0:<ssh_port>:22/tcp \
  --sysctl net.ipv6.conf.all.disable_ipv6=1 \
  --hostname watt --dns <resolver 1> --dns <resolver 2> \
  --cpus <vcpus> --memory <ram_gb>g --memory-swap <ram_gb>g \
  --pids-limit <pids_count> --shm-size <shm_gb>g \
  --storage-opt size=<disk_gb>G --ulimit nofile=1048576:1048576 \
  --cap-drop ALL \
  --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID \
  --cap-add KILL --cap-add NET_BIND_SERVICE --cap-add SYS_CHROOT --cap-add AUDIT_WRITE \
  --security-opt no-new-privileges \
  --restart no --log-driver none \
  --env PUBLIC_KEY=<the job's public_keys, newline-joined> \
  <repository>@sha256:<digest> \
  bash -c '<START_SCRIPT>'
```

- **The image and start script** are the supplier machines' (D-9): the start script sets
  the login banner, turns password authentication off and hands over to the image's own
  `/start.sh`, which writes `PUBLIC_KEY` to `authorized_keys` and starts `sshd`. The agent
  embeds a copy of `START_SCRIPT`; a repository test asserts it is byte-identical to the
  product's, so a divergence fails CI rather than a customer's login. The
  definition moves from the supplier adapter to a neutral module, `src/compute/image.ts`,
  so the adapter and the copy test import one source. That module also pins the image's
  digest beside its tag: the supplier adapter names a tag, and a host runs only a digest.
- **The customer's keys and only those**: no platform key, no host key, no jump-host key.
  The platform sends the keys the customer chose for this rental with comments stripped,
  and the agent refuses anything that is not a bare key line (§6.4).
- **Limits are the class's** `vcpus`, `ram_gb`, `disk_gb`; no swap; `shm_gb` is half the
  RAM up to 16. `pids_count` is fixed at 8,192.
- **No mounts, no devices but the one GPU's nodes** (which the toolkit adds), no host
  namespaces, no engine socket, no privileges beyond the nine capabilities `sshd` needs
  to switch users and the customer needs to install packages as root inside.
- **Nothing of the host's**: hostname `watt`, resolvers chosen in the agent release rather
  than the host's `/etc/resolv.conf`, no environment of the host's, no other GPU.
- `--log-driver none`, because whatever a customer's process prints is theirs.

### 8.2 Stop and remove

On `desired_state: removed`: `docker stop -t 10 watt-<job_id>`, then
`docker rm -f -v watt-<job_id>`, then the VRAM scrub (§9.3) on that GPU, then the
`removed` event. The writable layer and any anonymous volume go with the container. The
agent cannot make a copy un-exist, and §15 says so.

### 8.3 The network

One user-defined bridge, created once: `docker network create --driver bridge --opt
com.docker.network.bridge.name=br-watt --opt com.docker.network.bridge.enable_icc=false
watt`, IPv4 only. The agent owns a chain, `WATT-ISOLATION`, put in place at every start —
rebuilt only where it is not exactly right, so a container running across an agent restart
is never behind an empty chain — and jumped to from `DOCKER-USER` and `INPUT` for traffic
arriving from `br-watt`:

```
-A WATT-ISOLATION -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A WATT-ISOLATION -d 10.0.0.0/8      -j DROP
-A WATT-ISOLATION -d 172.16.0.0/12   -j DROP
-A WATT-ISOLATION -d 192.168.0.0/16  -j DROP
-A WATT-ISOLATION -d 100.64.0.0/10   -j DROP
-A WATT-ISOLATION -d 169.254.0.0/16  -j DROP      # includes the cloud metadata address
-A WATT-ISOLATION -d 127.0.0.0/8     -j DROP
-A WATT-ISOLATION -d 224.0.0.0/4     -j DROP
-A WATT-ISOLATION -d <public_ipv4>/32 -j DROP     # the host's own services, by hairpin
-A WATT-ISOLATION -p tcp --dport 25  -j DROP      # no outbound mail
-A WATT-ISOLATION -j RETURN                       # the public internet
INPUT from br-watt: established/related only, everything else DROP
```

The customer's inbound SSH reaches the container through the engine's published port;
replies are established traffic. The chain's per-container counters are what the
telemetry sample is computed from.

**IPv6 is switched off, not merely unconfigured.** An IPv4-only network does not turn
IPv6 off on the container's interface or on `br-watt`: on the engine versions D-7 allows,
a container still gets an `fe80::` link-local address, link-local traffic needs no route,
and any host service listening on `::` (`sshd`, a development server, a metrics exporter)
would answer it. So the agent runs every container with
`--sysctl net.ipv6.conf.all.disable_ipv6=1`, sets `disable_ipv6=1` on `br-watt`, and adds
`ip6tables` `INPUT` and `FORWARD` drops for `-i br-watt`. The full check asserts that the
container has no IPv6 address at all.

**Egress is shaped per container**, on `br-watt` with `tc`, with a reserved share of the
uplink for the host's own traffic, the agent's heartbeats first among it. Without it one
rental could saturate the host's line, starve the heartbeats, and end every other rental
on the machine as a drop booked against the host (§17.1).

---

## 9. Verification

### 9.1 What is checked, and what a liar can do about it

| Check | How | A dishonest host can pass it without meeting it? | MVP accepts |
|---|---|---|---|
| Public reachability on the range | Every registration must come from `public_ipv4` (§7.3), and the prober connects from our network to a platform-chosen port there. | **No** for the address: it is the one the host's own requests come from, so a host cannot list a stranger's. What answers on the port is the host's choice, as the next row says: a modified agent can relay it to somebody else's SSH server, whose banner passes, and customers sent there cannot log in. The login of §9.2 step 3, not built yet, is what closes that. | Yes, for what answers. |
| Our image starts with one GPU under the contract's flags | A verification job is a real `docker run` with §8.1's flags. | Yes, with a modified agent that runs something else that answers SSH. | Yes. |
| SSH accepts our key, refuses another, refuses passwords | The prober logs in with the verification key, then tries a random key and a password. | Only by running a permissive or fake sshd deliberately. | Yes. |
| GPU model, memory size, driver, CUDA version | Read inside the verification container over our SSH session. | **Yes** — the host controls the driver and everything under the container. | Yes: a customer sees the card they got, and a mismatch is a dispute. |
| VRAM capacity | Allocate 90% of `min_memory_bytes`, fill it from the nonce, read back a checksum. | Hard to fake without the memory, but the result is computed on hardware we do not control and we cannot recompute it. | Yes: treated as a capability check, not a proof. |
| Throughput band for the class | A fixed half-precision matrix workload seeded by the nonce must finish within `host_gpu_models.bench_max_ms`, **timed by the prober from outside**. | **Yes.** Nothing checks the result, so a modified agent or a fake responder can return plausible output instantly. | Yes: it catches an honest machine that is too slow, and nothing more. Making it a proof needs the container to commit to the nonce-derived product `C = A·B` (a hash) before the prober reveals random indices to recompute exactly; that is phase 4. |
| Sandbox: capabilities, seccomp, no-new-privileges, no host mounts, no engine socket, cgroup limits, disk quota | Read from `/proc/self/status`, `/proc/self/mountinfo`, `/sys/fs/cgroup`, `df` inside the container. | **Yes**, from the kernel up. | Yes: it catches a misconfigured honest agent, which is the common case. |
| Firewall: no route to private ranges, the metadata address, the host's own address | Connection attempts from inside the container must fail; one to our API must succeed. | **Yes.** | Yes, as above. |
| Health before each rental | Agent-run pre-rental check (§9.3). | **Yes.** | Yes: it exists to catch honest failures (a GPU off the bus, a driver upgraded under us). |
| The rental runs on the verified GPU, unwatched | Nothing. | — | **This cannot be checked from outside a machine the host controls, and the site says so (§16).** |

The MVP's position, stated once: **verification proves that the address is the host's
own and that something answers SSH there, and catches honest misconfiguration; it does not
prove that what answers is our container, nor the GPU's identity, its isolation, or the
host's behaviour.** What limits a dishonest host is economic and procedural: it is paid only for
seconds a customer paid for; nothing it earns on a rental is payable until that rental's
dispute window has closed (D-6: the later of 7 days after the accrual and 96 hours after
the rental ended), so an upheld dispute (D-17) is taken from earnings still held rather
than chased after a payout; every payout is reviewed by a person (D-5); its reliability
record follows the machine (D-18); and a host who lies is suspended, its affected rentals
are refunded, and it is paid nothing further (forfeiture, §12.7).

### 9.2 The full check

1. The platform creates a `verification` job on the GPU (it occupies the GPU and a port
   like a rental) with a fresh ephemeral ed25519 key pair.
2. The agent runs it like a rental and reports `started`.
3. The prober writes the private key to a `0600` file in a private temporary directory
   (`mkdtemp`, `0700`) that is removed when the check ends, whatever its outcome — the
   system `ssh` client cannot use a key that exists only in memory without an agent.
   It runs `ssh` with an **empty environment** (the API's own environment holds the
   database URL and every other secret, and this process talks to a server an attacker
   controls), `-F /dev/null`, `BatchMode`, a 10 s connect timeout, no known hosts file,
   and every forwarding switched off explicitly (`-a -x -k`, `ClearAllForwardings`,
   `ForwardAgent no`, `ForwardX11 no`, `PermitLocalCommand no`), and feeds a fixed check
   script on standard input. Output is JSON lines, read with a size limit, a 5-minute
   deadline (`CHECK_DEADLINE_MS`) and a strict schema — it is attacker-controlled text and
   is never evaluated.
4. Results go to `host_checks` (`kind = 'full'`) with `bench_ms` as measured outside. Pass
   sets `host_gpus.state = 'ready'` and `verified_at`; fail sets `unhealthy` with the
   failure code, and the host sees which check failed.
5. The platform orders the job removed; the agent removes and scrubs.

A verification job past `CHECK_DEADLINE_MS` — the prober died mid-check, the API
restarted, the login hung — is ordered removed by the deadlines loop and its
`host_checks` row marked `expired`, so it never holds a GPU and a port for ever.

Run at registration, every 24 h for an idle GPU, after a driver or kernel change appears
in a heartbeat, and after a machine was offline for more than an hour — but never sooner
than `RECHECK_AFTER_FAILED_CHECK_MS` (5 min) after the GPU's last check failed or expired,
so a machine whose ports never answer cannot keep the prober dialling them every minute. It needs the
`ssh` client in the API's runtime image; the community provider refuses to enable at boot
without it, naming what is missing.

**What the first release runs.** Steps 1, 2 and 5, with the platform's own check being
the reachability probe of §10.3 against the verification container (a TCP connect and an
SSH banner on the platform-chosen port) and the agent's own check (§9.3) reporting the
check's nonce. Step 3's login and step 4's results beyond reachability are the next
increment (D-14).

### 9.3 The pre-rental check and the scrub

Before starting a rental container the agent runs, on the job's GPU,
`docker run --rm --gpus device=<uuid> --network none --cap-drop ALL … <image> python3 -`
with an embedded script that confirms the device is visible, **allocates in chunks until
the driver refuses and zeroes every byte it was given** — all the memory a later process
can allocate — and echoes the job's `check_nonce`. It reports `check_passed` or
`check_failed`, with `scrubbed_bytes`. The same scrub runs after every removal. The scrub
is the one isolation property between two customers that the platform can actually
improve on a host's machine: without it, the next customer's freshly allocated memory may
hold the last one's tensors. Like every check here it runs in the host's copy of the
agent, so a host can skip it, and the customer text says so (§16).

---

## 10. The platform side: one more `MachineProvider`

### 10.1 Routing across providers

The branch makes every machine polled, stopped and reconciled through the supplier it was
rented from, and enforces it with one supplier per deployment plus a refusal to boot while
machines are live at another (`refuseMachinesElsewhere`). The community network is a
second provider **at the same time**, so "the supplier it was rented from" has to be
looked up per instance rather than implied by the deployment:

| Today | With the community provider |
|---|---|
| `ComputeDeps.provider: MachineProvider` | `ComputeDeps.providers: ProviderRouter` — `bySlug(slug)`, `forInstance(row)` (resolves `instances.provider_id` → `providers.slug` → adapter), `slugs` |
| `offerScope(nowIso, providerSlug)` | `offerScope(nowIso, slugs)`; `SELLABLE_OFFER` takes the set. `createInstance` passes the supplier's slug, or `['community']` when the request says `hosting: "community"` |
| `allocate(deps.provider, …)` | `allocate(router.bySlug(slugOf(offer.providerId)), …)` |
| `poll`/`destroy` through `deps.provider` in `advanceInstance`, `stopInstance`, `checkRunningInstance`, `abandon` | through `router.forInstance(instance)` |
| `reconcileMachines({ provider })`, `syncOffers({ provider })` | once per adapter |
| `refuseMachinesElsewhere(pool, slug)` | `refuseMachinesElsewhere(pool, router.slugs)`: a machine live at a provider the deployment does not configure is still refused at boot |

This refactor lands first, alone, with no behaviour change and the existing tests passing
unchanged (§21 phase 0). It can, because `ComputeDeps.provider` stays: `providers` is
optional, and without it the lifecycle builds `singleProviderRouter(provider)`, which
answers every instance with that one adapter exactly as today. The five test files that
build `{ pool, provider, meter }` keep compiling and keep meaning what they meant. A
deployment always passes a real router. In a real router an unknown `provider_id` on a
live instance throws rather than falling back to a default adapter: guessing is how a
stop reaches the wrong supplier.

### 10.2 The adapter (`src/marketplace/provider.ts`)

The community provider is in-process: every method is a query against the `host_*`
tables. It throws `MachineProviderUnreachable` only when the database does, so an
individual host being down is never "the provider is unreachable" — it is that host's
job going `gone`.

**`slug`** `'community'`. No `priceSlackUc`: the price is the class rate and the share is
fixed, so `maxCostUcPerHour` is ignored; `customerRef` is ignored and nothing about the
customer reaches the host but their keys.

**`allocate(request)`** — `request.providerSku` is the class slug (the community offer's
SKU). In one transaction:

```sql
SELECT g.id, g.machine_id, m.host_id, m.ssh_port_first, m.ssh_port_last
  FROM host_gpus g
  JOIN host_machines m ON m.id = g.machine_id
  JOIN hosts h ON h.id = m.host_id
  JOIN machine_classes c ON c.id = g.machine_class_id
 WHERE c.slug = $1
   AND g.state = 'ready' AND g.verified_at >= $now - interval '36 hours'
   AND m.state = 'online' AND m.draining_at IS NULL
   AND m.last_heartbeat_at >= $now - interval '45 seconds'
   AND m.online_at <= $now - interval '15 seconds'          -- back for at least two heartbeats
   AND m.images_present ? $digest
   AND <m.agent_version is at least min_agent_version>
   AND h.state = 'active'
   AND h.wallet_id <> (SELECT wallet_id FROM instances WHERE id = $instance_id)   -- D-16
   AND NOT EXISTS (SELECT 1 FROM host_jobs j WHERE j.gpu_id = g.id AND j.removed_at IS NULL)
 ORDER BY <tier>, <machine's last rental ended, oldest first>, g.id
 LIMIT 8;   -- candidates; each is then locked and re-checked
```

`<tier>` puts established machines with a completion rate of 95% or more first, then
probation machines, then the rest above the suspension line (D-18). The query above picks
candidates without locking; each candidate is then locked in §10.5's order — its machine,
then its GPU — and re-checked, so allocation never takes the GPU before the machine that a
heartbeat locks first. Machines whose agent is older than `min_agent_version` are not
candidates (§7.3). The lowest free port in the range is taken, the job row is written
(`kind = 'rental'`, `share_bps = HOST_SHARE_BPS`, the class's limits, a fresh
`check_nonce`, `accept_by`, `running_by`), and the machine's `jobs_version` is bumped. Returns
`{ kind: 'allocated', providerInstanceId: <job id> }`. Nothing free:
`{ kind: 'refused', reason: 'no community GPU of that class is free' }`, which
`createInstance` already turns into `machine_unavailable` with `charged_uc: 0`. A race
between two allocations loses on `host_jobs_gpu_occupied` or `host_jobs_port_occupied` and
is retried once against the next GPU.

**`poll(jobId)`** reads the job:

| Job | `MachineStatus` |
|---|---|
| `assigned`, `accepted`, `starting`; or `running` before the first probe succeeded | `provisioning`, `access: null` |
| `running`, first probe succeeded | `running`, `access: { host: public_ipv4, port: ssh_port, username: 'root' }`, `providerCostUc: null` |
| `failed`, `lost`, `stopping`, `removed`; or past `accept_by` / `running_by` | `gone` |

**`destroy(jobId)`** sets `desired_state = 'removed'`, `stop_ordered_at`, bumps
`jobs_version`, and ends the job with `instance_stopped` if nothing ended it first (the
instance's own `stop_reason` says why; the lost detector and the prober end a job with
their own reason before they stop its instance). Idempotent; it returns once the order is
recorded, because billing is the meter's business and the meter has already stopped
(§11).

**`list()`** returns every job with `removed_at IS NULL`: `providerInstanceId` the job id,
`name` the instance id for a rental and `null` for a verification (so the reconciler
treats verifications as foreign and leaves them alone), `state` mapped as in `poll`. The
existing reconciler then destroys any job whose instance is terminal — the same net it
casts over the machine suppliers.

**`catalog()`** returns one entry per class with community GPUs:
`{ providerSku: class slug, memoryGb, costUcPerHour: costAmount(rate × share, 10_000),
available: count of allocatable GPUs > 0, availableCount: that count }`.
`ProviderCatalogEntry` gains the optional `availableCount`; `syncOffers` writes it into
`available_count` when an adapter supplies it and keeps writing 1 or 0 for an adapter that
does not (a supplier says whether it has any, not how many). The community offer rows (one
per class) are created by the community provider at boot if missing, with
`ON CONFLICT DO NOTHING`, so a restart never re-enables a row the operator switched off;
`scripts/offers-community.sql` does the same by hand.
An offer the minute-old sync shows available can still refuse at `allocate`, which
re-checks everything; the customer is then told `machine_unavailable` and charged nothing.

`UPDATE providers SET enabled = false WHERE slug = 'community'` stops every new community
rental at once, the same lever the operator has over a machine supplier.

### 10.3 Background loops (in the API's job runner)

| Loop | Every | Does |
|---|---|---|
| Prober | 5 s for jobs awaiting a first probe; 60 s for running jobs | TCP connect + SSH banner on `public_ipv4:ssh_port`, 5 s timeout. Success sets `probe_ok_at` and resets `probe_failures_count`. A failure sets `last_bad_at`; three in a row end the rental with `probe_failed` (§17.1), counted for a job's first probe only after `FIRST_PROBE_GRACE_MS`. A verification job whose container answers passes the GPU's check (§9.2). Also runs the canary probes below on every pass. **A pass is bounded, whatever the hosts' ports do:** a pool of 16 probes rather than batches that wait on their slowest, no probe started after `PROBE_PASS_BUDGET_MS` (10 s) so a pass ends within 15 s, every rental dialled before any verification, one host at a time in turn, and at most `VERIFICATION_PROBES_PER_HOST_PER_PASS` (8) verification probes for one host a pass. What a pass does not reach is first in line for the next. |
| Lost detector | 5 s | Machines with `last_heartbeat_at` older than 60 s go `offline`; their running rentals end with `host_lost`; jobs not yet running fail. **Per job as well:** a running rental whose `last_good_at` (or, before its first good heartbeat, its first successful probe) is older than 60 s ends with `unconfirmed`, even while its machine keeps heartbeating. **Inactive for the first 120 s after the API starts, and while the heartbeat endpoint has accepted nothing from any machine for 30 s with three or more online** — a silence everywhere at once is ours, not theirs — and while it stands down for that it marks every running rental bad (`last_bad_at`), so nothing in the silence is billed afterwards either. **It stays inactive for a full minute after such a silence ends**: the first machine heard from again ends the silence, and the others, whose heartbeats come round over the next fifteen seconds, would otherwise be taken offline in the next five. The per-job rule is also inactive **while the prober is unhealthy, and for a full minute after it becomes healthy again**, because that is exactly when no heartbeat could be good: without the minute, the end of an outage of ours would end every rental on the network at once. |
| Deadlines | 5 s | Jobs past `accept_by` fail `accept_timeout`; past `running_by` without having answered a probe, `start_timeout`; verification jobs past `CHECK_DEADLINE_MS`, `check_failed` with their check `expired`; machines never verified within `MACHINE_VERIFY_WITHIN_MS` are retired. The lifecycle sees `gone`, the instance fails as never answered, nothing is charged. |
| Stopper | 5 s | Every job the loops above, a heartbeat or an event **marked ended** whose instance is still live and has answered is stopped through `stopInstance`, after the transaction that ended it committed, with `provider_dropped` and the loop's own instant. A stop that throws is retried on the next pass. |
| Check scheduler | 1 min | Queues full checks that are due (§9.2). |
| Reliability | 1 min | Recomputes completion rates over corroborated drops (D-18) and flags machines below the line to the operator. |

The prober's own egress is limited to addresses that pass `hm_ipv4_public` and ports in the
machine's declared range, with one connection per job per interval — otherwise a host
could aim our prober at somebody else's network.

**Whether the prober is healthy is judged only from what WATT controls**, never from host
results: the **canary targets** WATT runs (`WATT_PROBER_CANARIES`, SSH endpoints of our
own, probed on every pass) and the prober's own liveness (a pass completed within two
intervals). The bound on a pass is what keeps the second of those WATT's: a port that
swallows the connection costs its probe the whole timeout, and before the bound one host
with a few hundred such ports made every pass outlive `PROBER_STALE_MS`, so that no
heartbeat anywhere on the network counted while it ran. A pass that outlives it anyway —
a stalled process, a slow database — is a recovery like any other: `healthySinceMs`
restarts at its end. Judging it from the share of failing host probes would let one host with most
of the network's jobs switch every other host to heartbeat-only billing by blocking the
prober on its own machines. **While the prober is unhealthy the cap is frozen**: no
heartbeat is good, nothing new is billed or earned, probe failures are not counted and the
per-job rule does not end rentals, and an alert says so. When it recovers the gap is
unconfirmed (§11.1), so those seconds are never billed afterwards, and the per-job rule
waits a full minute from the recovery before it counts a missing good heartbeat against
anyone (`ProberHealth.healthySinceMs`). Without configured canaries only liveness is
judged, and the boot log says so.

### 10.4 What the customer sees

- `GET /v1/machines`: `available` keeps its meaning — supplier capacity, what a default
  request can rent. Three additive fields: `community_available` (boolean, the same rule
  as `available` over the community offer), `community_available_count` (integer, the
  community GPUs of the class free at the last sync) and
  `community_availability_observed_at`.
- `POST /v1/instances`: additive `hosting: "supplier" | "community"`, default
  `supplier`. `watt/auto` honours it. `community` with promotional credit in the wallet is
  `402 promotional_credit_not_accepted` (D-15), before anything is held.
- `Instance` gains `hosting`. Access is `ssh root@<public_ipv4> -p <ssh_port>`.
- Receipts are unchanged: `rtx 4090 · 9s` is the line whatever served it, so no hashed
  format changes.
- The dashboard's rent dialog offers "Where it runs: from a machine supplier (default) /
  community hosted", shows §16's notice, and asks for the acknowledgement once per wallet.
  The MCP `rent` tool gains `hosting` with the short notice in its description.

### 10.5 Locks and transactions

One lock order for every path that touches these tables, extending `spec/ledger.md` §5.1:

```
balances → hosts → instances → host_machines → host_gpus → host_jobs
```

A path may skip a level, never go back up one. The meter's tick takes the balance, the
instance and then the rental's `host_jobs` row. Allocation locks the machine, then the
GPU, then inserts the job and bumps the machine's `jobs_version` (the machine row it
already holds). A heartbeat locks the machine, its GPUs and its jobs; the prober and the
loops lock what they change in the same order. `destroy` locks the machine and then the
job. A payout locks the host's balance and then its `hosts` row; creating a token locks
the `hosts` row; **a token's first registration locks the `hosts` row `FOR NO KEY UPDATE`**
before it counts the host's machines, adopts one or inserts one, so two first
registrations of one host never both count under the limit (D-20). `NO KEY UPDATE` does
not conflict with the key-share lock that inserting a row referencing the host takes, so
an event or a job written elsewhere meanwhile never waits on it.

**Heartbeat, event, prober, lost-detector and deadline transactions only record that a
job ended.** None of them calls `stopInstance`, which runs on other pool connections and
takes the balance and instance locks: called from inside a transaction already holding
the job's row, it would wait on its own caller, which PostgreSQL cannot see as a deadlock,
and a few of them would drain the pool. The stopper loop (§10.3) stops each ended job's
instance after the ending committed, and retries until the instance is no longer live.

---

## 11. Metering and earnings

### 11.1 The cap

`src/compute/metering.ts`'s tick is unchanged for supplier machines. For an instance with
a rental job, inside the tick transaction and after the balance and instance locks:

```
job          = SELECT … FROM host_jobs WHERE instance_id = $1 FOR UPDATE
confirmed_ms = min(through_at, job.last_good_at) − answered_at − job.unconfirmed_ms
cumulative   = floor(max(0, confirmed_ms) / 1000)     -- null last_good_at bills nothing
cumulative   = max(cumulative, metered_seconds)       -- the meter never runs backwards
```

**The cap limits the seconds, never the instant.** Everything after that is the existing
eight steps — `tickDeltaUc`, the tick row, `charge()` — with the tick's `through_at`, the
charge's `occurredAt` and the receipt window all at the **real** tick or stop instant. The
first design moved the instant to `last_good_at` instead, which put a tick or a stop just
after an hour boundary onto the previous hour's receipt: that receipt is finalised by the
job runner every five seconds once its hour has passed, `appendToReceipt` refuses a final
receipt with `conflict`, and the conflict rolled back the whole stop — hold release and
final tick — leaving the instance `stopping`, which holds the wallet's one machine slot and
which nothing retries. Capping the seconds keeps every write in the hour it happens in.

`unconfirmed_ms` is the sum of the gaps the platform saw unconfirmed: when a good
heartbeat at `t` follows a failed probe, a heartbeat that was not good for the job, or a
spell of the prober being unhealthy (`last_bad_at > last_good_at`), the heartbeat adds
`t − last_good_at` to it before moving `last_good_at` to `t` (§7.4). So `confirmed_ms` does
not move across a gap — `last_good_at` and `unconfirmed_ms` grow by the same amount — and
only grows between good heartbeats: it never decreases, which keeps I12, and **no
community tick can bill a second the platform did not see served**, before a gap, after a
gap or in the final tick of a stop. Without it, the cap only ever rose: a good heartbeat
after a failed probe moved `last_good_at` forward and the next tick billed the whole gap,
including the minute in which our own probe saw the port dead.

The cost of the rule is up to one heartbeat interval per rental, and every unconfirmed
gap, unbilled — in the customer's favour, and unearned by the host. Ticks between
heartbeats would be zero ticks; the meter writes no row when the cap has not moved since
the last tick, except the first tick (which releases the start hold) and the final one.

### 11.2 The host's share

The share is a function of the customer's cumulative charge, cumulative then difference,
exactly like the meter itself (`spec/ledger.md` §3.1), so it telescopes and never drifts:

```
host_owed(C)  = costAmount(C × share_bps, 10_000)              -- ceil: a provider cost
host_delta_n  = host_owed(C_n) − host_owed(C_{n−1})
```

`C` is `host_jobs.earning_base_uc`, the job's cumulative **deposit-funded** charge, updated
in the tick transaction. `charge()` spends granted credit first
(`src/ledger/charge.ts` step 9), so with the balance row locked the deposit-funded part of
a charge `a` is `max(0, a − (balance_uc − refundable_uc))`. Under D-15 that is always the
whole charge; if a grant reaches a renting wallet anyway, the host earns nothing on the
granted part and a `payment_anomaly` incident says so. The accrual is found again by the
charge's own subject: `provider_cost_entries.ref_id` is the instance, and
`host_jobs.instance_id` is unique, so no field of the cost row has to carry the job.
Two properties, both fuzzed in the tests the same way I12 is:

- `Σ host_delta_n = host_owed(C_total)` for any tick cadence;
- `host_owed(C) ≤ C` for every integer `C ≥ 0` (`⌈3C/4⌉ ≤ C`), so a host share can
  never exceed the charge it comes from, and the per-entry check in §12.6 holds.

The tick's `charge()` call passes `providerCostUc = host_delta_n`,
`providerId = hosts.payee_provider_id`, `providerCostBasis = 'actual'` — the figure is not
an estimate, it is what we owe.

Worked, at the ledger's own example rate (`rtx 4090`, 210,000 uc/hour), checked against
`src/ledger/money.ts`:

| Billed seconds | Customer charged (`owed`) | Host earns | WATT keeps |
|---|---|---|---|
| 9 | 525 | 394 | 131 |
| 24 | 1,400 | 1,050 | 350 |
| 600 | 35,000 | 26,250 | 8,750 |
| 1,812 | 105,700 | 79,275 | 26,425 |
| 3,600 | 210,000 | 157,500 | 52,500 |

Ticks at 9 s and then 24 s charge 525 and 875, and accrue 394 and 656 to the host:
`1,050 = host_owed(1,400)` exactly. At `h100 · 1h 12m 04s` (1,800,000 uc/hour, 4,324 s) the
customer pays 2,162,000 and the host earns 1,621,500.

---

## 12. The ledger

Every entry below is written by `src/ledger`, inside one transaction, with an idempotency
key derived from the work (`spec/ledger.md` rules 5 and 6, §6.5). Postings use §4.1's
convention: positive debit, negative credit, each entry sums to zero.

### 12.1 Accrual: inside the customer's charge, no new shape

A tick of 525 uc on a community rental whose host's payee is `prv_host7w8z`:

```
user_balance      / wal_customer    +525
revenue           / machine         −525
provider_cost     / prv_host7w8z    +394
provider_payable  / prv_host7w8z    −394
                                    ────
                                       0
```

This is §4.2's **Charge**, unchanged, written by `charge()` unchanged.
`provider_cost_entries` gets its one row (I7): `cost_uc 394`, `basis 'actual'`,
`provider_id` the host's payee, `ref` the instance, and `basis_detail` the charge's own
cost basis, as every charge writes it. The job is the instance's (`host_jobs.instance_id`
is unique), and the share is the job's `share_bps`, so I16 recomputes the accrual from the
job and the charges without a second record of either. The receipt line is the ordinary
machine line and does not contain the cost (`spec/data-model.md` §7.1).

What WATT owes a host at any moment is ledger arithmetic and nothing else:

```sql
SELECT -COALESCE(SUM(amount_uc), 0) AS owed_uc
  FROM ledger_postings
 WHERE account = 'provider_payable' AND account_ref = :payee;
```

§4.3's margin query is unchanged: the host's share is `provider_cost`, so `PAID OUT`
includes it and `KEPT` is WATT's 25%.

### 12.2 A host that stopped answering: nothing to correct

The cap in §11.1 means the meter never charged a second past `last_good_at`, so a drop
writes **no refund and no reversal**: the customer was charged for, and the host earned on,
exactly the seconds the platform saw served. In the 1,812 s row above the host went silent
at 1,812 s and was declared lost at 1,872 s: the stop is at 1,872 s, the final tick is
written at that real instant and on that hour's receipt, the customer paid 105,700, the
host earned 79,275, and the 60 s in between cost nobody anything. `instance_dropped`, the refund kind for "provider
killed a running machine", is not needed on this path; it remains for a supplier machine.

### 12.3 A dispute upheld

Each charge entry in the window the operator refunds is reversed in full through `refund()`
with `kind 'goodwill'`, the dispute in `actor`, `chargeEntryId` set, and
`providerCostReversalUc` equal to that entry's `provider_cost_entries.cost_uc`:

```
user_balance      / wal_customer    −525
revenue           / machine         +525
provider_payable  / prv_host7w8z    +394
provider_cost     / prv_host7w8z    −394
```

§4.2's **Refund** with the reversal legs `refundPostings` already builds. For a whole
10-minute rental: 35,000 back to the customer across its entries, 26,250 off what the host
is owed. Key: `host-dispute:<dispute_id>:<entry_id>`. `spec/ledger.md` §9 allows a provider
cost reversal "only when the provider credited us back, and then it must be evidenced": here
the host has not credited us, we take it from what we owe them, and the evidence is the
dispute row (§13) with the heartbeat, probe and job record it was decided on.

If the host was already paid, the payable goes negative: a debt their next earnings repay.
The MVP does not chase it on chain.

### 12.4 A manual payout: one new shape, and why

A host with 52,000,000 uc payable asks for $50. When the operator approves, one transaction
writes two entries on the **host's own wallet** and the payout row:

**Release** (`kind 'adjustment'`, `direction 'credit_user'`, `ref` **the payout request**
`{ type: 'adjustment', id: <host_payout_requests.id> }`, its own receipt
`adjustment · host earnings`, key `host-release:<request_id>`):

```
provider_payable  / prv_host7w8z    +50,000,000    what WATT owes the host comes down
user_balance      / wal_host        −50,000,000    and is on the host's balance for an instant
```

It raises `refundable_uc` by the same amount, as a deposit does: these are dollars the host
is owed, not promotional credit, and `debitPayout` only lets the refundable portion leave.

**Its own receipt subject, not the payout's.** `reversePayout` writes its receipt under
`(payout, payout_id, hour, 'adjustment')` and finalises it at once. A release under the
same subject would share that row with the reversal on a failed send: whichever came
second would hit a final receipt and `appendToReceipt` would refuse it — so the
failed-send path could never commit, and the money would sit in `payouts_clearing` with
the payable never restored. The release's mirror has a subject of its own as well,
`{ type: 'adjustment', id: 'hpx_' + <the request's ULID> }`, derived so a retried
withdrawal names the same subject: a release and its mirror on one receipt would add a
credit and a debit to a line with a single direction. Only `debitPayout` and
`reversePayout` use the payout ref.

**`refund()` counts the release as money in.** `refund()` caps `refundable_uc` at what
the wallet put in less what it took out, summed over `ledger_entries.kind`
(`src/ledger/refund.ts`, guarded by `refundable-bound.test.ts`). A release is kind
`adjustment`, which counted as nothing, while every host payout is kind `payout` and is
subtracted: once a host had been paid more than it ever deposited the bound was zero, and
the next refund of any size to that wallet would turn the host's own deposits into granted
credit — the confiscation that test exists to prevent. So the sum adds a release (`kind
'adjustment'`, `direction 'credit_user'`, `ref_type 'adjustment'`, `ref_id` a host payout
request) like a deposit, and subtracts its mirror (the same with `debit_user` and a
`hpx_` subject).

**Payout** (`debitPayout`, unchanged: §4.2's **Payout**, key `payout:<payout_id>`, network
fee `0` under D-6):

```
user_balance      / wal_host        +50,000,000
payouts_clearing  / USDG            −50,000,000    what leaves
```

Net of the transaction: the payable is 50,000,000 lower, `payouts_clearing` holds the
transfer in flight, the host's balance is where it was. The `payouts` row is
`method 'operator'`, `amount_uc 50,000,000`, `network_fee_uc 0`, `net_uc 50,000,000`,
`asset_amount '50000000'` at `asset_decimals 6` and `rate_uc_per_whole_unit 1,000,000`,
`destination_address` the wallet's own address, `state 'requested'`.

The operator then sends 50 `USDG` from the treasury by hand and records the transaction
once it is 12 blocks deep, the depth every deposit waits for. The recording step reads the
chain (read-only, as `src/chain/rpc.ts` already does) and refuses unless it finds a `USDG`
transfer log **from the treasury address, to `destination_address`, of exactly
`asset_amount`**, on the settlement chain, at that depth, **in a block after
`approved_block`**, the head read just before the approval was written (a transfer sent
before the approval is not this payout, and one sent after it cannot be in a block that
was already mined), not already recorded against another payout (`payouts_transfer`,
§13). "After" is counted in blocks only: the first build also compared the block's time
with the approval's, which came from the clock of whatever machine ran the operator's
command line, and a clock a few minutes fast hid the real transfer from both recording and
withdrawal — so the host could be paid twice. It then writes
`tx_hash`, `log_index`, `block_number` and `confirmations`, moves the payout to
`confirmed` and emits `payout.settled`, as an automatic payout would. **Nothing is
recorded as paid that the chain does not show.** The approval records the chain's head
(`approved_block`) so every later scan has a starting point.

If the send fails or the operator withdraws the approval, `reversePayout` (existing) and
the mirror of the release (`reverseOf`, key `host-release-reversal:<request_id>`, on its
own `hpx_` subject) are written in one transaction: `payouts_clearing` nets to zero, the
payable is restored, the host's balance is untouched, `revenue` never moved. Two rules
make a withdrawal safe against a transfer the operator did send:

- **A withdrawal is refused until a chain scan from `approved_block` to the head finds no
  transfer from the treasury to the destination that no payout has recorded — of any
  amount**, not only of the payout's. Otherwise an operator who broadcast by hand, saw the
  wallet time out and withdrew would restore the payable, the host would ask again, and
  the host would be paid twice once the first transfer landed; and a transfer of the wrong
  amount is money that left all the same, which a person has to look at before anything is
  restored.
- **A withdrawn payout stays matchable.** If a matching transfer appears later, recording
  it against the withdrawn request re-posts the release and the payout (new keys, a new
  `payouts` row, confirmed with that transfer) and opens a `payment_anomaly` incident, so
  the books show the money that left.

**Why a sixth shape.** `spec/ledger.md` §4.2 says there are five and no sixth. Every shape
there settles a user's balance; none settles a supplier, because every supplier until now
has been paid off-ledger, by invoice, and `provider_payable` has only ever accumulated.
A host is the first supplier paid in `USDG` through the platform, so the first entry that
**debits** `provider_payable` is new by necessity. *Release* is that entry, and it is the
**Deposit** shape with `provider_payable` where `deposits_clearing` stands. Routing the
payout through the host's balance, rather than posting `provider_payable` straight against
`payouts_clearing`, keeps every `ledger_entries` row about a wallet's balance, as the table
is shaped: it needs **no new kind, direction, reference type or receipt kind**, reuses
`debitPayout`, `reversePayout`, the `payouts` table, its sanctions refusals and its
transfer-basis receipt (`net_uc == amount_uc − network_fee_uc`, checked by the verifier), and
lets the host check their payout line against the hourly seal like any customer. I6 is
untouched because it is stated over `user_balance` postings, which net to zero here. The
chart of accounts gains nothing. This is the amendment §4.2 needs, in the same form §13 of
that document used for the booking market's deferred account.

### 12.5 What can be paid, from the ledger

```sql
WITH p AS (
  SELECT lp.amount_uc, lp.occurred_at, e.ref_type, j.ended_at
    FROM ledger_postings lp
    JOIN ledger_entries e ON e.id = lp.entry_id
    LEFT JOIN host_jobs j ON e.ref_type = 'instance' AND j.instance_id = e.ref_id
   WHERE lp.account = 'provider_payable' AND lp.account_ref = :payee
)
SELECT
  -COALESCE(SUM(amount_uc), 0)                                    AS owed_uc,
  -COALESCE(SUM(amount_uc) FILTER (WHERE amount_uc < 0
     AND ref_type = 'instance' AND (                               -- a rental's accrual
        occurred_at >= :now - interval '7 days'                    -- young accrual
     OR ended_at IS NULL                                           -- rental still running
     OR ended_at >= :now - interval '96 hours'                     -- dispute window open
  )), 0)                                                           AS maturing_uc,
  (SELECT COALESCE(SUM(held_uc), 0) FROM host_disputes
    WHERE host_id = :host AND state = 'open')                      AS held_uc,
  (SELECT COALESCE(SUM(amount_uc), 0) FROM host_payout_requests
    WHERE host_id = :host AND state = 'requested'
      AND id <> :approving_request)                                AS requested_uc
FROM p;
-- payable_uc = max(0, owed_uc − maturing_uc − held_uc − requested_uc)
```

An accrual matures at the **later** of 7 days after it was written and 96 hours after its
rental ended (D-6), found through the charge's own subject: the posting's entry has
`ref_type 'instance'`, and the instance's rental job says when it ended. Earnings on a
running rental are always maturing. A reversal or a release counts against the host at
once, because a debit is never held back. **Only a rental's accrual matures**: the mirror
of a withdrawn release is a credit too, and it is payable again at once, because what it
returns had matured before it was released — without the `ref_type` filter it would have
no rental to end and would mature never. A disputed rental recent enough to be still
maturing is subtracted twice until the dispute is decided: the error is a host waiting a
little longer, never a payout of money that may have to come back.

`:approving_request` is the request being decided, so approval does not count it against
itself: with one open request per host, `requested_uc` is zero at that point. At request
time it is null and every open request counts. The query was run against a real database
with the tables in §13. Approval recomputes it inside the approval transaction, after
locking the host's balance row and then its `hosts` row (`spec/ledger.md` §5.1's lock
order: balances first), and refuses `host_payout_exceeds_payable` if the request no longer
fits.

### 12.6 New invariants, and the reconciliation that checks them

Added to `spec/ledger.md` §11 and `scripts/reconcile.sql`; each returns one row per
divergence, repairs nothing, and opens a `ledger_divergence` incident like the rest.

| # | Invariant | Check |
|---|---|---|
| I15 | A host's share of a charge never exceeds the charge. | `provider_cost_entries.cost_uc <= ledger_entries.amount_uc` for every entry whose provider is a host payee. |
| I16 | A rental's accrued share is exactly the share of its deposit-funded charge. | Per rental job: Σ cost of its charge entries `= (earning_base_uc × share_bps + 9_999) / 10_000`. |
| I17 | No community second is billed that the platform did not confirm. | For every rental job, the instance's `metered_seconds` and every tick's `cumulative_seconds` ≤ `floor((last_good_at − answered_at − unconfirmed_ms) / 1000)`, and so ≤ `meteredSeconds(answered_at, last_good_at)`; zero when `last_good_at` is null. A tick's `through_at` is the real instant and is not compared. |
| I18 | Every operator payout is one release and one payout debit of equal amount, and every release has its payout. | Join `host_payout_requests` to its release by `ref_id` (the request id) and to its payout by `payout_id`; the payout's debit by its own `ref`. A withdrawn request also has the mirror and the reversal, equal and opposite. |
| — | Hosts who owe WATT money (negative payable) | Reported, `low` severity, not a divergence. |

### 12.7 Forfeiture has no entry of its own

The host terms (§16, clause 3) end a dishonest host's hosting and say it is paid nothing
further. There is no ledger shape for "forfeit": `provider_payable` is only ever debited
by a release or a dispute reversal, and every `ledger_entries` row needs a wallet. So
forfeiture is two things the ledger already has. **The affected rentals are refunded
through upheld disputes** (§12.3), which reverses the host's share of exactly what was
refunded; and **payouts to a closed host are refused**. Whatever payable remains stays on
the books as a recorded liability to that host, visible in the reconciliation, rather
than being made to disappear by an entry nothing else would use.

---

## 13. Data model

Applied to a throwaway PostgreSQL 16 database on top of `0001` and `0002`, and exercised
with the rows the load-bearing constraints must refuse: a second occupant of a GPU or a
port, a meter cap before its container started, a GPU released while its job was not
terminal, a rental with no instance, a token bound twice, an edited reliability event, an
operator payout with no approver, one transfer recorded twice, a second open payout
request, an approval with no payout, a rejected dispute that moved money, a private
address. Each was refused; the release and payout entries of §12.4 and the payable query of
§12.5 were accepted and gave the figures expected. It becomes a new section of
`spec/data-model.md` and one numbered migration (§13.3).

### 13.1 New tables

```sql
CREATE TABLE hosts (
  id                text           PRIMARY KEY,
  wallet_id         text           NOT NULL REFERENCES wallets(id),
  payee_provider_id text           NOT NULL REFERENCES providers(id),
  state             text           NOT NULL DEFAULT 'active',
  terms_version     varchar(32)    NOT NULL,
  terms_accepted_at timestamptz(3) NOT NULL,
  suspended_at      timestamptz(3),
  suspended_reason  text,
  closed_at         timestamptz(3),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  updated_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hosts_state_vals CHECK (state IN ('active','suspended','closed')),
  CONSTRAINT hosts_suspended_has_reason CHECK (state <> 'suspended'
    OR (suspended_at IS NOT NULL AND suspended_reason IS NOT NULL)),
  CONSTRAINT hosts_closed_has_time CHECK (state <> 'closed' OR closed_at IS NOT NULL)
);
CREATE UNIQUE INDEX hosts_wallet ON hosts (wallet_id);
CREATE UNIQUE INDEX hosts_payee ON hosts (payee_provider_id);

CREATE TABLE host_machines (
  id                text           PRIMARY KEY,
  host_id           text           NOT NULL REFERENCES hosts(id),
  label             varchar(64)    NOT NULL,
  state             text           NOT NULL DEFAULT 'verifying',
  public_ipv4       inet           NOT NULL,
  ssh_port_first    integer        NOT NULL,
  ssh_port_last     integer        NOT NULL,
  agent_version     varchar(32)    NOT NULL,
  boot_id           varchar(64)    NOT NULL,
  kernel_version    varchar(64)    NOT NULL,
  driver_version    varchar(32)    NOT NULL,
  cuda_version      varchar(16)    NOT NULL,
  engine_version    varchar(32)    NOT NULL,
  gpu_toolkit_version varchar(32)  NOT NULL,
  storage_quota     boolean        NOT NULL,
  live_restore      boolean        NOT NULL,
  userns_remap      boolean        NOT NULL,
  prior_boot_id     varchar(64),                  -- the boot it replaced; seen again = two agents
  vcpus             integer        NOT NULL,
  ram_gb            integer        NOT NULL,
  disk_free_gb      integer        NOT NULL,
  reserve_vcpus     integer        NOT NULL,
  reserve_ram_gb    integer        NOT NULL,
  images_present    jsonb          NOT NULL DEFAULT '[]',
  last_seq          bigint         NOT NULL DEFAULT 0,
  jobs_version      bigint         NOT NULL DEFAULT 0,
  last_heartbeat_at timestamptz(3),
  online_at         timestamptz(3),               -- when it last came online
  verified_at       timestamptz(3),
  draining_at       timestamptz(3),
  offline_at        timestamptz(3),
  registered_at     timestamptz(3) NOT NULL,
  retired_at        timestamptz(3),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  updated_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hm_state_vals CHECK (state IN ('verifying','online','offline','suspended','retired')),
  CONSTRAINT hm_ipv4 CHECK (family(public_ipv4) = 4 AND masklen(public_ipv4) = 32),
  -- a public address, in the schema: no code path can list a machine on a private one
  CONSTRAINT hm_ipv4_public CHECK (NOT (
       public_ipv4 << inet '0.0.0.0/8'       OR public_ipv4 << inet '10.0.0.0/8'
    OR public_ipv4 << inet '100.64.0.0/10'   OR public_ipv4 << inet '127.0.0.0/8'
    OR public_ipv4 << inet '169.254.0.0/16'  OR public_ipv4 << inet '172.16.0.0/12'
    OR public_ipv4 << inet '192.0.0.0/24'    OR public_ipv4 << inet '192.0.2.0/24'
    OR public_ipv4 << inet '192.168.0.0/16'  OR public_ipv4 << inet '198.18.0.0/15'
    OR public_ipv4 << inet '198.51.100.0/24' OR public_ipv4 << inet '203.0.113.0/24'
    OR public_ipv4 << inet '224.0.0.0/4'     OR public_ipv4 << inet '240.0.0.0/4')),
  CONSTRAINT hm_port_range CHECK (ssh_port_first >= 1024 AND ssh_port_last <= 65535
    AND ssh_port_last >= ssh_port_first),
  CONSTRAINT hm_sizes CHECK (vcpus > 0 AND ram_gb > 0 AND disk_free_gb >= 0
    AND reserve_vcpus >= 0 AND reserve_ram_gb >= 0),
  CONSTRAINT hm_seq_nonneg CHECK (last_seq >= 0 AND jobs_version >= 0),
  CONSTRAINT hm_images_is_array CHECK (jsonb_typeof(images_present) = 'array'),
  CONSTRAINT hm_retired_has_time CHECK (state <> 'retired' OR retired_at IS NOT NULL)
);
CREATE UNIQUE INDEX host_machines_ipv4 ON host_machines (public_ipv4) WHERE state <> 'retired';
CREATE INDEX host_machines_host ON host_machines (host_id);
CREATE INDEX host_machines_online ON host_machines (last_heartbeat_at) WHERE state = 'online';

CREATE TABLE host_tokens (
  id                    text           PRIMARY KEY,
  host_id               text           NOT NULL REFERENCES hosts(id),
  label                 varchar(64)    NOT NULL,
  token_prefix          varchar(16)    NOT NULL,
  token_digest          char(64)       NOT NULL,
  machine_id            text           REFERENCES host_machines(id),
  bound_at              timestamptz(3),
  rotates_token_id      text           REFERENCES host_tokens(id),   -- §14 rotation
  created_by_session_id text           REFERENCES sessions(id),
  last_used_at          timestamptz(3),
  revoked_at            timestamptz(3),
  revoked_reason        text,
  created_at            timestamptz(3) NOT NULL DEFAULT now(),
  updated_at            timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT host_tokens_prefix_fmt CHECK (token_prefix LIKE 'wh\_%'),
  CONSTRAINT host_tokens_digest_fmt CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT host_tokens_bound_together CHECK ((machine_id IS NULL) = (bound_at IS NULL)),
  CONSTRAINT host_tokens_revoked_has_reason CHECK (revoked_at IS NULL OR revoked_reason IS NOT NULL)
);
CREATE UNIQUE INDEX host_tokens_digest ON host_tokens (token_digest);
-- A rotation stays unbound until its first use, which binds it and revokes the token it
-- rotates in one transaction, so this index never sees two live tokens on one machine.
CREATE UNIQUE INDEX host_tokens_one_live_per_machine ON host_tokens (machine_id)
  WHERE machine_id IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX host_tokens_one_pending_rotation ON host_tokens (rotates_token_id)
  WHERE rotates_token_id IS NOT NULL AND machine_id IS NULL AND revoked_at IS NULL;
CREATE INDEX host_tokens_host ON host_tokens (host_id) WHERE revoked_at IS NULL;

CREATE TABLE host_gpu_models (
  id               text           PRIMARY KEY,
  model_name       varchar(96)    NOT NULL,     -- exactly as the driver reports it
  machine_class_id text           NOT NULL REFERENCES machine_classes(id),
  min_memory_bytes bigint         NOT NULL,
  bench_max_ms     bigint         NOT NULL,     -- the reference workload's ceiling, timed outside
  enabled          boolean        NOT NULL DEFAULT true,
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hgm_memory_positive CHECK (min_memory_bytes > 0),
  CONSTRAINT hgm_bench_positive CHECK (bench_max_ms > 0)
);
CREATE UNIQUE INDEX host_gpu_models_name ON host_gpu_models (model_name);

CREATE TABLE host_gpus (
  id               text           PRIMARY KEY,
  machine_id       text           NOT NULL REFERENCES host_machines(id),
  gpu_index        integer        NOT NULL,
  gpu_uuid         varchar(64)    NOT NULL,
  model_id         text           NOT NULL REFERENCES host_gpu_models(id),
  machine_class_id text           NOT NULL REFERENCES machine_classes(id),
  memory_bytes     bigint         NOT NULL,
  pci_bus_id       varchar(32)    NOT NULL,
  state            text           NOT NULL DEFAULT 'unverified',
  verified_at      timestamptz(3),
  unhealthy_reason text,
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hg_state_vals CHECK (state IN ('unverified','ready','unhealthy','retired')),
  CONSTRAINT hg_index_nonneg CHECK (gpu_index >= 0),
  CONSTRAINT hg_memory_positive CHECK (memory_bytes > 0),
  CONSTRAINT hg_ready_was_verified CHECK (state <> 'ready' OR verified_at IS NOT NULL),
  CONSTRAINT hg_unhealthy_has_reason CHECK (state <> 'unhealthy' OR unhealthy_reason IS NOT NULL)
);
CREATE UNIQUE INDEX host_gpus_uuid ON host_gpus (gpu_uuid) WHERE state <> 'retired';
CREATE UNIQUE INDEX host_gpus_slot ON host_gpus (machine_id, gpu_index) WHERE state <> 'retired';
CREATE INDEX host_gpus_ready ON host_gpus (machine_class_id) WHERE state = 'ready';

CREATE TABLE host_jobs (
  id                   text           PRIMARY KEY,
  kind                 text           NOT NULL,
  instance_id          text           REFERENCES instances(id),
  host_id              text           NOT NULL REFERENCES hosts(id),
  machine_id           text           NOT NULL REFERENCES host_machines(id),
  gpu_id               text           NOT NULL REFERENCES host_gpus(id),
  state                text           NOT NULL DEFAULT 'assigned',
  desired_state        text           NOT NULL DEFAULT 'running',
  share_bps            integer,
  ssh_port             integer        NOT NULL,
  image_ref            varchar(255)   NOT NULL,
  public_keys          text           NOT NULL,
  vcpus                integer        NOT NULL,
  ram_gb               integer        NOT NULL,
  disk_gb              integer        NOT NULL,
  check_nonce          char(32)       NOT NULL,
  container_id         varchar(128),
  earning_base_uc      bigint         NOT NULL DEFAULT 0,
  probe_failures_count bigint         NOT NULL DEFAULT 0,
  unconfirmed_ms       bigint         NOT NULL DEFAULT 0,   -- §11.1: gaps never billed
  assigned_at          timestamptz(3) NOT NULL,
  accept_by            timestamptz(3) NOT NULL,
  running_by           timestamptz(3) NOT NULL,
  accepted_at          timestamptz(3),
  started_at           timestamptz(3),
  probe_ok_at          timestamptz(3),
  last_probe_at        timestamptz(3),
  last_bad_at          timestamptz(3),                       -- last not-good observation
  last_good_at         timestamptz(3),
  stop_ordered_at      timestamptz(3),
  ended_at             timestamptz(3),
  end_reason           text,
  removed_at           timestamptz(3),
  created_at           timestamptz(3) NOT NULL DEFAULT now(),
  updated_at           timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hj_kind_vals CHECK (kind IN ('rental','verification')),
  CONSTRAINT hj_rental_has_instance CHECK ((kind = 'rental') = (instance_id IS NOT NULL)),
  CONSTRAINT hj_rental_has_share CHECK ((kind = 'rental') = (share_bps IS NOT NULL)),
  CONSTRAINT hj_share_range CHECK (share_bps IS NULL OR (share_bps >= 0 AND share_bps <= 10000)),
  CONSTRAINT hj_state_vals CHECK (state IN
    ('assigned','accepted','starting','running','stopping','removed','failed','lost')),
  CONSTRAINT hj_desired_vals CHECK (desired_state IN ('running','removed')),
  CONSTRAINT hj_port_range CHECK (ssh_port BETWEEN 1024 AND 65535),
  CONSTRAINT hj_sizes_positive CHECK (vcpus > 0 AND ram_gb > 0 AND disk_gb > 0),
  CONSTRAINT hj_counters_nonneg CHECK (earning_base_uc >= 0 AND probe_failures_count >= 0
    AND unconfirmed_ms >= 0),
  CONSTRAINT hj_nonce_fmt CHECK (check_nonce ~ '^[0-9a-f]{32}$'),
  -- the meter's cap never precedes the container it describes
  CONSTRAINT hj_good_after_start CHECK (last_good_at IS NULL
    OR (started_at IS NOT NULL AND last_good_at >= started_at)),
  -- a GPU and a port are released only by a state that says the container is gone
  CONSTRAINT hj_removed_is_terminal CHECK (removed_at IS NULL OR state IN ('removed','failed','lost')),
  CONSTRAINT hj_ended_has_reason CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  -- 'instance_stopped': the lifecycle stopped it, and instances.stop_reason says why
  CONSTRAINT hj_end_reason_vals CHECK (end_reason IS NULL OR end_reason IN
    ('instance_stopped','host_lost','probe_failed','container_exited','accept_timeout',
     'start_timeout','check_failed','start_failed','verification_done',
     'unconfirmed','gpu_fault'))
);
CREATE UNIQUE INDEX host_jobs_instance ON host_jobs (instance_id) WHERE instance_id IS NOT NULL;
CREATE UNIQUE INDEX host_jobs_gpu_occupied ON host_jobs (gpu_id) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX host_jobs_port_occupied ON host_jobs (machine_id, ssh_port) WHERE removed_at IS NULL;
CREATE INDEX host_jobs_open ON host_jobs (machine_id) WHERE removed_at IS NULL;

CREATE TABLE host_checks (
  id           text           PRIMARY KEY,
  machine_id   text           NOT NULL REFERENCES host_machines(id),
  gpu_id       text           NOT NULL REFERENCES host_gpus(id),
  job_id       text           NOT NULL REFERENCES host_jobs(id),
  kind         text           NOT NULL,
  nonce        char(32)       NOT NULL,
  state        text           NOT NULL DEFAULT 'pending',
  bench_ms     bigint,
  results      jsonb,
  failure_code text,
  issued_at    timestamptz(3) NOT NULL,
  completed_at timestamptz(3),
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  updated_at   timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hck_kind_vals CHECK (kind IN ('full','pre_rental')),
  CONSTRAINT hck_state_vals CHECK (state IN ('pending','passed','failed','expired')),
  CONSTRAINT hck_nonce_fmt CHECK (nonce ~ '^[0-9a-f]{32}$'),
  CONSTRAINT hck_bench_nonneg CHECK (bench_ms IS NULL OR bench_ms >= 0),
  CONSTRAINT hck_failed_has_code CHECK (state <> 'failed' OR failure_code IS NOT NULL),
  CONSTRAINT hck_done_has_time CHECK ((state = 'pending') = (completed_at IS NULL))
);
CREATE INDEX host_checks_gpu ON host_checks (gpu_id, issued_at DESC);
CREATE UNIQUE INDEX host_checks_job ON host_checks (job_id, kind);

CREATE TABLE host_events (
  id          text           PRIMARY KEY,
  host_id     text           NOT NULL REFERENCES hosts(id),
  machine_id  text           REFERENCES host_machines(id),
  gpu_id      text           REFERENCES host_gpus(id),
  job_id      text           REFERENCES host_jobs(id),
  kind        text           NOT NULL,
  detail      jsonb          NOT NULL DEFAULT '{}',
  occurred_at timestamptz(3) NOT NULL,
  created_at  timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hev_kind_vals CHECK (kind IN
    ('machine_registered','machine_online','machine_offline','machine_drained','machine_retired',
     'check_passed','check_failed','rental_started','rental_completed','rental_dropped',
     'rental_start_failed','removal_unconfirmed','probe_failed','token_conflict',
     'host_suspended','host_reinstated','dispute_opened','dispute_upheld','dispute_rejected')),
  CONSTRAINT hev_detail_is_object CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX host_events_machine ON host_events (machine_id, occurred_at DESC);
CREATE INDEX host_events_host ON host_events (host_id, occurred_at DESC);

CREATE TABLE host_disputes (
  id            text           PRIMARY KEY,
  job_id        text           NOT NULL REFERENCES host_jobs(id),
  instance_id   text           NOT NULL REFERENCES instances(id),
  wallet_id     text           NOT NULL REFERENCES wallets(id),
  host_id       text           NOT NULL REFERENCES hosts(id),
  reason        text           NOT NULL,
  state         text           NOT NULL DEFAULT 'open',
  held_uc       bigint         NOT NULL,
  refunded_uc   bigint         NOT NULL DEFAULT 0,
  reversed_uc   bigint         NOT NULL DEFAULT 0,
  opened_by     text           NOT NULL,
  decided_by    text,
  decision_note varchar(500),
  opened_at     timestamptz(3) NOT NULL,
  decided_at    timestamptz(3),
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hdp_reason_vals CHECK (reason IN
    ('could_not_connect','not_as_described','interrupted','interference','other')),
  CONSTRAINT hdp_state_vals CHECK (state IN ('open','upheld','rejected')),
  CONSTRAINT hdp_amounts_nonneg CHECK (held_uc >= 0 AND refunded_uc >= 0 AND reversed_uc >= 0),
  CONSTRAINT hdp_reversed_le_held CHECK (reversed_uc <= held_uc),
  CONSTRAINT hdp_open_is_undecided CHECK ((state = 'open') = (decided_at IS NULL)),
  CONSTRAINT hdp_rejected_moves_nothing CHECK (state <> 'rejected' OR (refunded_uc = 0 AND reversed_uc = 0))
);
CREATE UNIQUE INDEX host_disputes_one_open ON host_disputes (job_id) WHERE state = 'open';
CREATE INDEX host_disputes_host ON host_disputes (host_id) WHERE state = 'open';

CREATE TABLE host_payout_requests (
  id            text           PRIMARY KEY,
  host_id       text           NOT NULL REFERENCES hosts(id),
  amount_uc     bigint         NOT NULL,
  state         text           NOT NULL DEFAULT 'requested',
  payout_id     text           REFERENCES payouts(id),
  approved_block bigint,                       -- the chain head at approval: scans start here
  requested_at  timestamptz(3) NOT NULL,
  decided_at    timestamptz(3),
  decided_by    text,
  decision_note varchar(500),
  withdrawn_at  timestamptz(3),
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hpr_amount_positive CHECK (amount_uc > 0),
  CONSTRAINT hpr_state_vals CHECK (state IN
    ('requested','approved','paid','withdrawn','rejected','cancelled')),
  CONSTRAINT hpr_approved_has_payout CHECK
    ((state IN ('approved','paid','withdrawn')) = (payout_id IS NOT NULL)),
  CONSTRAINT hpr_approved_has_block CHECK (payout_id IS NULL OR approved_block IS NOT NULL),
  CONSTRAINT hpr_withdrawn_has_time CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CONSTRAINT hpr_open_is_undecided CHECK ((state = 'requested') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX host_payout_requests_one_open ON host_payout_requests (host_id)
  WHERE state IN ('requested','approved');
CREATE UNIQUE INDEX host_payout_requests_payout ON host_payout_requests (payout_id) WHERE payout_id IS NOT NULL;

-- D-10: the notice in §16, acknowledged once per wallet, with the version read.
CREATE TABLE community_acknowledgements (
  wallet_id       text           PRIMARY KEY REFERENCES wallets(id),
  notice_version  varchar(32)    NOT NULL,
  acknowledged_at timestamptz(3) NOT NULL,
  created_at      timestamptz(3) NOT NULL DEFAULT now()
);

-- D-20 and D-21: who may host, and in phase 1 who may rent from a host.
CREATE TABLE community_allowlist (
  id         text           PRIMARY KEY,
  role       text           NOT NULL,
  address    char(42)       NOT NULL,
  note       varchar(200),
  added_by   text           NOT NULL,
  added_at   timestamptz(3) NOT NULL,
  removed_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT cal_role_vals CHECK (role IN ('host','customer')),
  CONSTRAINT cal_address_fmt CHECK (address ~ '^0x[0-9a-f]{40}$')
);
CREATE UNIQUE INDEX community_allowlist_live ON community_allowlist (role, address)
  WHERE removed_at IS NULL;
```

An approved request stays open until it is `paid` (its transfer recorded) or `withdrawn`,
so a host cannot ask again while a transfer may be in flight.

Two rules the schema enforces with triggers, because a `CHECK` cannot see the old row:

- `host_events` is **append-only** (`BEFORE UPDATE OR DELETE` raises), for the reason the
  ledger is: the reliability record is evidence, and a correction is a new row.
- `host_tokens.machine_id` is **bound once**, and `token_digest` and `host_id` never change
  (`BEFORE UPDATE` raises).

What the constraints carry, so nobody relaxes one without knowing: `host_jobs_gpu_occupied`
and `host_jobs_port_occupied` are "one container per GPU and per port" under any race;
`hj_good_after_start` is the meter cap's sanity; `hj_removed_is_terminal` stops a GPU being
freed while its container may still run; `hosts_wallet` is one host per wallet;
`host_machines_ipv4` is one machine per address (D-7); `hdp_rejected_moves_nothing` is "a
rejected dispute moves no money".

### 13.2 Changes to existing tables

Neither is a ledger table, so `spec/data-model.md` §11.2's "never on a ledger table" is
not engaged.

```sql
ALTER TABLE payouts ADD COLUMN method text NOT NULL DEFAULT 'treasury';
ALTER TABLE payouts ADD COLUMN log_index integer;
ALTER TABLE payouts ADD COLUMN approved_by text;
ALTER TABLE payouts ADD CONSTRAINT pay_method_vals CHECK (method IN ('treasury','operator'));
ALTER TABLE payouts ADD CONSTRAINT pay_operator_has_approver
  CHECK (method <> 'operator' OR approved_by IS NOT NULL);
-- one on-chain transfer settles one payout, however many times somebody records it
CREATE UNIQUE INDEX payouts_transfer ON payouts (chain_id, tx_hash, log_index)
  WHERE tx_hash IS NOT NULL AND log_index IS NOT NULL;

ALTER TABLE incidents DROP CONSTRAINT inc_kind_vals;
ALTER TABLE incidents ADD CONSTRAINT inc_kind_vals CHECK (kind IN
  ('content_rejected','mining_detected','scanning_detected','rate_abuse',
   'sanctions_hit','payment_anomaly','ledger_divergence','host_anomaly'));
```

`method` separates a payout the operator sends from one the treasury signer will, so a
future automatic sender never picks up a row a person is about to send. Rows, not DDL: the
`community` provider (`slug 'community'`, `kind 'compute'`, `settlement 'on_chain'`), one
community offer per class, and the operator's `host_gpu_models`.

`ledger_entries`, `ledger_postings`, `provider_cost_entries` and `receipts` **do not
change**. That was the test §12.4's shape had to pass.

### 13.3 Naming and migration

- `spec/data-model.md` §1.3's integer list gains `_bps` (basis points) and `_per_mille`,
  and `isQuantityField` learns both: `share_bps` reaches responses and `jsonb`, and
  `utilization_per_mille` arrives in a request. Ports, GPU indexes and `cgroup_version` are
  identifiers, validated as integers by the operation's schema.
- `0001` is applied and checksummed in production, so these tables reach the database as
  **`0003_community_hosts.sql`**, on this branch. The paused unmatched-deposits branch
  also took `0003`; `loadMigrations` refuses a gap, so leaving the number open would mean
  this branch could not boot. Decided: this branch takes `0003`, and the paused branch
  renumbers to the next free number when it resumes.
- **The tagged-block convention is ported here, in phase 0**, from the paused branch: a
  block in `spec/data-model.md` fenced `sql migration=0003` is left out of the generated
  `0001` by `scripts/check-schema.ts --migration` (so `0001` stays byte for byte what
  production applied) and put in by `--print` and the default check (so the document still
  describes and applies the whole schema). `check-schema` also accepts `ALTER TABLE` in a
  tagged block, applied after the three create passes, which is where §13.2's changes to
  `payouts` and `incidents` go. `src/db/schema.test.ts` applies `0001` plus every later
  migration to one database and the document to another and compares the catalogs; its
  fixed table, foreign-key and migration counts move with this migration.
- **The two triggers live in `0003_community_hosts.sql`**, as `0002`'s do: the generator
  emits tables and indexes only, the document states the rules in prose, and
  `schema.test.ts`'s list of chain-only triggers names them.

---

## 14. API additions

All additive: no existing field, code, operation or behaviour changes meaning. Each lands in
`spec/openapi.yaml` with examples wherever a body has cross-field arithmetic (the earnings
statement) or a credential shape (the token), and `npm run lint:spec` and the conformance
suite must pass with them.

**Security scheme** `hostTokenAuth`: bearer, format `WATT-Host-Token`, `wh_…`. Accepted by
the four agent operations and nothing else.

**Customer**

| Operation | Change |
|---|---|
| `GET /v1/machines`, `GET /v1/machines/{slug}` | `community_available` (boolean), `community_available_count` (integer), `community_availability_observed_at` |
| `POST /v1/instances` | optional `hosting: supplier \| community`, default `supplier`; optional `community_notice_version`, the version of §16's notice the customer acknowledged, required on a wallet's first community rental (D-10) |
| `Instance` | `hosting` |

**Host** — `sessionAuth` only: these manage a credential and a money destination, which
`spec/data-model.md` §2.4 keeps out of an API key's reach.

| Operation | Idempotency-Key | Notes |
|---|---|---|
| `POST /v1/host` | required | `{ "terms_version" }`. Live sanctions screen. `201 Host`. |
| `GET /v1/host` | — | Profile, machine count, earnings summary. `404 not_found` if the wallet is not a host. |
| `POST /v1/host/tokens` | required | `{ "label" }` → `201` with the plaintext `token` once; a replay never returns it again, as `POST /v1/keys`. |
| `GET /v1/host/tokens` | — | Prefixes, labels, bound machine, last used. |
| `DELETE /v1/host/tokens/{token_id}` | exempt (idempotent, `204`) | Revokes. The bound machine goes offline at once; its rentals end at their last good heartbeat. |
| `POST /v1/host/machines/{machine_id}/token` | required | Rotation: a new token with `rotates_token_id` the machine's live token. It stays unbound until its first use, which binds it to the machine and revokes the old token in one transaction, so `host_tokens_one_live_per_machine` never sees two live tokens on one machine. |
| `GET /v1/host/machines`, `GET /v1/host/machines/{machine_id}` | — | State, GPUs and their checks, reliability (completion rate, uptime, events). |
| `POST /v1/host/machines/{machine_id}/drain`, `…/resume` | exempt (idempotent) | No new rentals / rentals again. |
| `DELETE /v1/host/machines/{machine_id}` | exempt (idempotent, `204`) | Retire. `409 host_machine_busy` while any job may still have a container. |
| `GET /v1/host/earnings` | — | `owed_uc`, `maturing_uc`, `held_uc`, `requested_uc`, `payable_uc`, `paid_uc`, and per rental: class, start, end, billed seconds, customer charged, host share, matured or not. Never the customer's identity. |
| `POST /v1/host/payout-requests` | required | `{ "amount_uc" }` → `201`. Refusals below. |
| `GET /v1/host/payout-requests` | — | With the payout and its receipt once approved. |

**Agent** — `hostTokenAuth`: §7.3–§7.6. Exempt from `Idempotency-Key` by the `seq` rule
(§7.1); the exemption table in `spec/errors.md` §5 gains them with that reason, and the
conformance suite's exact set changes with it.

**Error codes** for `spec/errors.md`, every one with ledger effect `none`:

| Code | HTTP | `details` |
|---|---|---|
| `host_token_invalid` | 401 | null |
| `host_token_revoked` | 403 | `{ "revoked_at" }` |
| `host_suspended` | 403 | `{ "reason", "contact": "contact@watt.locker" }` |
| `host_machine_unregistered` | 409 | null |
| `host_agent_outdated` | 409 | `{ "agent_version", "min_agent_version" }` |
| `host_requirements_unmet` | 422 | `{ "unmet": [ { "requirement", "found", "required" } ] }` |
| `host_machine_busy` | 409 | `{ "job_count" }` |
| `host_payout_below_minimum` | 422 | `{ "minimum_uc", "requested_uc" }` |
| `host_payout_exceeds_payable` | 422 | `{ "payable_uc", "maturing_uc", "held_uc", "requested_uc" }` |
| `host_payout_in_flight` | 409 | `{ "payout_request_id" }` |
| `host_seq_stale` | 409 | `{ "last_seq" }` — §7.1: resynchronise from it |
| `promotional_credit_not_accepted` | 402 | `{ "granted_uc" }` — about money, so 402 (`spec/errors.md` §11) |
| `community_notice_required` | 422 | `{ "notice_version" }` — D-10: a wallet's first community rental names the notice it acknowledged |

`details.credentials` (`spec/errors.md` §3) gains the value `host_token`.

**Events**: none. Nothing outside this module needs to hear from it: it calls
`stopInstance`, `charge()` and `refund()` directly, and the existing `instance.answered`,
`meter.stopped`, `ledger.charged` and `payout.settled` already describe everything a
customer, the books or the sealer care about.

---

## 15. Isolation: what can and cannot be guaranteed

### 15.1 Who can technically reach a community-hosted rental

| Who | Reach | How |
|---|---|---|
| **The host** | **Everything, at any time, during the rental and after.** | Root on the machine: entering the container, reading its filesystem on the host's disk, reading its memory and the GPU's, capturing its traffic, replacing any binary in it including `sshd`, physical access to the disks. |
| Anyone who controls the host's machine | The same as the host. | Malware, another administrator, a thief. |
| The customer | The container, as root, with their own key. | SSH to the host's address. |
| WATT | **No login.** There is no WATT key in a rental container. | WATT sees the host's address and port, what the agent reports (states and counts), and whether the SSH port answers. It can order the container stopped and removed; whether that happens is up to the host's agent. |
| Another customer on the same machine | Not by design. | Separate container, separate GPU, no shared network, separate disk quota, VRAM scrubbed between rentals. A kernel, driver or container-runtime vulnerability would break this. |
| The internet | The SSH port only, key authentication only. | Password login is off. |
| The host's network neighbours and ISP | The traffic's metadata. | Customer traffic leaves from the host's address. |

### 15.2 Guaranteed — for an unmodified agent on an honest host

Only the customer's keys open the container; it has one GPU, the class's limits, no host
files, no host network, no privileges beyond §8.1's list, no IPv6 at all, and cannot reach
the host's LAN, its own services or a cloud metadata address; a stop removes it; the GPU
memory the next customer can allocate is zeroed first. Every one of these is done by
software the host runs, so each holds only for an unmodified agent.

### 15.3 Not guaranteed, by anything WATT can build

- Anything against a dishonest or compromised host: confidentiality, integrity of results,
  deletion after the rental, that the GPU is the one claimed.
- That a container is a security boundary against a determined attacker: it is not a
  virtual machine, and the GPU driver is a large kernel interface a customer can reach.
- Availability: the host can turn the machine off.

A machine supplier's hosts have physical control of their machines too, so the site must
not imply that only community machines run on hardware somebody else controls. What is
different, and what the wording says, is who the host is: an individual WATT has screened
by wallet and checked by software, with no contract beyond the host terms.

---

## 16. Wording for the site and the terms

Published as written (D-19), after counsel has read it. No supplier, vendor or company is
named in any of it.

**Badge** on an offer, a machine and an instance: `Community hosted`

**One line under the badge** in the catalog:

> Runs on a computer owned by an individual host, not one WATT rents from a machine
> supplier. The host can see everything on it.

**The notice in the rent dialog**, with the acknowledgement below it:

> **This machine is community hosted.** It runs on a computer owned and controlled by an
> individual host who has installed WATT's software on it.
>
> The host has full control of that computer. While you use it, and afterwards, the host
> can technically read, copy or change anything on it: your files, your code, your data,
> what you type and the results you get. WATT cannot prevent that and cannot detect it.
>
> WATT checks from outside that the machine can be reached when it is listed.
> Software the host runs checks the machine before each rental; the host could alter it.
> WATT does not and cannot check what the host does with the machine.
>
> You connect straight to the host's internet address, so the host can see your IP address
> and the public key you connect with.
>
> Do not use a community-hosted machine for confidential work, personal data about other
> people, secrets you cannot change afterwards, or results that must not be tampered with.
>
> You pay the same rate as for any machine of this type. If the host's machine stops
> answering, your rental ends and you pay only up to the last moment WATT could confirm it
> was working.
>
> ☐ I understand that the host controls this machine and can see what I do on it.

**API and MCP description of `hosting: "community"`**:

> Places the machine on a GPU owned and controlled by an individual host. The host can read,
> copy or change anything on the machine and can see your IP address; WATT cannot prevent or
> detect it. Do not use it for confidential work. Billing stops at the last moment WATT
> could confirm the machine was working.

**Customer terms, new section "Community-hosted machines"**:

> 1. **What they are.** A community-hosted machine is a computer owned and operated by an
>    individual host, not by WATT and not by a machine supplier WATT rents from. It is
>    offered only when you ask for it.
> 2. **Who can reach it.** The host has full administrative and physical control of the
>    machine. The host can technically access, copy and alter anything on it, including your
>    files, memory, network traffic and results, during your rental and after it. Anyone who
>    gains control of the host's computer can do the same. WATT has no login on the machine.
> 3. **What WATT checks.** WATT checks from outside that the machine is reachable when it
>    is listed and periodically while it is listed. Software the host runs checks the
>    machine before each rental; the host could alter that software. WATT does not, and
>    cannot, verify who the host is beyond their wallet, where the machine is, or what the
>    host does with it.
> 4. **Your data.** When you stop the machine, WATT's software on the host's computer is
>    instructed to delete your container and to clear the GPU memory it can reach. WATT
>    cannot confirm that it did, or that the host kept no copy. Do not store on a
>    community-hosted machine anything you would not hand to a stranger.
> 5. **Your connection.** You connect directly to the host's internet address. The host can
>    see your IP address and the public SSH key you use. Use a separate key if you do not
>    want your rentals linked.
> 6. **Billing.** The rate is the published rate for the machine type, billed per second
>    from the moment the machine answers. You are billed only for seconds WATT confirmed
>    the machine was working: if it stops answering, the rental ends and you are billed up
>    to the last moment WATT confirmed it, and any stretch WATT could not confirm in between
>    is never billed. Promotional credit cannot be used on community-hosted machines.
> 7. **Problems.** If a community-hosted machine was not as described, could not be reached,
>    or was interfered with, tell us at contact@watt.locker within 72 hours of the rental
>    ending, with the machine's id. We will look at the record we keep of the machine and may
>    refund the rental.
> 8. **Acceptable use.** The acceptable-use rules for every rented machine apply. On a
>    community-hosted machine your traffic leaves from the host's address, so abuse harms
>    the host directly.

**Host terms**, the clauses a host accepts at `POST /v1/host` (`terms_version`):

> 1. **Eligibility.** You must control the wallet you sign in with, must not be a person or
>    in a place subject to sanctions, and must be entitled to rent out the machine and the
>    internet connection you list.
> 2. **What you run.** WATT's agent runs as the administrator of your computer. It starts
>    containers from one image, chosen by WATT, with the restrictions published in its
>    source, and nothing else. You can read that source before you install it.
> 3. **What you must not do.** You must not access, inspect, copy, alter or retain anything
>    inside a customer's container or its traffic; interfere with a rental; run anything
>    else on a listed GPU; or misstate your hardware. Doing any of these ends your hosting:
>    the rentals it affected are refunded to their customers out of your earnings on them,
>    and nothing further is paid out to you.
> 4. **Availability.** Keep a listed machine on and connected. Use "take offline" before
>    maintenance and wait for running rentals to end. A machine that drops rentals is
>    allocated fewer, and below a published threshold none.
> 5. **Earnings.** WATT sets the price. You earn 75% of what the customer is charged for each
>    second WATT bills on your GPU. You earn nothing for idle time, for checks, for any
>    time after your machine stopped answering WATT, or for **any time WATT itself could not
>    confirm your machine was serving, including while WATT's own checking was not
>    working**: that time is not billed to the customer either. WATT may change the share
>    for future rentals with notice; it never changes for a rental already running.
> 6. **Payouts.** Earnings on a rental can be paid out once it ended at least 96 hours ago
>    and at least 7 days after they were earned, on your request, in USDG to the wallet
>    you sign in with, for at least $20 at a time. Payouts are made by hand and reviewed.
>    The wallet is screened before every payout. Earnings on a rental under dispute are held
>    until it is decided; if a dispute is upheld, the earnings on the refunded part are
>    removed, from future earnings if they were already paid.
> 7. **Your network.** Customer traffic leaves from your internet address. Customers
>    connect straight to that address, so every customer learns it, and with it roughly
>    where your machine is. WATT's software blocks customer containers from your local
>    network and from sending mail, and WATT stops rentals it finds abusing the network,
>    but you are responsible for your agreement with your internet provider. Forward abuse
>    complaints to abuse@watt.locker with the time and the port.
> 8. **Your risk.** A customer is the administrator of a container on your computer. A
>    container is not a complete security boundary: keep your system and GPU driver
>    updated, and do not host on a computer that holds anything you are not prepared to
>    lose.
> 9. **Taxes.** Earnings are payments to you for a service. Reporting and paying tax on them
>    is your responsibility.
> 10. **Ending.** You can stop hosting at any time. WATT can suspend or end your hosting,
>     with a reason. Matured earnings not under dispute remain payable.

---

## 17. Host drops and disputes

### 17.1 How a rental ends, and what each end costs whom

"Confirmed seconds" below is §11.1's cap: `last_good_at` less every unconfirmed gap.

| End | Detected by | Job `end_reason` | Instance `stop_reason` | Customer billed | Reliability |
|---|---|---|---|---|---|
| Customer stops | API | `instance_stopped` | `user` | confirmed seconds up to the stop | neutral |
| Balance runs out | meter | `instance_stopped` | `balance_exhausted` | confirmed seconds up to the stop | neutral |
| Host silent for 60 s | lost detector | `host_lost` | `provider_dropped` | confirmed seconds | `rental_dropped`, counted when corroborated (D-18) |
| Rental unconfirmed for 60 s while its machine heartbeats | lost detector, per job | `unconfirmed` | `provider_dropped` | confirmed seconds | `rental_dropped`, counted when corroborated |
| SSH port dead for 3 probes | prober | `probe_failed` | `provider_dropped` | confirmed seconds (they stopped growing at the first failure) | `rental_dropped`, counted when corroborated |
| GPU hardware fault | heartbeat | `gpu_fault` | `provider_dropped` | confirmed seconds | `rental_dropped` |
| Container exited | heartbeat or event | `container_exited` | `provider_dropped` | confirmed seconds | neutral if the agent reports an out-of-memory kill or the container's own exit; `rental_dropped`, counted when corroborated, otherwise |
| Host drains | — | — | — | running rentals finish normally | neutral |
| Host revokes the token mid-rental | API | `host_lost` | `provider_dropped` | confirmed seconds | `rental_dropped` |
| Never started | deadlines | `accept_timeout`, `start_timeout`, `check_failed`, `start_failed` | instance `failed`, never answered | nothing | `rental_start_failed` |
| Abuse found | safety | `instance_stopped` | `terms_violation` | confirmed seconds up to the stop | neutral |
| Operator stops it | operator | `instance_stopped` | `operator` | confirmed seconds up to the stop | as the operator records |

Every row reaches `stopInstance` (or `giveUp`), so the meter, the hold and the receipts
behave exactly as for a supplier machine. **Every stop passes the real instant** — the
moment the customer pressed stop, or the moment the lost detector, the prober or the
heartbeat noticed — and the cap of §11.1 is what limits the billing; a stop instant moved
back to `last_good_at` could land in an hour whose receipt is already final, and the stop
would fail (§11.1). The stops for the detectors run from the stopper loop after the
detector's own transaction committed (§10.5). Retiring a machine is refused while it has a
rental (`host_machine_busy`), so it never ends one. `provider_dropped` for a container the
customer shut down from inside is imprecise, and the existing enumeration has nothing
better (open question 16).

A machine back after `host_lost` must send two good heartbeats and pass the pre-rental
check before its GPUs are allocated again; after more than an hour, a full check.

### 17.2 Disputes (D-17)

1. A customer writes to `contact@watt.locker` within 72 h of the rental ending.
2. The operator opens a `host_disputes` row with the operator CLI; `held_uc` is the host's
   share of that rental, now excluded from payable (§12.5).
3. The operator decides on the record: the job's events, the heartbeat and probe history,
   the checks, the reliability record, the customer's account. Agent-reported facts are
   weighed as the host's own testimony.
4. **Upheld**: the operator picks the window to refund; every charge entry in it is
   refunded with its host share reversed (§12.3); `refunded_uc`, `reversed_uc` are recorded;
   `dispute_upheld` is written. **Rejected**: nothing moves; `dispute_rejected`.
5. Two upheld disputes in 30 days, or one for interference, suspends the host pending
   review.

A customer who cannot connect at all is mostly protected before any dispute: the meter
starts only after our probe reached the port, and stops at the last probe that did.

---

## 18. Abuse

### 18.1 A host that lies

| Lie | What stops or bounds it |
|---|---|
| Claims a better card than it has | Not the benchmark: its result is unchecked, so a modified agent passes it (§9.1). What bounds it is the customer, who sees the card and disputes; the earnings held until the dispute window closes (D-6); reliability; suspension. A verifiable benchmark is phase 4. |
| Heartbeats while the container is dead | The external probe: a dead port stops the cap at the first failure and ends the rental at the third. |
| A fake `sshd` that answers the probe but lets nobody in | The customer stops within minutes and pays for those minutes; dispute; suspension. |
| Shares the GPU, or oversubscribes CPU and RAM | Customer-visible; dispute. `host_gpus_uuid` stops one card being listed twice under its real identifier. |
| Watches, copies or alters a customer's work | Undetectable. Prohibited by the host terms; stated to every customer before they choose (§16). |
| Claims time it did not serve | Impossible by construction: earnings are a fraction of what the platform billed, and the platform bills only what it saw (§11). |
| Points customers at somebody else's address | A registration is refused unless it comes from the address it declares (§7.3), so a host lists only an address its own machine reaches WATT from, and the prober only connects to the declared range there. What the first build claimed here — that a victim's server would fail the check for want of our verification key — was not true: the check reads a banner and logs in to nothing, and the login of §9.2 step 3 is not built. A host that relays its own port to a stranger's server still passes the banner check; its customers cannot log in, which is the fake `sshd` below. |
| Squats another host's address, or asks which addresses are hosts | Refused before any lookup unless the request comes from that address, with the same answer whether or not the address is held, so neither works from anywhere else. An address is released when its machine is retired. |
| Lists a GPU UUID it read inside another host's rental | That GPU alone is refused (`listed_elsewhere`) while the other machine lists it, and the rest of the registration goes on; the first to list a UUID holds it, which the operator can undo by retiring the squatter. |
| Registers sybil hosts to farm promotional credit | D-15: promotional credit can never become host earnings. |
| Rents its own GPU to build a reliability record | D-16 for the same wallet; across wallets it costs 25% of every dollar moved, and a drop or a completion counts only across distinct customer wallets (D-18). |
| Clones a token onto a second machine | `boot_id`/`seq` interleaving suspends the machine (§7.1). |
| Uses a sanctioned wallet | Screened at onboarding and live at every payout. |
| Feeds us false abuse telemetry to have a customer stopped | Host-sourced telemetry can stop a rental and open an incident; it never freezes a customer's wallet without a human. The host loses the rental's earnings by doing it. |

### 18.2 A customer that attacks a host

| Attack | What the agent does | What it cannot do |
|---|---|---|
| Escape the container to the host | Unprivileged container, nine capabilities, default seccomp and LSM profile, `no-new-privileges`, no mounts, no engine socket; user namespace remapping recommended and reported. | Close a kernel, driver or runtime vulnerability. The guide tells hosts to patch, and to host on a machine with nothing they cannot lose. |
| Reach the host's LAN, router, other machines, cloud metadata | `WATT-ISOLATION` drops every private, shared, link-local, loopback and multicast destination and the host's own address (§8.3). | Stop traffic to the public internet, which customers are paying for. |
| Use the host's address for scanning, floods, spam, proxies | Port 25 is blocked; per-container counts go to the abuse detector, whose network families can stop the rental (`src/safety/abuse/`); the job record maps any (address, port, time) in a complaint to the customer. | Make the host's address unattributable to them. The host terms say so. |
| Exhaust the machine | CPU, memory, PIDs, shared memory and disk quotas per container; no swap; egress shaped per container with a reserved share for the host's own traffic (§8.3). | Guarantee the host's line: the shaping divides what the uplink has. |
| Sabotage the host's record | A drop counts against reliability only when corroborated, and no host is suspended automatically on one wallet's rentals (D-18); a container whose machine is cut off is paused at 60 s, so a flood buys no unbilled GPU time (§7.8). | Stop a customer from ending their own rental: they pay for the seconds they had. |
| Leave data for the next customer | Container and volumes removed; VRAM zeroed. | — |

### 18.3 Everyone else

A thief of a host token can impersonate one machine and nothing else: it cannot see
customers, earnings or payouts, and the address customers are given is not its to change.
A thief of a host's session can create tokens and request a payout — to the host's own
wallet, which the session cannot change (D-1). A compromised platform can make agents run
one of the image digests compiled into the agent release, under the fixed flags, with keys
of its choosing, on a toolkit at or above the patched floor: the power of a customer, not
of root (D-8).

---

## 19. Usage-based rewards are out of scope

Per-wallet usage statements under a Merkle root, for a distributor to prove one wallet's
line against, are distribution plumbing for a token emission. The operator's rules
exclude that and nothing in the marketplace needs it. One related point is recorded as
open question 17: wash trading across wallets is invisible to the ledger.

---

## 20. Open questions

1. **Legal standing of host payouts.** Payments to individuals for a service: tax reporting
   thresholds, whether payout volume needs identity checks above a limit, and whether
   paying hosts in `USDG` changes WATT's own regulatory posture. Counsel, before phase 2.
2. **The image.** It is published by the machine supplier whose CUDA floor we use, and its
   login banner and start script refer to that supplier's platform. Whether its terms allow
   running it on community hosts, and whether WATT should build its own image from the same
   base, is undecided. A WATT image changes the digest and nothing else (D-9).
3. **Class specs on hobbyist machines.** The class promises `vcpus`, `ram_gb` and `disk_gb`
   per GPU; many single-GPU desktops have less RAM than the 4090 class's 48 GB. Strict (the
   MVP) excludes them; per-offer specs would change the catalog's shape.
4. **The disk quota requirement.** XFS with project quotas is the reliable way to get
   per-container disk limits, and it excludes hosts with an existing ext4 data root. A soft
   limit (watch and stop) is the alternative.
5. **Probe-dependent billing — decided.** A prober outage freezes the cap (§10.3): nothing
   new is billed or earned until the canaries answer again, and the gap is never billed
   afterwards. Heartbeats alone are never in charge, because a share of failing host
   probes is something a large host controls. The cost is earnings a host loses during our
   outage, said in the host terms (§16, clause 5).
6. **Customer addresses.** The host sees the customer's IP address. Routing community SSH
   through the jump host hides it, at the cost of a WATT key on the machine, which
   contradicts "the customer's key and only that key" (D-9), and of bandwidth.
7. **Showing reliability to customers.** A per-offer reliability figure would help them
   choose, and would make the catalog per host rather than per class.
8. **A dedicated ledger kind for the release.** `adjustment · host earnings` is honest and
   needs no schema change; a `host_earnings` kind would read better in `GET /v1/ledger` and
   costs constraint changes on two ledger tables and two response enumerations.
9. **Hosts in sanctioned places.** Wallet screening says nothing about where a machine is.
   Geolocating `public_ipv4` at registration is cheap and imprecise.
10. **Export-controlled hardware.** Whether a host offering the largest data-centre classes
    raises export questions WATT must answer for. Counsel.
11. **Liability for the host's address.** Who answers an abuse complaint sent to the host's
    internet provider, and how fast WATT must give the host what it needs to answer it.
12. **The share.** 75% for every class, or more for the classes that cost a host more to
    own.
13. **Negative payables.** With maturity counted from the end of each rental (D-6), a
    dispute opened inside its window always finds the earnings still held, so a debt now
    needs a dispute the operator accepts after its window. Such a debt is recovered only
    from future earnings, and a host who leaves keeps it. Acceptable at MVP size?
14. **Earnings spent on WATT.** Letting a host move earnings into their balance without a
    payout is the release entry alone. Wanted, and does it change anything regulatory?
15. **The operator's capacity.** Manual payouts and disputes scale with people. The point
    at which the treasury signer and a dispute endpoint become prerequisites is a decision
    about growth, not about code.
16. **A stop reason for a container that exited.** `ins_stop_reason_vals` has no value for
    "the machine stopped from inside", so a customer who powers off their own container
    reads `provider_dropped`. A new value is an additive enumeration change on `instances`
    and on the `Instance` schema.
17. **Wash trading.** A host renting its own GPU from a second wallet moves 100 and gets 75
    back: it pays 25% of gross to create usage the ledger cannot tell from a customer's.
    Nothing in this design rewards usage, so today it buys only a reliability record,
    which D-18 counts across distinct wallets. Any future scheme that rewards metered
    usage has to price that 25%, or rest on something other than gross usage.

---

## 21. Phased rollout

| Phase | What ships | Gate to the next |
|---|---|---|
| **0 — Prerequisites** | Provider routing per instance (§10.1), alone, no behaviour change, with `singleProviderRouter` so `ComputeDeps.provider` keeps working. G-5 decided for every rental. The image module moved to `src/compute/image.ts`. The tagged-migration convention (§13.3) and migration `0003`. `host-agent/` added to `tsconfig.json`'s `include` and to the `npm test` glob, so the agent is type-checked and its tests run in `npm run check` and CI. Counsel reads §16. | Existing suite green; counsel's comments resolved. |
| **1 — Closed alpha** | Everything in this document, with hosts limited to machines the operator runs. `community` disabled in `providers` outside an allowlist of customer wallets. | Two weeks without a billing divergence, an unremoved container or an unexplained drop; a manual payout recorded end to end against the chain. |
| **2 — Invite-only beta** | Invited hosts (allowlist, D-20); the community badge public; disputes by email; reliability shown to hosts. | Payout and dispute volume within what the operator can review; drop rate under 5% of rentals. |
| **3 — Open hosting** | Open host sign-up with probation; a customer dispute endpoint; reliability-aware ranking shown to customers; per-container bandwidth limits; optional SSH through the jump host. | Treasury signer exists, or the operator's review capacity is funded. |
| **4 — Later** | Automated payouts through the treasury signer (same entries, automated send); hosts without inbound reachability through a relay; stronger verification (memory-hard proofs, hardware attestation where cards offer it); host-set prices under the margin floor; multi-GPU rentals. | — |

---

## 22. Where the code lives, and the tests that must fail without each behaviour

**New trees:** `src/marketplace/` (hosts, tokens, agent and host routes, the community
provider, allocation, prober, loops, earnings, payouts, disputes) and `host-agent/`.
Changes inside other trees: `src/compute`
(routing, `hosting`, the meter cap and share), `src/ledger` (release and its reversal,
`hostShareDeltaUc` beside `tickDeltaUc`), `src/auth` (the `wh_` credential), `src/api`
(mounting, loops), `spec/*`, `web/`, `scripts/` (`offers-community.sql`, the operator CLI
`host-ops.ts`, reconciliation checks).

Each behaviour gets a test that fails without it. The ones that carry money or isolation:

| Behaviour | Test |
|---|---|
| A request without `hosting` never lands on a host | Community GPUs free, supplier sold out: a default request is `machine_unavailable`. |
| A host token reaches only agent routes; nothing else reaches them | Every customer and host route refuses `wh_…`; every agent route refuses a session and a key. |
| A token acts for one machine | Machine A's token reading B's job is `404`; rebinding raises. |
| The meter stops at the last good heartbeat | Heartbeats stop at 1,812 s, the tick at 1,900 s bills 105,700 and not more; the host earns 79,275. |
| A dead port stops the cap | Heartbeats continue, probes fail: the cap stops at the first failure; the third ends the rental. |
| The share telescopes and never exceeds the charge | Fuzzed over rates and tick boundaries (I16 and §11.2's two properties). |
| Promotional credit never becomes earnings | A wallet with a grant is refused `community`; a grant landing mid-rental accrues nothing to the host and opens an incident. |
| No self-dealing | The only free GPU belongs to the customer's own wallet: refused. |
| One container per GPU and per port | Concurrent allocations against one GPU: exactly one wins. |
| A drop writes no refund | After `host_lost`, the ledger holds charges only up to `last_good_at` and no refund entries. |
| An approval writes exactly the release and the debit | Payable down, `payouts_clearing` up, host balance unchanged, I18 holds; a second approval of the same request is a replay. |
| A failed send restores the payable | Reversal pair, written in one transaction both in the approval's hour and in a later one: payable back, clearing nets to zero, `revenue` untouched. |
| A withdrawal never pays twice | A withdrawal while a matching transfer is on chain is refused, and so is one while any unrecorded transfer to the host is; a transfer that appears after a withdrawal re-posts the release and the payout and opens an incident; a transfer older than the approval is never recorded; an approver's clock running fast hides no transfer. |
| A host paid more than it deposited keeps its deposit refundable | `refundable-bound.test.ts`: release, payout, then a refund of any size leaves the host's own deposit refundable. |
| A stop after an hour boundary lands in its own hour | Last good heartbeat at 10:59:50, host declared lost at 11:00:55: the instance reaches `stopped` and the final charge is on the hour-11 receipt. |
| A gap is never billed afterwards | One failed probe, recovery 60 s later: those seconds are charged to nobody and earned by nobody. |
| A rental whose heartbeats stopped being good is ended | A rental on a heartbeating machine with no good heartbeat for 60 s is stopped; an application fault on the GPU during a rental neither freezes billing nor marks the GPU. |
| A large host cannot switch the network to its own word | 60% of probes failing on one host's machines leaves probe-based billing in force; a failing canary freezes the cap instead. |
| Earnings mature after the dispute window | On a 6-day rental, day-1 earnings are not payable on day 8; on a finished rental they are, 96 hours after it ended. |
| Approval does not count its own request | A request for more than half the payable is approved when it fits. |
| A detector never stops an instance inside its own transaction | A heartbeat reporting `exited` while the meter ticks the same instance completes without waiting, and the stopper then stops it. |
| Nothing is recorded as paid without the transfer | Recording against a transfer of the wrong amount, recipient or asset refuses; one transfer cannot settle two payouts. |
| A dispute reverses exactly the host share of what it refunds | Upheld over a window: refunded and reversed figures match the entries; rejected moves nothing. |
| The agent's container is the contract | With a fake engine CLI capturing argv: no mount, no `--privileged`, no host namespace, one device, the allowlisted digest, the customer's keys only; a key line with a newline or options is refused. |
| The agent converges after a restart | Unknown and undesired containers are removed; a desired running container is kept; a dead rental is not restarted. |
| The agent cuts itself off | No successful heartbeat for 60 s: every WATT container paused; for 30 minutes: every WATT container removed. |
| A container has no IPv6 | With a fake engine CLI: `--sysctl net.ipv6.conf.all.disable_ipv6=1` on every run, and the `ip6tables` drops installed for `br-watt`. |
| The embedded start script is the product's | Byte-for-byte equality with `src/compute/image.ts`. |

---

## 23. As built

What this design is in code, and where it departs from the text above: the platform side
first, then the host agent (§23.1), the dashboard (§23.2), and the whole of it end to end
(§23.3).

**Built.** Migration `0003` with every table of §13 and its triggers; the host's operations
on a session and the agent's four on a host token (`src/marketplace/routes.ts`), all in
`spec/openapi.yaml` under `hosts` with the `hostTokenAuth` scheme; `hosting` on
`POST /v1/instances` and the three community fields on the catalog; the community network
as a `MachineProvider` beside the suppliers, offering only ready, recently checked, free
GPUs on machines heartbeating now; the meter's cap and the host's share inside every
charge on a host's GPU (`src/compute/metering.ts`); the prober, the lost detector, the
deadlines, the stopper and the check scheduler on the API's job runner; earnings and
payable from the ledger alone; the operator's payout — approve, record against the chain,
withdraw, reject — and invitations, GPU models and the market switch through
`scripts/host-ops.ts`; the sanctions screen when a wallet becomes a host and, live, before
every payout; the release shape and I15–I18 in `spec/ledger.md` and
`scripts/reconcile.sql`.

**Found by the tests, and fixed in the build:**

- A recovered prober ended every rental at once. No heartbeat can be good while the prober
  is unhealthy, so the per-job rule saw a minute of missing good heartbeats on every rental
  the moment the canaries answered again. It now waits a full minute from the recovery
  (§10.3).
- A withdrawn release never became payable again: its mirror is a credit to the host with
  no rental behind it, and the maturity filter read "no rental that ended" as "still
  running". Only a rental's accrual matures now (§12.5).
- The machine poll and the drop check read the wall clock rather than the deployment's,
  so in a test the meter's zero for a community rental was a different clock from every
  other instant of it. Both read the deployment's clock now; in production they are the
  same clock.

**Behaviour worth knowing.** A port that stops answering ends its rental through the
per-job rule (`unconfirmed`) rather than through three failed probes: probes of a running
job are a minute apart, so the minute without a good heartbeat comes first. Either way the
rental is billed to its last confirmed second. The conformance mock accepts a session on
the agent's routes, because the suite has no host-token credential yet; the real routes'
refusals are tested against the server in `src/marketplace/agent.test.ts`.

**Not built yet.** Token rotation and machine retirement by the host; disputes beyond the
table (§17's operator flow and the hold it places); reliability tiers and automatic
suspension (D-18); host telemetry to the abuse detector (§18); and state for more than
one API process (the prober's health, the last accepted heartbeat, the job feed's
waiters and the per-token limits live in the process, §10.3, §7.1). The dashboard pages are §23.2.

### 23.1 The host agent

**Built.** `host-agent/` as §6 lays it out: TypeScript on Node 22.18, no runtime
dependencies, run by type stripping; a command line with `register` (check the machine and
register it once), `run` (the service) and `status` (this machine's view, sending nothing);
`systemd/watt-agent.service` as §6.3 with `run` as its command; the install guide in
`docs/host-agent.md` (install, requirements with the command that checks each, what the
host and WATT can and cannot see, how to stop). It registers with the inventory of §7.3,
GPUs read from the driver's query tool; heartbeats the whole machine every 15 s; follows
the job feed by long-poll and converges on every answer; runs the start pipeline of §7.7
(`accepted`, the pre-rental check of §9.3 with the job's nonce, `check_passed`, the
container of §8.1, `started` with the platform's port); stops, removes and scrubs on
order and only then reports `removed`; reconciles after a restart as §7.8 says; pauses
every WATT container after 60 s without an accepted heartbeat and removes them after 30
minutes; installs and checks the isolation rules of §8.3, IPv6 drops included. Every value
from the platform is checked in `host-agent/src/validate.ts` before it reaches a command,
and every command goes through `execFile` with an argument array from a fixed list of
programs (`host-agent/src/exec.ts`). Its suites run in `npm test`, with fake engine,
driver, firewall and traffic-control programs on a `PATH` of their own, and one suite runs
the real agent against the real platform (`host-agent/test/platform.test.ts`): it
registers, passes its verification, serves a customer's rental with only that customer's
key, sends heartbeats the platform counts as good for it, and removes the container when the
customer stops.

**Found by the tests, and fixed in the build:**

- **No machine with a two-part driver version could register.** The request edge's money
  check (`assertIntegerFields`, `src/ledger/money.ts`) reads any field named `version` as a
  quantity and refuses a numeric string in it, so `driver.version: "550.120"` — the
  contract's own example, and how most drivers number themselves — was `422
  validation_failed`. The platform's own tests used a three-part version and never met it;
  the agent's end-to-end suite met it on its first run. The two paths the contract types as
  text, `driver.version` and `engine.version`, are exempt from that one rule now; a decimal
  number in them is still refused, and a `version` anywhere else is unchanged.
- **A kept-alive socket gathered a listener on every request** in the agent's HTTP client,
  until Node warned of a leak; it now waits for a connection only on a socket that is still
  connecting.

**Decisions taken in building it**, each one the operator can change:

| Decision | Why | Changing it |
|---|---|---|
| `uplink_mbps` is a required setting of `agent.json` (§6.2). Each container's egress is limited, by an ingress policer on `br-watt` per container address, to an even split of 80% of it; 20% is the host's (`HOST_UPLINK_PERCENT`). | §8.3's reserved share needs the uplink's size, which the agent cannot measure without spending it. A policer is the one limit `tc` can put on traffic entering the host from a bridge without an extra device. | A constant; an `ifb` device and a shaping qdisc instead of a policer. |
| The heartbeat carries no `sample` (§7.4), and the agent runs no `conntrack`. | Nothing on the platform reads the sample yet (§18 telemetry is not built), and counting a customer's connections that nobody reads is a privacy cost with no use. | Add it with the platform's abuse feed, in the shape §7.4 gives. |
| While a removed container's GPU is being scrubbed, the heartbeat still lists the job, as `exited`; the `removed` event follows the scrub. | Listed as gone, the job would free the GPU and its port on the platform with the scrub still holding the card, and the next customer's check would find another process on it. | — |
| A check or scrub container of the agent's own is not counted in a GPU's `processes_count`. | A GPU with processes and no job is marked unhealthy (§7.4 step 4); the scrub after a removal is exactly that, briefly, and is ours. | — |
| A job whose image is still being pulled is left unaccepted, not failed `image_missing`. | It expires and the platform queues another; a failure would record a failed check against the GPU for a pull the host cannot speed up. Rentals never meet this: a GPU is offered only once its machine reports the image. | — |
| `docker run --pull never` for every container. | §7.4 has the image pulled ahead; a rental must never wait on, or trigger, a cold pull. | — |
| Containers carry `watt.role`, `watt.gpu` and `watt.port` labels beside §8.1's two. | Reconciliation after a restart reads what each container is from the engine alone, and a container on another GPU or port than its order says is removed rather than adopted. | — |
| Work the machine has no room for is refused `start_error`, in feed order: the sum of running and starting jobs' vCPUs and RAM may not pass the machine's less the host's reserve. | A platform that handed out more than §5's sums allow would otherwise eat the reserve. | — |
| The agent refuses to start a container on a GPU container toolkit older than `MIN_GPU_TOOLKIT_VERSION` itself, as well as the platform refusing the registration. | Lowering the platform's floor alone must not reach a host (D-8). | A constant in `host-agent/src/constants.ts`. |
| Every container carrying a `watt.machine` label is the agent's, whatever machine id it names; one of another id is removed. | A machine registered again under a new token leaves its old containers behind otherwise. | — |
| Stopping the agent stops no container. | A restart of the agent, for an upgrade or by systemd, must not end a rental; the guide says how to remove them when leaving. | — |
| The allowlisted image is the supplier machines' image (D-9) by the digest its tag pointed to when read from the registry on 2026-11-30; `host-agent/src/image.ts`. The start-script copy is checked byte for byte against `START_SCRIPT` where the product defines it today, the supplier adapter, as `src/compute/image.ts` does not exist yet. | D-8 and D-9. The deployment's `WATT_COMMUNITY_IMAGE` must name that digest, or the agent pulls and runs nothing. | A new digest is a new agent release. |

**Not built yet.** The SSH login of the full check (§9.2 step 3) is the platform's next
increment, and with it the in-container assertions (no IPv6 address, the sandbox); the
heartbeat's telemetry sample above; a signed release and a published checksum for hosts to
verify what they install.

### 23.2 The dashboard

**Built.** A Host tab in `web/index.html`, in the dashboard's own cards, tables and pills.
It drives every host operation the API has, with the session the page already holds, and
none of the agent's. Signed out, it says how hosting works and what a machine needs. A
wallet that is not a host (`GET /v1/host` answers 404) reads the host terms of §16 as
written, with their version, and becomes a host only once it has ticked that it accepts
them; the request names the version it showed. A host sees what is payable, owed and paid,
and how many of its GPUs are ready. Each machine shows its state, address and port range,
last heartbeat and last full check, agent, driver and CUDA versions and whether user
namespaces are remapped. Under it are its GPUs, each with its state, last passed check and
whether a rental holds it, and its rental record, with the number of customers its drops
fell across (D-18). "Take offline" and "Take rentals again" drain and resume it. The tab
also lists the host's tokens (live, waiting for their agent, or revoked), the five install
steps with commands to copy, where its earnings are, every rental line, and its payout
requests.

On the GPUs tab, community-hosted offers are a list of their own under the suppliers',
each with §16's badge and the line under it. For a type the community network offers, the
rent dialog asks where the machine runs, and choosing community hosting shows §16's notice
and its acknowledgement; the request then says `hosting: "community"` and the version of
the notice it showed. A supplier rental's request is unchanged. An instance on a host's GPU
carries the badge in the machines table and a reminder in the connect dialog.

`src/api/pages.test.ts` holds the page's source to the platform: every host operation the
API has is one the page calls, no agent operation is; the versions it sends are the
server's; the requirements it lists are the platform's constants; its install commands put
the agent where its own unit runs it from; and its three passages of §16 are the design's,
word for word. `src/api/dashboard.test.ts` drives the page in a browser against a mock that
checks every request body and every reply against `spec/openapi.yaml`. Fixtures a host
controls carry markup, and the tests assert it never runs. Each behaviour above was checked
to fail its test when broken.

**Found by building it.** The rent dialog's rate and reserve collapsed to a line once the
notice made the dialog taller than the screen: an overflow-hidden grid row shrinks to its
border when the dialog body overflows. Every dialog's rows are now sized to their content.
A whole wallet address ran past its card on a phone, unseen by the page's scroll width,
because the page hides horizontal overflow; the browser test now looks for anything sticking
out of its card.

**Decisions taken in building it**, each one the operator can change:

| Decision | Why | Changing it |
|---|---|---|
| A payout is requested in the dashboard (`POST /v1/host/payout-requests`). The page then asks the host to email `contact@watt.locker` naming the request, with a link that writes the email. | The request is the record the operator decides against (`scripts/host-ops.ts requests`), and the payable check and the one-open-request rule live in it. Nothing notifies the operator of a new request, so in the MVP the email is how the operator hears of one. | A notification to the operator on `payout_requested` turns the email step into a line of text. |
| The host terms and the community notice are written into the page, with their versions (`HOST_TERMS_VERSION`, `COMMUNITY_NOTICE_VERSION`), and the page sends the version of the text it showed. | Accepting means accepting what was read. The server refuses any other version, so terms changed there and not here are refused rather than accepted unread, and the page asks for a reload. | An API that serves the text by version, which does not exist yet. |
| The rent dialog asks for the acknowledgement on every community-hosted rental, not only a wallet's first. | The page cannot read whether a wallet has acknowledged before: `community_acknowledgements` has no read operation. One tick costs little next to being told again who can see the machine. The server still records only the first, as D-10 says. | An operation that reads the acknowledgement, and the page asking only when there is none. |
| Community-hosted offers appear only for a type the community network has been seen offering (`community_availability_observed_at` not null), and so does the dialog's choice. | Nothing on the page changes while the market is closed (D-21), and the suppliers' list stays what a request without `hosting` rents. | — |
| The dialog says up front that a wallet holding promotional credit cannot rent a community-hosted machine, before the customer reads the notice. | D-15. The server refuses it anyway, with `402 promotional_credit_not_accepted`. | — |
| `watt/auto` stays supplier-only in the page: "Rent the cheapest with 24 GB+" never asks for community hosting. | A customer should choose a community-hosted machine by its row, with its badge in view. | A second button, with the same notice. |
| The page fills in `agent.json` from what the host types: the address, the port range, the upload speed, and a name made printable ASCII as the agent requires. A field left empty stays a placeholder the agent refuses by name, never a default. Nothing typed there is sent anywhere. | A wrong `uplink_mbps` would let containers starve the agent's heartbeats (§8.3), so it is never guessed. | — |
| A new host token is shown once, beside a command that stores it at `/etc/watt-agent/token` with mode `0600`, reading it from the terminal (`cat >`). | The token never lands in a shell's history or a process list. | — |
| Revoking a token asks first, naming the machine and saying that its rentals end now. Nothing else on the tab asks. | It is the one action on the tab that ends somebody's rental. | — |
| Draining is labelled "Take offline", as clause 4 of the host terms calls it. | The button is named in the terms the host accepted. | Edit §16 and the page together. |
| The tab re-reads machines and tokens every 15 seconds, and earnings and payouts every minute, but only while something is changing: a token waiting for its agent, a machine or GPU being checked, a GPU rented, a payout being decided. | A settled tab costs nothing. | A constant in the page. |

**Not built yet.** Retiring a machine and rotating a token from the dashboard, because the
API has neither yet (§23, above); a view of disputes; the reliability tiers of D-18. The
site and the customer terms still need §16's section on community-hosted machines, and
counsel's reading of §16 (phase 0) comes before the market opens.

### 23.3 End to end

**Built.** Four suites run the whole product on one deployment
(`host-agent/test/deployment.ts`, `host-agent/test/story.ts`): `createApp` on a fresh
database, listening on a loopback port; the real agent, built from the two files a host
writes and talking to it over HTTP through a link the test can cut; the fake engine,
driver, firewall and traffic-control programs as the only programs on the agent's `PATH`;
and the operator's own command line, `scripts/host-ops.ts`, for every operator step.
Nothing in them needs a container engine, a GPU or a network beyond loopback.

- **`story.test.ts`, the whole story.** The operator maps the card to its class and invites
  the host; the host signs in with a wallet signature, becomes a host and creates a token,
  shown once; the agent registers, installs its isolation rules and passes its
  verification; the catalog offers nothing until the operator opens the market, then
  offers the class; an invited customer with a deposit rents it; the agent starts one
  container — the release's image by digest, the customer's bare key and only that key, one
  published port, no host mounts or added privileges — and reports it started; the
  instance answers on the platform's first probe and the customer is given the machine's
  address; the meter runs across an hour to the last good heartbeat and never past it; the
  host's statement shows 75% of every charge, maturing; the customer stops and pays for
  every confirmed second and no other; the container is removed, the GPU scrubbed and
  offered again; reconciliation is clean and every figure matches the reference arithmetic
  of `test/harness/money.ts`.
- **`story-silent.test.ts`.** The host's link to WATT is cut mid-rental. The rental ends a
  minute after the last heartbeat, billed to that heartbeat to the second, with nothing to
  refund; the stop is at its real instant; the host earns nothing more; the agent has
  paused the container; the machine's record shows one drop across one wallet. Back in
  contact, the agent removes the container rather than resuming it, and the GPU is offered
  again.
- **`story-restart.test.ts`.** The agent stops for twenty seconds mid-rental and starts
  again: no new registration, no container touched, its heartbeats good for the rental
  again, nothing unconfirmed. Again from a state file restored from an older copy, which
  catches up on `host_seq_stale`. The customer stops and the restarted agent removes the
  container. Then a restart slow enough to matter, down for over a minute under a second
  rental: the platform ends that rental at its last confirmed second, and the agent,
  started again, pauses the container before it says a word to the platform and then
  removes it.
- **`story-revoked.test.ts`.** The host revokes the token mid-rental. The machine goes
  offline and the rental ends at once, billed to its last confirmed second; every later
  request of the agent is `403 host_token_revoked`, and the first of them pauses the
  container; a new token takes the same machine back, and the container its ended rental
  left is removed, not resumed.

**Found by them, and fixed:**

- **A rental that ended normally never counted as completed.** `rental_completed` was
  written only when a container exited by itself, so a customer stopping, a balance running
  out or the operator stopping a rental left the machine's record at "1 started, 0
  completed, 0 dropped": the dashboard told every honest host it had completed nothing, and
  a completion rate taken from those counts (D-18) would have put each at zero. The
  community provider's `destroy` now records `rental_completed` when it ends a rental the
  platform saw served; a rental stopped before the platform ever reached its port counts as
  neither.
- **A machine whose token was revoked kept serving the customer's container, unbilled, for
  up to a minute.** The platform ends every rental on the machine at revocation and bills
  each to its last confirmed second, but the agent paused its containers only once a minute
  had passed since its last accepted heartbeat. It now pauses every WATT container on the
  first heartbeat or job feed the platform refuses for good (D-13, §7.8).
- **An agent restart under a rental took the isolation rules down for a moment.** At every
  start the agent flushed `WATT-ISOLATION` and `WATT-INPUT` and appended their rules again,
  so a customer's container, still running across the restart, was behind empty chains for
  as long as that took: free to open connections to the host's LAN and its services, which
  the first rule then lets through as established for as long as they last. A chain that
  already holds exactly its rules — as many as it should, each one there, the test the
  minute's check applies — is now left alone; one that does not is rebuilt as before.

**Decisions taken in building it**, each one the operator can change:

| Decision | Why | Changing it |
|---|---|---|
| A refusal for good pauses, never removes. The codes are `host_token_revoked`, `host_token_invalid` and `host_suspended`; any other refusal, and every failure to reach the platform, still waits out the minute. | Under each the platform counts none of the machine's heartbeats, so nothing on it can be billed. Pausing can be undone: a new token or a lifted suspension takes the machine back, and the agent then removes what the platform ended and resumes what it still wants — a rotation (§14) keeps its rentals. The thirty-minute removal still applies. | The list `REFUSED_FOR_GOOD` in `host-agent/src/agent.ts`. Removing at once instead would end rentals a rotation meant to keep. |
| `rental_completed` is written for a rental the platform saw served that ends because its instance was stopped, whatever the stop's reason; a rental whose port the platform never reached is neither completed nor dropped. | §17.1 calls those ends neutral to the host, and the record's counts should say so. A port that never answered is evidence of nothing either way. | One condition in `destroy`, `src/marketplace/provider.ts`. |
| The suites run both sides' loops on one scripted clock, in five-second passes: the agent's watchdog, a heartbeat every 15 s, the isolation check every 60 s and the job feed converged whenever its long-poll would have answered; then the platform's community loops, machine lifecycle and money pass. | The platform holds the feed open in wall time and the agent's loops sleep in wall time, so running the real timers would make each story minutes of waiting. The calls are production's, over the same wire; `cli.test.ts` runs the real entry point and its timers against a fake platform. | `host-agent/test/deployment.ts`. |
| The prober's reach is the fake engine's own answer: a port answers while a running container publishes it on that machine. | A container the agent pauses or removes then stops answering exactly when it does, and one it leaves running keeps answering. | The `dialer` in `deploy`. |
| A customer's deposit is credited through the ledger's own deposit credit (`creditDepositInTransaction`, which the deposit watcher calls at twelve confirmations), not by a transfer on a chain. | The deposit path has suites of its own against a scripted chain; the stories are about what a deposit pays for. | — |

**Not built yet.** A story that carries earnings to a payout: a payout needs earnings 7 days
old, a rental ended 96 hours since (D-6) and at least the $20 minimum, which a story of
minutes on one card does not reach. `src/marketplace/payouts.test.ts` drives payouts against
the platform instead. Disputes have no operator flow yet (§23, above), so no story either.

### 23.4 Hardening against a hostile host

The implementation assumes a host's agent and its ports may be under an attacker's
control. The defences, and the failure each one prevents:

- **A host's ports cannot decide how long a prober pass takes.** A port that swallows
  connections costs a probe its full five seconds, and a pass that waited on every probe
  would stall while other hosts' heartbeats stopped counting, taking time off honest
  rentals' bills and eventually ending them as `unconfirmed`. A pass is a pool bounded by
  `PROBE_PASS_BUDGET_MS`; rentals go first, one host at a time in turn; one host's
  verifications are capped per pass; a pass that went stale anyway restarts
  `healthySinceMs` (§10.3); and a GPU whose check failed is not checked again for five
  minutes (§9.2). `src/marketplace/prober.test.ts` runs 192 swallowing ports against an
  honest rental, whose bill loses not a second.
- **A silence of the platform's own is never billed.** During a platform network outage
  the lost detector stands down and the prober is unhealthy, so nothing marks rentals
  bad, while each agent pauses its containers after a minute. The first heartbeat after
  a silence of a minute is therefore good for nothing (§7.4), the lost detector marks
  every running rental bad while it stands down, and the agent reports a paused
  container as `starting`. After such a silence the detector gives every machine a
  minute to report, as it does after a start, so the first machine heard from does not
  cause the others to be taken offline. `src/marketplace/rental.test.ts` partitions the
  platform with three machines online and bills none of it.
- **No clock decides which transfer counts.** If recording and withdrawal filtered
  transfers by the approval's wall-clock instant, an operator's clock running fast would
  hide a transfer just sent, and the host could be paid twice. Matching is by blocks
  only (after the head the approval read), and a withdrawal is refused while any
  unrecorded transfer from the treasury to the host's wallet is on chain since the
  approval, of whatever amount (§12.4).
- **The ten-machine limit holds under concurrency.** A first registration locks the
  host's row before it counts (§10.5), a registration whose token another one bound
  meanwhile is refused and rolled back rather than leaving a machine with no token, and
  taking a machine back with a fresh token counts against the limit like a new one.
- **A machine is listed only at the address its registration comes from.** An SSH banner
  proves nothing about who runs a server, so a declared address alone would let a host
  list a stranger's server and send customers' SSH clients to a third party. A
  registration must come from the address it declares, as the proxy in front of the API
  saw it (`WATT_TRUSTED_PROXY_HOPS`, §5), checked before any lookup; the agent connects
  over IPv4; and §9.1 and §18.1 say what is and is not proved. The login of §9.2 step 3
  is what proves that the platform's container answers.
- **A GPU UUID another machine already lists is a refusal of that GPU alone**
  (`listed_elsewhere`), and a race between two registrations is a conflict.
- **Every route of the market is rate limited.** Each token is limited before it is
  looked up, its requests in flight and its held feeds are capped, agent transactions
  give up on a lock after three seconds, and the host's own routes are held to the API's
  limit table (§7.1). Without this, one token flooding heartbeats could exhaust the
  API's connection pool. `src/marketplace/limits.test.ts` floods one token with three
  hundred heartbeats: three get in, and a customer is served throughout.

**The decisions behind these defences**, each one the operator can change:

| Decision | Why | Changing it |
|---|---|---|
| A prober pass starts no probe after `PROBE_PASS_BUDGET_MS` (10 s), keeps `PROBE_CONCURRENCY` (16) in flight, dials every rental before any verification, one host at a time, and gives one host at most `VERIFICATION_PROBES_PER_HOST_PER_PASS` (8) verification probes. | A pass then ends within 15 s whatever the ports do, which with the 5 s loop keeps it well inside `PROBER_STALE_MS`; a customer's probe is never queued behind a host's checks. | Constants in `src/marketplace/constants.ts`; `prober.test.ts` holds the budget, the timeout and the loop under the staleness limit. |
| A GPU whose check failed or expired is checked again after `RECHECK_AFTER_FAILED_CHECK_MS` (5 min). | A failing machine cannot keep the prober busy, and an honest host still gets 36 tries in its three hours. | A constant. |
| The first heartbeat at least `HEARTBEAT_GAP_UNCONFIRMED_MS` (60 s) after the machine's previous one is good for no job, and while the lost detector stands down for a silence everywhere it marks every running rental bad. | The platform never bills time it did not see. The host earns nothing for it either, which clause 5 of the host terms already says ("any time WATT itself could not confirm your machine was serving"). | A constant; billing a silence of ours afterwards would need its own case for why, against §11.1. |
| The agent reports a paused container as `starting`. | A paused container serves nobody; the platform-side rule covers an agent that says otherwise. | `heartbeatBody` in `host-agent/src/agent.ts`. |
| An address is listed only for a machine whose registration comes from it; the source is the `X-Forwarded-For` entry `WATT_TRUSTED_PROXY_HOPS` from the end (1, the hosting platform's edge); the agent connects over IPv4. | The one proof of the address available without logging in to the machine. A host whose outbound traffic leaves through another address cannot host until it routes it through the listed one. | The variable: 0 for a deployment with no proxy in front, 2 behind a second proxy that appends. The login of §9.2 step 3 is the stronger proof. |
| A GPU UUID is held by the first machine that lists it; another machine listing it is refused that GPU (`listed_elsewhere`). | A UUID is the host's word and cannot be proved; refusing the one GPU keeps the rest of an honest machine listable, and the operator can retire a squatter. | — |
| Per host token: heartbeats 1 per 5 s, burst 3; the job feed 60 a minute, burst 10, two held at once; registrations and events 60 a minute, burst 30; two requests in flight; every agent transaction waits at most 3 s for a lock. Host routes on a session use the API's `read`, `rent` and `money` limits. | §7.1's figures, with the feed given a bucket of its own and the events a burst an eight-GPU machine's first seconds need. | `src/marketplace/limits.ts`; `AGENT_LOCK_TIMEOUT` in `src/marketplace/agent.ts`. |
| A token's first registration locks the host's row `FOR NO KEY UPDATE`; a machine taken back by a fresh token counts against `MAX_MACHINES_PER_HOST`. | The limit holds under concurrency and under adoption. | — |
| A payout's transfer is matched by blocks only (after `approved_block`), and a withdrawal is refused while any unrecorded transfer from the treasury to the host's wallet is on chain since the approval, of any amount. | No clock decides what counts, and money that left is looked at by a person before the payable is restored. | — |

