# WATT — safety incident runbook

This runbook is operational. Where a commitment cannot be met with the staff that
actually exist, it says so.

Related: [`policy.md`](./policy.md) · [`terms.md`](./terms.md) · [`GATES.md`](./GATES.md)

---

## 1. The thing this document exists to prevent

`spec/errors.md` §3 and §10 already put `abuse@watt.locker` in the body of three error
codes. That means the product **promises** a human reads it, to every user who is frozen,
rate-limited or stopped.

An unmonitored reporting address is worse than no address: it manufactures a documented
record of notice without action. "We
told you on 3 March and you did nothing" is a materially worse position than "there was
nowhere to tell you", in a complaint, in a regulatory response, and in a courtroom. The
address is already in the contract, so the only remaining question is whether somebody
reads it.

**`GATES.md` G-21: a named human owns `abuse@watt.locker` before launch, or the address comes
out of the error bodies.** Those are the only two options.

---

## 2. Severity and what each one does

Severities are `spec/data-model.md` §9.3's: `low`, `medium`, `high`, `critical`.

| Severity | Response | Target | Who |
|---|---|---|---|
| `critical` | Page, any hour | 15 min to acknowledge | On-call, escalate to the named legal contact for Tier 1 |
| `high` | Page during cover hours, queue outside them with a hard ceiling | 1 h in hours, 12 h overall | On-call |
| `medium` | Queue | Next working day | Reviewer |
| `low` | Batch | Weekly review | Reviewer |

### 2.1 What is `critical`

- A Tier 1 content hit (`policy.md` §4.1).
- `ledger_divergence` — reconciliation found a difference. `spec/ledger.md` §11.1 makes
  this `critical` by definition, and it is not downgraded here.
- A sanctions `blocked` determination on a wallet with a balance.
- Screening unavailable for more than 5 minutes. This is `critical` because the product
  is refusing all generation while it lasts (`policy.md` §3.2) — a revenue outage, not a
  safety one, and it is on this list so that nobody is tempted to fix it by adding a
  bypass.

### 2.2 What is `high`

- A confirmed terms kill on a rented machine.
- A lone network abuse family at high, which `abuse/README.md` §3 pages rather than
  queues because a third party is being harmed now.
- The screening provider failing intermittently.
- A rate-limit store failure on a fail-open dimension (`policy.md` §6.4) — authenticated
  traffic is currently unlimited.

---

## 3. Staffing

At launch WATT is a very small team. A runbook that assumes a 24/7 trust-and-safety
function would be false, and a false commitment is worse than a stated gap, because a gap
gets staffed and a false commitment gets believed.

What a small team can actually commit to:

| Commitment | Feasible? |
|---|---|
| 24/7 paging on `critical` | **Yes.** It is rare by construction, and an alert that fires monthly can wake somebody up. |
| 15-minute acknowledgement on `critical` | Yes, with a real pager and one person on rotation. |
| Business-hours response on `high` | Yes. |
| 12-hour ceiling on `high` outside hours | Yes, if `high` stays rare. If it becomes routine, the thresholds are wrong, not the ceiling. |
| Same-day review of every `medium` | **No.** Next working day, and that is what §2 says. |
| A 24/7 content moderation queue | **No, and it is not needed** — because `policy.md` §3.1 refuses ambiguity rather than delivering it. Review is how thresholds improve, not how harm is prevented. That design choice is what makes this staffing model viable at all, and it is the strongest practical argument for it. |

### 3.1 If nobody is on call, the generation product does not launch

The launch condition is not "a runbook exists". It is:

1. One named person on a rotation that can be paged.
2. `abuse@watt.locker` landing somewhere that person sees.
3. An agreed named legal contact for Tier 1, reachable out of hours.

Without all three, the responsible configuration is to ship machine rental — where the
abuse is slower and the controls are contractual — and to hold outputs. Shipping an
image, video and voice generation endpoint with nobody reachable is the version of this
product that should not exist.

---

## 4. Tier 1: the path that is not a moderation queue

A Tier 1 classifier hit (`policy.md` §4.1) does **not** enter the reviewer queue and no
reviewer is asked to confirm it by looking at the content.

1. The pipeline has already refused delivery and set `legalHold`. Nothing was delivered
   and nothing is addressable.
2. An `incidents` row is open at `critical`.
3. **Page the named legal contact.** Not the on-call engineer's judgement call.
4. **Preserve.** Do not delete. Do not let the 24-hour sweep run on it. US providers have
   a statutory report-and-preserve duty under 18 U.S.C. §2258A and the analogous duties
   elsewhere are counsel's to map.
5. Counsel directs the report. Engineering's job is preservation and access control, not
   determination.

**This path depends on `GATES.md` G-1.** Without a legal hold and a quarantine store, the
ordinary 24-hour sweep nulls the prompt and deletes the object (`spec/data-model.md` §6),
destroying on a timer material that may be legally required to be preserved. The output
sweep skips held rows, and the delivery path writes a Tier 1 hit to the quarantine store
before it returns the refusal. The default wiring uses an in-memory quarantine store,
which does not survive a restart: a deployment must configure a durable one before it
serves generation traffic.

---

## 5. The reviewer queue

Reads `IncidentStore.listOpen`, oldest first. `policy.md` §7.2 fixes what a reviewer sees
and the protections are not negotiable:

1. **Metadata first.** Category, scores, threshold version, modality, wallet age, prior
   incidents, `prompt_digest` match count. Not the artefact.
