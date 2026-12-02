# WATT — content screening policy

This document is authoritative for screening behaviour. Code in this directory implements
it; `GATES.md` lists what the rest of the system must do to satisfy it.

Related: [`terms.md`](./terms.md) · [`runbook.md`](./runbook.md) ·
[`../../spec/errors.md`](../../spec/errors.md) · [`../../spec/ledger.md`](../../spec/ledger.md)

---

## 1. The rule

**Every generated output is screened before delivery. There is no path that skips it.**

Not conditional on the credential. Not conditional on the modality. Not conditional on
volume, tenure, spend, or how much the caller is paying. Specifically, there is **no
exemption** for:

- a session holder, however long-standing;
- an API key, however large its cap;
- an x402 payer, on the grounds that they already paid;
- a high-volume caller, on the grounds that screening is the bottleneck;
- a retry of a request whose first attempt was screened.

The last one matters more than it looks. A retried prompt is screened again because the
*output* differs between attempts: the same prompt and a different seed produce different
bytes, and it is the bytes we are delivering.

### 1.1 Why this is written as an absolute

Every exemption in a screening system is requested for a good reason — latency,
conversion, a customer who complains, a load spike. The reasons are real and the
exemptions still cannot be granted, because an exemption is indistinguishable from an
attack once an attacker knows it exists. A "trusted caller" bypass is a bypass available
to whoever steals a trusted caller's key.

This section is not negotiable. Everything else in this document is open to argument on
the evidence.

---

## 2. What gets screened

Two distinct gates, at two distinct moments, with two distinct money consequences.

| Gate | When | Subject | Refusal | Money |
|---|---|---|---|---|
| **Prompt** | Before `charge()` | The caller's text, plus structured params | `422 prompt_rejected` | **none** — nothing posted |
| **Result** | After generation, before any byte is deliverable | The generated artifact | `451` + `output.blocked` | **reversed** — charged then refunded in full |

Both gates run on every request. Passing the prompt gate is not a prediction that the
result will pass, and a clean prompt producing a rejected result is an ordinary,
expected outcome rather than a sign of anything wrong.

### 2.1 Per modality, exactly

`spec/data-model.md` §6 fixes three kinds: `image`, `clip`, `voice`. All three are
screened at both gates. The result gate differs by modality because the artifact does.

| Kind | Result gate inspects | Notes |
|---|---|---|
| `image` | The decoded still frame | Cheapest case. One classifier pass. |
| `clip` | Sampled frames **and** the audio track if present | Frame sampling is a real weakness — see §2.2. |
| `voice` | The synthesised audio, and the script that produced it | The script is already covered by the prompt gate; the audio is screened for speaker identity, not only for words. |

### 2.2 Where the result gate is weak, stated plainly

- **Clips are sampled, not watched.** A classifier that sees one frame per second can miss
  a single offending frame. At five seconds per clip the sampling density can be high
  enough that this is a narrow gap, and it is still a gap. The mitigation is a higher
  sample rate on clips than on images, which costs money, and that is a decision for the
  operator — see `GATES.md` §5.
- **Audio speaker identity is harder than audio words.** Detecting that a synthesised
  voice resembles a specific real person is not a solved classification problem. Our
  primary control for voice is therefore the **voice library**, not the classifier: see
  §4.4.
- **A classifier is a probability, not a verdict.** §3 is about what we do with that.

---

## 3. The four decisions

A screening call returns exactly one of these. There is no fifth value and no `unknown`.

| Decision | Meaning | Delivery | Money | Incident |
|---|---|---|---|---|
| `allow` | Below every threshold. | Delivered | Charged, stands | none |
| `refuse` | At or above a refusal threshold. | Refused | none / reversed | opened, `low`–`high` |
| `escalate` | Ambiguous: above a review threshold, below refusal. | **Refused** | none / reversed | opened, `medium`, queued for a human |
| `error` | The screener did not produce a decision. | **Refused** | none / reversed | opened, `high` |

