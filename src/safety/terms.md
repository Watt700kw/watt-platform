# WATT — acceptable use on rented machines

The prohibitions here are the contractual basis for the kill path in
`src/safety/abuse/`. Detection without terms is a breach of contract by us; terms without
detection are unenforced. Both are required.

Related: [`policy.md`](./policy.md) · [`runbook.md`](./runbook.md) ·
[`abuse/README.md`](./abuse/README.md)

---

## 1. What a rented machine is, and what we do not do

You rent a machine by the second and you get root. We do not inspect what you run, read
your files, or screen what you generate on it. That is deliberate: it is your machine for
the duration, and a compute provider that reads customer workloads is not one anybody
should use.

The consequence is stated plainly in `policy.md` §8 and belongs in the public terms too:
**content generated on a rented machine is not screened by us.** Our controls on rented
machines are this document and the resource-and-network-shape detection in
`src/safety/abuse/`, which never looks at content.

---

## 2. Prohibited uses

### 2.1 Cryptocurrency mining

Prohibited, in any form, including on idle capacity.

### 2.2 Unauthorised access to systems you do not own

Port scanning, vulnerability scanning, credential stuffing, brute-forcing, exploitation,
and the staging of any of them. Authorised security testing of your own systems, or
systems you have written permission to test, is permitted — tell us first via
`abuse@watt.locker` so the detector does not kill your machine, because it will.

### 2.3 Password and hash cracking against material you do not own

Cracking credentials you are not authorised to hold. See §4.2 — this is the abuse with
the best economics on a cheap GPU and the one these terms exist for most.

### 2.4 Denial of service

Originating or coordinating traffic floods.

### 2.5 Network abuse

Open proxies and relays, residential-proxy exit nodes, spam relays, CAPTCHA-solving
services, and bulk automated account creation against third-party services.

### 2.6 Evasion

Deliberately shaping a workload to defeat the detection in §5 — duty-cycling a miner,
randomising utilisation, tunnelling scan traffic — is itself a violation and is treated as
more serious than the underlying one, because it establishes intent.

---

## 3. Consequences

| Finding | What happens |
|---|---|
| High-confidence violation | The instance is stopped. An `incidents` row is opened. Subsequent calls return `403 terms_violation` with the incident id. |
| Repeat, or evasion | The wallet is frozen (`403 wallet_frozen`). Reads of own data continue to work; nothing mutating does. |
| Sanctions hit | `403 wallet_sanctioned`. Deposits and payouts both refuse. Funds are not returned — see `policy.md` §5.2. |

### 3.1 Metered time up to the kill is charged, and is not refunded

You received the compute. Charging for it is honest and refunding it would make a false
positive free for an abuser and expensive for us.

We accept the obvious objection: this gives us a financial interest in detecting
violations. Three things bound that, and they are commitments, not sentiments:

1. A kill requires a **high**-confidence finding. `medium` opens an incident and alerts a
   human; it does not stop a machine.
2. Every kill is appealable at `abuse@watt.locker` with a committed response time
   (`runbook.md` §6). A sustained appeal refunds the session in full.
3. The **false-positive rate and the appeal-reversal rate are published** on the same
   public books page as the revenue (`GATES.md` G-9). A detector that pays us to be wrong
   has to show how often it is wrong. This is the only mechanism here with teeth, and it
   depends on the public books publishing those rates.

### 3.2 Balance is returned; the machine is not restarted

A terms kill does not confiscate the remaining balance. Payout follows the ordinary
`/v1/payouts` path, subject to sanctions screening. Freezing a wallet and keeping its
money is confiscation and we do not do it.

---

## 4. The economics

The cheapest machine, at `$0.07/hour`, looks as though it sits in mining-economics
territory. Worked through, it does not, and the correct picture changes what the detector
should look for.

### 4.1 Mining at honest rates loses money, by roughly an order of magnitude

The cheapest class is `rtx3060-12` at `70_000` uc/hour — `$0.07/hour`, `$1.68/day`
(`test/harness/fixtures/catalog.json`). Our own provider cost is `48_951` uc/hour, so even
at cost it is `$1.17/day`.

Gross GPU mining revenue for an RTX 3060-class card on the best available
GPU-mineable coin has sat in the low tens of cents per day through this period — call it
`$0.10`–`$0.50`/day and treat the range as the honest answer, because it moves with coin
price and difficulty and any single figure here would be false precision.

Against `$1.68`/day of rent that is **roughly three to sixteen times under water**, and
still under water against our unmarked-up cost. Mining here does not pay. It does not pay
on the expensive classes either: an H100 at `$1.80`/hour is `$43`/day and mines no better
per dollar.

### 4.2 So the abuse to actually worry about is not mining

