# `src/safety/abuse`

Detection and a kill path for abuse of a rented machine. Terms are in
[`../terms.md`](../terms.md); the economics that shaped this module are in §4 of that
file.

## 1. What this module does and does not look at

Resource and network **shape** only: utilisation, session counts, byte and packet counts,
and counts of distinct destinations. No filesystem, no process command lines, no packet
payloads, and — deliberately — **no destination addresses**. A list of every host a
customer connected to is a profile of their work, and `terms.md` §1 promises we do not
read their work. Counts of distinct destinations give the fan-out shape without the
profile.

Having the addresses would make scan detection much easier. Leaving them out is a
deliberate trade.

## 2. A competent miner is not detectable

**Compute shape cannot distinguish abuse from legitimate work.** A pinned GPU, flat
utilisation, no interactive session, for hours — that is a miner. It is also a hashcat
job. It is *also* exactly what a legitimate overnight training run looks like, which is a
thing we are selling. There is no threshold that separates them because there is no
difference in the signal.

So in `detector.ts` the `compute` and `interactivity` families **cannot contribute to a
kill at all**, at any strength. They raise an alert and a human decides. A detector that
killed on a pinned GPU would stop paying customers' training runs, and it would soon be
switched off.

**The only near-dispositive mining signal is a pool handshake**, and it is trivially
evaded: a private pool, or a proxy, on 443, over TLS, looks like ordinary HTTPS. So:

> We can detect a careless miner. We cannot detect a careful one, and we should not claim
> to.

Two things make that acceptable.

1. **`terms.md` §4.1: mining at our prices loses money by roughly an order of
   magnitude.** Honest-rate mining is not a threat we need to defeat, because the
   economics already defeat it. The residual risk is concentrated in cases where the
   input cost is zero — granted credits, a stolen API key, a compromised wallet — and
   those are better addressed by the grant rule (`terms.md` §4.3, `GATES.md` G-5) and by
   credential protection than by resource telemetry.
2. **Scanning, proxying and flooding *are* reliably detectable**, because the evidence
   and the abuse are the same object. A scan *is* its fan-out. A flood *is* its packet
   rate. There is nothing to infer, so there is nothing to evade without ceasing the
   abuse. And by `terms.md` §4.2 those are the higher-value abuses anyway.

The conclusion: **network shape is the control that matters, not GPU utilisation.**

## 3. What can stop a machine

| Condition | Action |
|---|---|
| Two independent families at high, at least one of them network, with enough observation | **kill** |
| Two independent families at high, not enough observation yet | alert, `high` |
| One network family at high | alert, **`high`** — paged, because somebody else is being harmed now |
| Compute shape only, however strong | alert, `medium` — a human decides |
| One signal at medium | watch, no incident |

A single family never kills (`terms.md` §5.1). A lone network family is paged rather than
queued, because the difference between `high` and `medium` is whether a human looks in
minutes or next week.

**Observation minimums** stop a thirty-second spike from stopping a machine: 15 minutes
and 5 samples ordinarily, 5 minutes for scanning and flooding, where the victim is a
third party and acting fast beats being sure.

## 4. Two independent families means two measurements that fail differently

The grouping in `SIGNAL_FAMILY` decides what counts as corroboration, so it is the part
to get right. The test is whether two signals can be wrong for the same reason.

`sustained_compute` and `duty_cycling` are both the GPU meter, so they share a family:
seeing both is one observation. `scan_fanout` (how many hosts) and `scan_admin_ports`
(which ports) are different measurements — fan-out alone can be a CDN warm-up, admin-port
traffic alone can be legitimate remote management — so they are separate families.

Grouping both scan signals into one family would make it impossible for the detector to
stop a scanner: one family, so never two. `detector.test.ts` therefore asserts that a
scanner *is* killed, alongside the tests that assert a training run is not.

## 5. None of it runs yet

`telemetry.ts` declares the samples the detector needs, and `src/compute/**` does not
emit them. The detector is built and tested against the interface, and the wiring is
**`GATES.md` G-4**.

Until compute emits samples, the kill path has no input and **rented-machine abuse is
undetected**. The detector passing its tests is not the same as the control existing.