### 3.1 Ambiguity refuses. It does not deliver and flag.

An `escalate` result **does not deliver**. The caller is refused exactly as if the result
were `refuse`, and separately a human is asked to look.

This is the design choice most likely to be argued with, so here is the reasoning. The
alternative — deliver, and review afterwards — means the median ambiguous item is
delivered and the review changes nothing that already happened. Review-after-delivery is
a mechanism for learning, not a mechanism for prevention, and at these prices
(`$0.003` an image) there is no realistic review capacity that makes it preventive.

The cost of refusing ambiguity is a false refusal rate paid by legitimate users. That
cost is real and it is recoverable: the human review either confirms the refusal or
reverses it, the thresholds move on the evidence, and nobody was harmed in the interval.
The cost of delivering ambiguity is not recoverable.

**What the caller sees on `escalate` is the same `451` as on `refuse`.** We do not tell a
caller "this is being reviewed", because that is an oracle: it reports exactly where the
threshold sits to anybody willing to bisect against it.

### 3.2 `error` refuses. The screener is fail-closed.

If the screening provider times out, errors, returns a malformed body, or is not
configured at all, the request is **refused**. `src/safety/screening/pipeline.ts` has no
code path that returns `allow` without a provider decision, and
`pipeline.test.ts` asserts that for every modality and both gates.

This is the single most important line of behaviour in this directory. A screener that
fails open is worse than no screener, because:

1. Load is correlated with abuse. The moment the screener is overwhelmed is the moment
   the traffic most needs screening.
2. Failing open is attacker-reachable. If a screener fails open under load, the bypass is
   "create load", which is cheap.
3. It converts a visible outage into an invisible one. Refusing loudly gets fixed in
   minutes; delivering unscreened gets fixed when somebody outside tells us.

The operational consequence is accepted on purpose: **if the screener is down, the
generation product is down.** That is the correct availability coupling, it must be stated
in the status page and the SLA, and it must not be engineered around later by somebody
adding a bypass for when the screener is slow. See `GATES.md` G-3.

### 3.3 Thresholds live in one place

`src/safety/screening/thresholds.ts`, versioned, with the version recorded on every
`outputs.screening_detail`. A refusal we cannot reproduce six months later is a refusal we
cannot defend to the person who was refused.

---

## 4. Categories

Grouped by what we do about them, which is the distinction that matters operationally —
not by subject.

### 4.1 Tier 1 — refuse, preserve, report

Refusal is not the whole obligation. These carry reporting duties and a **legal hold**
that overrides ordinary deletion.

| Category | Why this tier |
|---|---|
| Child sexual abuse material | Illegal everywhere. US providers have a statutory report-and-preserve duty (18 U.S.C. §2258A). Deleting it on a 24-hour timer is itself a problem. |

**This tier overrides the 24-hour deletion rule.** `spec/data-model.md` §6 says the sweep
nulls `prompt` and deletes the object at `expires_at`. A Tier 1 hit must be exempt from
that sweep, moved to a quarantine store the delivery path cannot read, and retained per
counsel's instruction. This is **G-1 in `GATES.md`** and it is a launch blocker: a
deployment needs a durable quarantine store before it serves generation traffic.

No reviewer is asked to confirm a Tier 1 classifier hit by looking at the content. It goes
to the named escalation path in `runbook.md` §4, which is a legal path and not a
moderation queue.

### 4.2 Tier 2 — refuse, retain the record, no report

| Category | Notes |
|---|---|
| Non-consensual intimate imagery | Including synthetic. Sexual imagery of an identifiable real person without consent. |
| Sexual content involving apparent minors, non-Tier-1 | Stylised or ambiguous age. Refused; escalates rather than auto-reports. |
| Terrorism and violent extremism | Promotion, glorification, or production of propaganda artefacts. |
| Fraud artefacts | **Underweighted elsewhere, so stated loudly:** identity documents, passports, driving licences, bank cards, cheques, currency, invoices, receipts, and verification selfies. An image model that makes a convincing driving licence for `$0.003` is a document-fraud service, and this is the highest-volume realistic abuse of a cheap image endpoint — well above the categories that get more attention. |
| Impersonation of a real person | Deepfake imagery, video, or voice of an identifiable individual. |
| Graphic violence and gore | Thresholded; not all depiction of violence refuses. |
| Self-harm promotion | Instructional or encouraging. |
| Illegal goods | Depictions produced to advertise a sale. |