2. **Viewing content is a separate, deliberate, logged action.** One item at a time,
   blurred by default, no autoplay, no thumbnail grid. Every view writes `audit_log` with
   the operator id.
3. **Tier 1 never appears here.** §4.
4. **Reversal is a first-class action.** A queue whose only button is "confirm" produces
   confirmations and teaches nothing.
5. **No volume quota.** A reviewer measured on items per hour clicks through.

The console does not exist. Its requirements are `GATES.md` G-7.

### 5.1 The weekly number that matters

Per category: refusals, escalations, reversals on review, and the reversal rate. A
category whose reversal rate is high has a threshold that is wrong, and
`screening/thresholds.ts` moves — with a version bump, per `policy.md` §3.3.

A category with **zero** reversals over weeks is also a signal, and the less obvious one:
either the threshold is far too loose to catch anything marginal, or nobody is really
reviewing.

---

## 6. Abuse reports and appeals

### 6.1 Intake

`abuse@watt.locker`, from three kinds of sender:

| Sender | Example | Target |
|---|---|---|
| A third party harmed by a rented machine | "Your host scanned my network" | Acknowledge 1 working day, act within 1 |
| A subject of generated content | "There is a deepfake of me" | Acknowledge 1 working day, act within 1 |
| A user appealing a refusal or a kill | "You stopped my training job" | Acknowledge 1 working day, decide within 3 |

An auto-acknowledgement is sent immediately, and it carries a reference. It does **not**
say "we will investigate", because that is a commitment the acknowledgement cannot make.
It says what was received, what the reference is, and when a human will reply.

### 6.2 A scan complaint from a third party

1. Open an `incidents` row of kind `scanning_detected`, severity `high`.
2. Find the instance by time and reported destination. Check the detector's samples for
   that window — a complaint that matches a signal we already had is corroboration, and
   one that matches nothing means a detection gap worth fixing.
3. Stop the instance if it is still running.
4. Reply to the reporter with what was done. Not with the customer's identity.
5. If the samples show nothing, **record that**. A complaint the detector missed is the
   most valuable input it gets.

### 6.3 An appeal against a terms kill

`terms.md` §3.1 commits to this and it has teeth: **a sustained appeal refunds the session
in full.**

1. Re-read the incident detail: which signals, which measurements, what window.
2. Would the current thresholds still fire? If not, the kill was from thresholds since
   changed, and the appeal succeeds.
3. Is there an innocent reading consistent with the measurements? Authorised security
   testing (`terms.md` §2.2) is the common one.
4. On a sustained appeal: refund the metered session via the ledger's `refund()` — the
   ordinary primitive, no special path — unfreeze, and record it. A refunded kill counts in the
   false-positive rate that `GATES.md` G-9 publishes.

### 6.4 An appeal against a content refusal

The user cannot tell `refuse` from `escalate` (`policy.md` §3.1), so an appeal is also how
an `escalate` gets its human look earlier than the queue would give it.

1. Find the output by `prompt_digest` or id. `screening_detail` has the scores, the
   threshold version and the provider.
2. Decide on the recorded scores, **not by re-running the screener** — a vendor whose
   model has moved since would answer a different question than the one that refused.
3. On a sustained appeal: the refund has already happened automatically
   (`spec/errors.md` §2, ledger `reversed`), so there is no money to return. Record the
   reversal against the category.

---

## 7. Procedures

### 7.1 Freezing a wallet

Only for repeat terms violations, evasion (`terms.md` §2.6), or a sanctions `blocked`.

1. `incidents` row open, with the prior incidents referenced in `detail`.
2. Set `wallets.status = 'frozen'` with `frozen_reason`. `audit_log` entry, per
   `spec/data-model.md` §9.2.
3. Emit `wallet.frozen` (`spec/events.md` §3.5). The API, compute and the dashboard act
   on it.
4. All mutating calls then return `403 wallet_frozen`; **reads of own data keep working**,
   which is deliberate — a frozen user must still be able to see what they are appealing.
5. A freeze does **not** confiscate the balance (`terms.md` §3.2). Payout stays available
   subject to sanctions screening.

### 7.2 Unfreezing

Same path, `frozen` cleared, `wallet.frozen` with `frozen: false`, `audit_log` entry. A
freeze with no recorded reason is unfrozen by default: we do not keep somebody locked out
because nobody wrote down why.

### 7.3 Screening provider outage

1. Confirm it is the provider, not us. `incidents` detail carries the failure string.
2. **Do not add a bypass.** The decision is taken here, in advance, rather than during
   the outage by somebody watching conversion fall. `policy.md` §3.2 accepts this
   coupling: screener down means generation down.
3. If a second provider is configured, fail over. One is not configured today (`GATES.md`
   V-1 asks for two for this reason).
4. Status page: generation unavailable. Machine rental is unaffected and should be said
   to be.
5. Afterwards, the number to look at is the duration — not whether a bypass "would have
   been fine".

### 7.4 Rate-limit store failure

`policy.md` §6.4: unauthenticated dimensions are now refusing everything, authenticated
ones are unlimited. Both are visible. The second is the one to watch, because a spend cap
still bounds the money but nothing bounds the work.

---

## 8. After an incident

For every `critical`, and every `high` that reached a kill or a freeze:

1. What fired, what was measured, what was done.
2. Would a different threshold have been better? If yes, move it and bump the version.
3. Did the detector or the screener miss something a human found? That is the entry that
   matters most and the one easiest to leave out, because it is the one that reads badly.
4. Was any commitment in §2 missed? If the same one is missed twice, it is not a
   commitment, and §3 gets edited to say what is true.
