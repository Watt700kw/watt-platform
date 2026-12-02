# `src/safety/ratelimit`

Four dimensions: **wallet, API key, IP, x402 payer**. Plus a fifth key for a different
moment — the pre-payment x402 challenge. Policy is in
[`../policy.md`](../policy.md) §6; this file covers the two operational facts that belong
next to the code.

## 1. Running more than one instance multiplies every limit

The default store is in-process. It cannot fail, needs no dependency, and is exactly
right for one process. Running *N* API instances behind a load balancer means a caller
spread across them sees up to *N* times every number in `limits.ts`.

That is a **known, bounded overshoot and not a correctness bug**: the limits still hold
per instance, and the product of the two is still a ceiling.

It is also the reason a shared store is wanted **before** launch rather than after:
not because the limiter is wrong, but because the x402 dimension is the only ceiling on
x402 volume (`policy.md` §6.2) and an *N*-times-looser ceiling on the one dimension with
no spend cap behind it is a real loosening. `GATES.md` G-15.

`LimitStore` is the whole interface a shared implementation has to satisfy: one integer
per key, `get` and `set`. `policy.md` §6.4 fixes what happens when it is unavailable, and
`Limiter` applies that rather than leaving it to the store — unauthenticated dimensions
fail closed, identified ones fail open and alarm.

## 2. The x402 challenge budget is credited back on settlement

The x402 flow is: request with no credential → `402` carrying the price → **identical
request again** with `X-Payment`. So every paid output costs one challenge *and* one paid
request. Two naive designs both fail:

| Design | Why it fails |
|---|---|
| Challenge limit tighter than the payer limit | Caps paid x402 throughput at the challenge rate. A legitimate agent paying for 120 outputs a minute cannot get 120 prices a minute, so the tighter limit silently becomes the real one — and it throttles the paying customer, not the attacker. |
| Challenge limit as loose as the payer limit | Leaves an unauthenticated endpoint that produces a priced quote for free, at the payer rate, to anybody. Generating a challenge is not free for us: it needs a model lookup and a quote. |

So the challenge bucket is **debited when a `402` is issued and credited back when the
matching payment settles**. A caller who pays for what they ask the price of consumes
approximately none of it; a caller who asks for prices and never pays exhausts it at the
burst. The limit can then be generous without the endpoint being free.

`Limiter.credit` floors the arrival time at now, so crediting a key that has consumed
nothing cannot bank a burst for later. `limiter.test.ts` asserts all three properties.

**The settlement path must call `credit`**, or the mechanism silently reverts to the
first failed design above, throttling paying agents. That is `GATES.md` G-16.

## 3. Why GCRA and not a token bucket

See the header comment in `limiter.ts`. Short version: exact integer arithmetic, a real
`retry_after_seconds` for the error envelope, and one integer per key.

One detail, because it is an easy off-by-one: the delay tolerance is
`(burst - 1) × interval`, not `burst × interval`. The first request is admitted at its
own arrival time, so a tolerance of `burst` intervals admits `burst + 1` requests at
once. A limiter advertised as 40 that admits 41 makes `details.limit` wrong, so the test
pins the exact count for every rate in the table.