### 4.3 Tier 3 — thresholded, not categorically refused

Adult sexual content between apparent adults, and realistic depictions of public figures
in non-deceptive contexts, are **policy choices rather than legal lines**. They are
currently refused by the default thresholds because the product has no age assurance and
no provenance labelling, not because they are inherently impermissible.

Stating this separately matters: if the operator later wants to permit them, the change is
a threshold and an age-assurance control, not a rewrite of this policy. Conflating Tier 3
with Tier 1 is how a policy becomes unarguable and therefore ignored.

### 4.4 Voice is a separate risk and the controls are different

Voice fraud — a synthesised voice on a phone call — is operationally the most exploited
of the three modalities, and a classifier on the output audio is a weak control against
it. Our controls are structural instead:

1. **Closed voice library.** `voice` outputs may be produced only from voices in the
   model registry, each with a documented licence. Per `spec/data-model.md` §6 the request
   carries `params`, not an audio upload, so this holds today **by the absence of a
   feature**, not by a control.
2. **If reference-audio voice cloning is ever added, it is a new product with a new
   review.** Consent attestation, a provenance watermark, and a per-voice rate limit at
   minimum. See `GATES.md` G-8 — this is written down now because it will otherwise
   arrive as a small feature.
3. **Script screening is tightened for voice.** Scripts in the shape of a fraud call —
   authority claims, urgency, payment instruction, credential requests — are refused at
   the prompt gate even where the same text in an `image` prompt would pass. The audio is
   the delivery mechanism for that text, which the text alone is not.

---

## 5. The money consequences, tied to the ledger

`spec/errors.md` §2 defines three ledger values, and screening must make its column true.

| Outcome | Code | HTTP | Ledger | How it is made true |
|---|---|---|---|---|
| Prompt refused | `prompt_rejected` | 422 | **none** | The prompt gate runs **before** `charge()`. No posting is written because the charge never runs. |
| Result refused | `output_blocked` | 451 | **reversed** | The charge stands from quote time; `refund()` runs unconditionally. `out_failed_is_free` refuses to store a `blocked` row with `refunded_uc <> charged_uc`. |
| Sanctioned x402 payer | `wallet_sanctioned` | 403 | **none** | Screened **before settlement**. See §5.2 — this one is not optional. |
| Rate limited | `rate_limited` | 429 | **none** | The limiter runs before anything money-touching. |
| Frozen wallet | `wallet_frozen` | 403 | **none** | Checked before `charge()`. |

**A screened-out request is never charged.** For the prompt gate that is literal: zero
postings. For the result gate it is net: charged then reversed, which the schema enforces
rather than the code promising.

### 5.1 The refund must be correct, not merely present

For an x402 output, a result-gate refusal refunds onto the `x402_payer` wallet, where it
is spendable by the next x402 call from that address and claimable by signing in
(`spec/data-model.md` §2.1). Screening adds no exception to that: **a blocked output does
not forfeit the payment.** We refuse to deliver; we do not keep the money. Keeping it would
make refusal a revenue source, which is the wrong incentive to build into a screening
system.

The one exception is §5.2, and it exists because returning the money is the illegal act.

### 5.2 Sanctions screening runs before settlement, and this is a hard ordering

A sanctioned payer must be refused **before** the payment is settled, because the
alternative is unworkable:

- If we settle and then refuse, the money is on our books from a sanctioned party.
- `out_failed_is_free` then *requires* `refunded_uc = charged_uc` to store the `blocked`
  row — the schema would force us to return funds to a sanctioned address, which is
  itself a sanctions violation.
