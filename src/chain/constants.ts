/**
 * Robinhood Chain, and the two assets WATT settles in.
 *
 * Every figure here is frozen in the spec, not chosen here. The chain is
 * `eip155:4663` (`spec/openapi.yaml` `PaymentRequirement.network`), the settlement asset
 * is USDG, not USDC (`AssetSymbol`), and the confirmation depth is 12
 * (`spec/data-model.md` §8.2).
 *
 * `test/harness/chain.ts` declares the same three values and the tests assert that they
 * agree, so a change in one place fails CI instead of producing a server that credits
 * at a depth the harness does not test.
 */

/** Robinhood Chain. */
export const CHAIN_ID = 4663;

/** CAIP-2, the form that goes in an x402 challenge. */
export const CAIP2_NETWORK = 'eip155:4663';

/** A deposit credits at this depth, not on detection. `spec/data-model.md` §8.2. */
export const CONFIRMATION_DEPTH = 12;

export const ASSETS = ['USDG', 'ETH'] as const;

export type Asset = (typeof ASSETS)[number];

export function isAsset(value: unknown): value is Asset {
  return typeof value === 'string' && (ASSETS as readonly string[]).includes(value);
}

/** Base units per whole unit, as an exponent. USDG has 6, ETH has 18. */
export const ASSET_DECIMALS: Record<Asset, number> = { USDG: 6, ETH: 18 };

/**
 * Micro-credits per whole USDG, and the rate source that names it.
 *
 * One USDG is one credit is one dollar. The rate is a constant, not an oracle read,
 * because an oracle-priced stablecoin can credit the wrong amount during an outage
 * (`spec/data-model.md` §8.2, `fixed:usdg`). The rate is still stored on every deposit
 * row, so if it ever stops being one-to-one the old deposits keep the rate that priced
 * them.
 */
export const USDG_UC_PER_WHOLE_UNIT = 1_000_000;

export const USDG_RATE_SOURCE = 'fixed:usdg';

/** `spec/ledger.md` §2: $5 and $1,000 per top-up. */
export const MIN_TOPUP_UC = 5_000_000;
export const MAX_TOPUP_UC = 1_000_000_000;

/** `spec/openapi.yaml` `/v1/topups/intents`: intents expire after 15 minutes. */
export const TOPUP_INTENT_TTL_MS = 15 * 60 * 1000;

/** `spec/errors.md` §6.1: how long an x402 challenge stays answerable. */
export const X402_MAX_TIMEOUT_SECONDS = 120;

/** The one resource x402 gates. Outputs only, never machine rental. */
export const X402_RESOURCE = '/v1/outputs';

/* ------------------------------------------------------------------- formats */

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const BASE_UNITS = /^[0-9]{1,78}$/;

/**
 * Addresses are compared, indexed and stored lowercase.
 *
 * `spec/data-model.md` §1.6 and the `char(42)` `CHECK (address ~ '^0x[0-9a-f]{40}$')`
 * constraints depend on this. `deposits_authorization` is a unique index on
 * `(authorizer, authorization_nonce)`, so one authorisation presented with a checksummed
 * address and again in lowercase must collide, or the replay guard does not hold.
 */
export function normalizeAddress(value: unknown, field = 'address'): string {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) {
    throw new Error(`${field} must be a 20-byte EVM address`);
  }
  return value.toLowerCase();
}

export function isEvmAddress(value: unknown): boolean {
  return typeof value === 'string' && EVM_ADDRESS.test(value);
}

/** A 32-byte value, lowercase hex, `0x`-prefixed. Nonces and hashes. */
export function isHex32(value: unknown): boolean {
  return typeof value === 'string' && HEX32.test(value);
}

/**
 * An on-chain amount: a decimal string of base units.
 *
 * `spec/ledger.md` §2.3: never a JS number, never a float, never a scaled decimal. An
 * 18-decimal amount does not fit a double, and arithmetic on it belongs only in the one
 * place that converts it to credits.
 */
export function isBaseUnits(value: unknown): boolean {
  return typeof value === 'string' && BASE_UNITS.test(value);
}

export function assertBaseUnits(value: unknown, field: string): string {
  if (!isBaseUnits(value)) {
    throw new Error(`${field} must be a decimal string of base units`);
  }
  return value as string;
}