Ranked by how rational they are for an attacker paying our real prices:

| Rank | Use | Economics |
|---|---|---|
| 1 | **Password and hash cracking** | Directly profitable. A GPU is the right tool, a stolen hash dump has real resale value, and `$0.07`/hour is a genuinely good rate for it. Needs almost no network, so it evades anything watching egress. **This is the best-value abuse of a cheap GPU and it gets a fraction of the attention mining does.** |
| 2 | **Scanning, proxying, DDoS origination** | Profitable, because the payoff is what you steal rather than what you hash. Network-bound, so cheap hardware is fine — the `$0.07` class is *better* suited to this than an H100. |
| 3 | **Mining on someone else's money** | Profitable only because the input cost is zero: a stolen key, a compromised wallet, or granted credits. The mining is incidental; the theft is the event. |
| 4 | **Mining with honestly paid funds** | Irrational, per §4.1. |

Two consequences for the build:

- The detector in `src/safety/abuse/` is named for what it measures — **sustained
  non-interactive compute** — and not for mining. Cracking and mining look nearly
  identical from the outside (pinned GPU, trivial network, no interactive session), which
  is convenient: one signal catches the profitable abuse and the folklore one together.
- **Network-shape detection matters more than utilisation detection**, because rank 2 is
  the larger realistic volume and is invisible to a GPU-utilisation signal. See §5.

### 4.3 The grant hole, which is the one that actually pays

`balances.granted_uc` exists and `grant` is a payment source in the contract. Sign-in is
one signed message — no email, no gas, no cost. **Wallet creation is free and unlimited.**

If WATT ever issues promotional or granted credits that can be spent on machine rental,
then rank 3 becomes rank 1 overnight: free input, farmed across as many wallets as
somebody cares to generate, and mining at `$0.20`/day per machine of pure profit. The
`$0.07` class is the one that maximises machines per granted dollar.

**Recommendation, as a product rule and not a detector tuning:** granted credits are
spendable on outputs and **not** on machine rental. Outputs are bounded per request and
screened; a rented machine is an unbounded capability. If grants must cover rental, then
rental requires a wallet with a confirmed non-grant deposit. This is **G-5** and it is
cheap to do now and expensive to retrofit after a promotion ships.

---

## 5. Detection, and what it is allowed to look at

Only resource and network shape. Never content, never filesystem, never process
command lines beyond what the provider already exposes.

| Signal | Shape | Catches |
|---|---|---|
| GPU utilisation | Sustained near-ceiling, low variance, for hours | Mining, cracking |
| Interactivity | No SSH session, no notebook kernel activity, for the whole life of a long instance | Both of the above — a human-driven training job has sessions |
| Egress fan-out | Many distinct destination addresses per minute, few bytes each | Scanning |
| Egress ports | Repeated connections on `22`, `23`, `445`, `3389`, `1433`, `5900` to many hosts | Scanning |
| Pool handshakes | Connections to known stratum endpoints and ports (`3333`, `4444`, `5555`, `7777`, `14444`) | Mining, and only the lazy kind |
| Ingress fan-in | Many inbound sources on a non-served port | Proxy, relay |
| Flood shape | Sustained high packet rate, low bytes per packet, to few destinations | DDoS origination |
| Duty-cycling | Utilisation oscillating on a fixed period | Evasion (§2.6) |

### 5.1 One signal never kills, and compute shape never kills

A kill requires **two independent signal families** at `high`, **at least one of them a
network family**, or an operator decision.

The second clause matters. A legitimate training run pins a GPU for hours with nobody
logged in — and so does a miner, and so does a hashcat job. The signal does not distinguish them
because there is no difference in the signal. So `compute` and `interactivity` can raise
an alert for a human and **can never contribute to a kill**, at any strength. A detector
that stopped machines on a pinned GPU would stop paying customers' training runs, and
after the second time somebody would switch it off.

What can kill is network shape, because there the evidence and the abuse are the same
object: a scan *is* its fan-out, a flood *is* its packet rate. Nothing is inferred, so
nothing can be evaded without stopping the abuse.

`abuse/detector.ts` encodes this and `abuse/detector.test.ts` asserts both directions —
that a training run is never killed however long it runs, and that a scanner is. The
second assertion matters as much as the first: the two scan signals belong to separate
families, because a detector that grouped them into one could never stop a scanner.
`abuse/README.md` §2 states what this means for a careful miner.

### 5.2 The telemetry this needs does not exist

Every signal above requires per-instance samples that the compute module does not
currently emit. `abuse/telemetry.ts` defines the interface and the detector is built and
tested against it. **Until compute emits samples, the kill path has no input and
rented-machine abuse is undetected.** That is **G-4**.