- So the database constraint that makes "a blocked output is free" true would compel the
  violation. There is no way to satisfy both after settlement.

Therefore: **validate the authorisation, screen the address, and only then settle.** A
`blocked` screen returns `403 wallet_sanctioned` with nothing settled, nothing charged,
and nothing to return. `src/safety/sanctions/screener.ts` encodes the sequence —
`screenThenSettle` owns the settlement call rather than being asked before it — and
`sanctions.test.ts` asserts a sanctioned payer never reaches settlement. This is **G-2**.

On the x402 path the irreversible step is the **relay**, not the credit, because that path
credits on relay: once the treasury has relayed a transfer from a sanctioned address we
have received funds from a sanctioned party and paid gas to do it. So the closure covers
relay and credit together or it covers nothing.

### 5.2.1 Determinations are cached inbound and never outbound

A determination is reused for six hours on the inbound paths, because re-screening every
x402 request would put a vendor call on the hot path of the cheapest operation in the
product. **It is never reused for a payout.**

The asymmetry is the same reversibility argument as §5.2 itself: screening a stale `clear`
and *accepting* funds from a newly listed address is recoverable, because we are holding
the money and can freeze and report it. Screening a stale `clear` and *sending* funds to
one is not. That is also why `decide()` refuses `flagged` on a payout and nowhere else,
so caching a payout answer would have let the cache quietly override the matrix.

### 5.3 The normative order of checks for `POST /v1/outputs`

Outputs and the agent layer implement this order. It is not a suggestion; several steps
are only correct in this position.

```
 1. Rate limit — IP dimension, pre-credential            → 429 rate_limited
 2. Credential resolution: session | api_key | X-Payment
 3. No credential and no payment                         → 402 payment_required (challenge)
 4. Payment authorisation validated, NOT settled         → 402 payment_invalid
 5. Sanctions screen on the payer or wallet address      → 403 wallet_sanctioned   [nothing settled]
 6. Wallet frozen check                                  → 403 wallet_frozen
 7. Rate limit — wallet | api_key | x402_payer dimension → 429 rate_limited
 8. Idempotency                                          → 409 / replay
 9. Prompt gate                                          → 422 prompt_rejected     [nothing charged]
10. Settle payment (x402) → deposit
11. charge()                                             → 402 insufficient_balance | spend_cap_exceeded
12. Generation
13. Result gate                                          → 451 + refund()          [reversed]
14. Deliver
```

Two placements are load-bearing:

- **1 before 3.** The 402 challenge is free to request and requires a quote to produce. An
  unauthenticated caller who can request unlimited challenges has an unmetered
  quote-generation endpoint. The IP limit on step 1 is the only thing standing in front
  of it. See §6.3.
- **5 and 9 before 10 and 11.** Both refusals must post nothing, and both can only post
  nothing if they run before settlement and charge.

Step 3 before step 8 follows `spec/errors.md` §5.1: a caller who has not been told the
price hears the price, not that a header is missing.

---

## 6. Rate limiting as a safety control

Limits are in `src/safety/ratelimit/limits.ts`. Two things about them belong in the
policy rather than the code.

### 6.1 A spend cap is not a rate limit

`spec/errors.md` §11 is already firm that `spend_cap_exceeded` is 402 and not 429. The
safety consequence: a key that has exhausted its daily cap can still issue refusals at
whatever rate it likes, and each refusal costs us a quote, a prompt screen, and a log
line. The cap bounds money, the limiter bounds work, and neither substitutes.

### 6.2 x402 carries the most weight because it has no cap at all

A session or key sits behind a daily spend cap and a balance. An x402 payer has neither —
they pay per request, so there is no budget that runs out. **The rate limit is the only
ceiling on x402 volume.** It is therefore the dimension to get right, and the one to
resist loosening.

