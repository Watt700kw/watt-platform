/**
 * The numbers `spec/ledger.md` §2 freezes.
 *
 * Separate from `money.ts` so that the figures and the arithmetic can be read on their
 * own, and so that a module needing a limit does not pull in the whole money surface.
 */

/** `Number.MAX_SAFE_INTEGER` micro-credits is about $9.007 billion. §2. */
export const MAX_UC = Number.MAX_SAFE_INTEGER;

/** One credit is one US dollar. */
export const UC_PER_CREDIT = 1_000_000;

export const SECONDS_PER_HOUR = 3600;

/** $5, the minimum top-up. §2. */
export const MIN_TOPUP_UC = 5_000_000;

/** $1,000, the maximum top-up and the maximum daily spend cap. §2, and `api_keys_cap_range`. */
export const MAX_TOPUP_UC = 1_000_000_000;

/** Ten minutes of runway. The low-balance warning threshold. §10.1. */
export const LOW_BALANCE_SECONDS = 600;

/** Idempotency records are kept seven days. §6.1, and `idempotency_keys.expires_at`. */
export const IDEMPOTENCY_RETENTION_DAYS = 7;

/** A nonce lives 120 seconds. `spec/data-model.md` §2.2. */
export const NONCE_TTL_SECONDS = 120;

/** A session lives 30 days, sliding on use at most once per hour. §2.3. */
export const SESSION_TTL_DAYS = 30;
export const SESSION_SLIDE_INTERVAL_MS = 3_600_000;

/** Robinhood Chain. Any other chain id is rejected at launch. */
export const CHAIN_ID = 4663;