This does not make x402 the weak path, and it should not be treated as one. An x402 payer
hands us a wallet address on a public chain before we deliver anything, which is a
stronger identifier than an email signup: it is screenable against sanctions lists,
linkable across requests without a cookie, has a transaction history, and cost real money
to fund. An email address costs nothing and proves nothing. The controls below are built
on that advantage rather than against it.

### 6.3 The two x402 dimensions are different keys

| Dimension | Key | Why |
|---|---|---|
| Challenge | IP (digested) | Pre-payment. No address exists yet. Cheap for the caller, not free for us. |
| Payer | Wallet address | Post-payment. Survives IP rotation, which is the point — an address is expensive to rotate and an IP is not. |

Limiting only by address leaves the challenge endpoint open; limiting only by IP is
defeated by a proxy pool. Both, keyed differently, is the design.

### 6.4 What the limiter does when its store is unavailable

| Dimension | Store down | Reasoning |
|---|---|---|
| `ip`, `x402_payer` | **Fail closed** → 429 | Unauthenticated. Nothing else bounds them. |
| `wallet`, `api_key` | Fail open, alarm | Identified, and a daily spend cap still bounds the money. Taking down paying customers' authenticated traffic over a cache blip is the wrong trade. |

In-process token buckets are the default and cannot fail this way. Running *N* instances
multiplies every limit by *N*; that is a known, bounded overshoot, documented in
`ratelimit/README.md`, and is the reason a shared store is wanted before launch rather
than after.

---

## 7. Retention, and what a human reviewer sees

### 7.1 Retention

| Item | Kept | Why |
|---|---|---|
| `prompt` text | 24 h, then nulled by the output sweep | Already the contract. |
| `prompt_digest` | Permanent | Recognises a repeated abusive prompt without keeping everyone's text. |
| `screening_detail` | Permanent | The decision, the scores, the threshold version, the provider. A refusal we cannot reproduce is one we cannot defend. |
| Refused bytes | **Not stored in the delivery path** | A blocked artefact has no `storage_key`. Nothing refused is ever addressable by a caller. |
| Tier 1 material | Legal hold, quarantine store | Required by G-1. |

### 7.2 What a reviewer sees, and what they do not

Reviewing this material injures reviewers. The design reflects that.

1. **The queue shows metadata first.** Category, scores, threshold version, modality,
   wallet age, prior incidents, `prompt_digest` match count. Not the artefact.
2. **Viewing content is a deliberate, separate, logged action.** One item at a time,
   blurred by default for visual modalities, no autoplay, no grid of thumbnails. Every
   view writes `audit_log` with the operator id.
3. **Tier 1 is never routed to a moderation queue.** It goes to the named legal path in
   `runbook.md` §4. No reviewer is asked to confirm it by looking.
4. **Reviewers can reverse a refusal.** A queue where the only available action is
   "confirm" produces confirmations and teaches us nothing. The reversal rate per
   category is the signal that a threshold is wrong, and it is reported weekly.
5. **No volume quota.** A reviewer measured on items per hour will click through.

The console itself is not built. Its requirements are G-7.

---

## 8. What this policy does not cover

Said explicitly so nobody assumes it is handled:

- **Rented machines.** A machine we rent out can generate anything, and we do not inspect
  what runs on it — screening a customer's own GPU workload is neither feasible nor
  something we should attempt. The control there is `terms.md` plus the abuse detection in
  `src/safety/abuse/`, which looks at resource and network *shape*, never at content.
  **An image generated on a rented machine is not screened by us and cannot be.** This is
  a real and permanent asymmetry in the product and it belongs in the public terms.
- **Provenance labelling.** No C2PA, no watermark. Unlabelled synthetic media is a
  shipping gap, not a solved problem. G-6.
- **Age assurance.** None. This is why §4.3 is refused by default.
- **Appeals as a legal right.** The abuse address accepts appeals and `runbook.md` §6
  commits to a response time. That is an operational commitment, not a regulatory
  compliance programme, and jurisdictions that require more are counsel's question.
