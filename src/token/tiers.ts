/**
 * What holding $WATT lets a wallet do here.
 *
 * The token's contract has no owner and no function of ours, so nothing is built into
 * it. This module reads `balanceOf` for the wallet a customer signed in with and turns
 * the balance into a tier. A tier raises one limit: how many machines the wallet may run
 * at once. The customer sends nothing and locks nothing, and this deployment holds no
 * $WATT for anybody.
 *
 * ## The rules
 *
 * - Read at the moment it matters. The balance is read when a machine is requested,
 *   not only when the page loads, and an answer is kept for at most a minute. A wallet
 *   that sells its tokens keeps the machines it already has and starts no more than its
 *   new balance allows.
 * - A read that fails never stops a rental. If the chain does not answer, the last
 *   answer for that wallet is used while it is under ten minutes old. After that the
 *   wallet has no tier and the default limit of one machine applies.
 * - Whole tokens, as integers. Balances are 18-decimal base units and are compared
 *   as `bigint`. Nothing here is a float, and nothing here is a price.
 *
 * Configured by `WATT_TOKEN_TIERS`; see `readTokenTiersFromEnv`.
 */

import { MAX_LIVE_SLOTS } from '../compute/store.ts';

/** Watt App (WATT) on Robinhood Chain. Fixed supply, no owner. `docs/token/README.md`. */
export const WATT_TOKEN_ADDRESS = '0xe7f2fd9c17ec5488358d41b44e5526f748e0063a';
export const WATT_TOKEN_DECIMALS = 18;

/** How long one wallet's balance is served without asking the chain again. */
export const BALANCE_TTL_MS = 60_000;
/** How long the last good answer stands in for a chain that is not answering. */
export const BALANCE_STALE_MS = 600_000;

export type Tier = {
  readonly name: string;
  /** Whole tokens, inclusive. */
  readonly minTokens: number;
  /** Machines the wallet may run at once. */
  readonly machineLimit: number;
};

/** The cuts a deployment starts with, lowest first. */
export const DEFAULT_TIERS: readonly Tier[] = [
  { name: 'bronze', minTokens: 100_000, machineLimit: 2 },
  { name: 'silver', minTokens: 500_000, machineLimit: 3 },
  { name: 'gold', minTokens: 2_000_000, machineLimit: 5 },
];

/**
 * `name:min_tokens:machines`, comma separated: `bronze:100000:2,silver:500000:3`.
 *
 * A malformed table is refused rather than repaired, because it is a commitment to
 * customers. Names are lowercase words, the cuts rise, the limits rise with them, and no
 * limit is above what the database allows.
 */
export function parseTiers(text: string): readonly Tier[] {
  const tiers = text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => {
      const match = /^([a-z][a-z0-9_-]{0,23}):([1-9][0-9]{0,11}):([1-9][0-9]?)$/.exec(part);
      if (match === null) {
        throw new Error(`WATT_TOKEN_TIERS: "${part}" is not name:min_tokens:machines`);
      }
      return {
        name: match[1]!,
        minTokens: Number.parseInt(match[2]!, 10),
        machineLimit: Number.parseInt(match[3]!, 10),
      };
    });
  if (tiers.length === 0) throw new Error('WATT_TOKEN_TIERS names no tier');
  tiers.forEach((tier, index) => {
    if (tier.machineLimit < 2 || tier.machineLimit > MAX_LIVE_SLOTS) {
      throw new Error(
        `WATT_TOKEN_TIERS: ${tier.name} allows ${String(tier.machineLimit)} machines; a tier allows 2 to ${String(MAX_LIVE_SLOTS)}`,
      );
    }
    const below = tiers[index - 1];
    if (below !== undefined && (tier.minTokens <= below.minTokens || tier.machineLimit < below.machineLimit)) {
      throw new Error(`WATT_TOKEN_TIERS: ${tier.name} must ask for more than ${below.name} and allow no less`);
    }
    if (tiers.findIndex((other) => other.name === tier.name) !== index) {
      throw new Error(`WATT_TOKEN_TIERS: ${tier.name} is listed twice`);
    }
  });
  return tiers;
}

/** The highest tier the balance reaches, or null. `tiers` is lowest first. */
export function tierFor(tiers: readonly Tier[], wholeTokens: bigint): Tier | null {
  let reached: Tier | null = null;
  for (const tier of tiers) {
    if (wholeTokens >= BigInt(tier.minTokens)) reached = tier;
  }
  return reached;
}

export type Standing = {
  /** Whole tokens, rounded down, as a decimal string. Null when no read has ever worked. */
  readonly balanceTokens: string | null;
  readonly tier: Tier | null;
  /** One, or the tier's limit. */
  readonly machineLimit: number;
  /** When the chain gave the balance this was worked out from. Null with no read. */
  readonly readAt: string | null;
};

export type TokenTiers = {
  readonly tokenAddress: string;
  readonly tiers: readonly Tier[];
  /** Never throws: a chain that does not answer is a wallet with no tier. */
  standingOf(walletAddress: string): Promise<Standing>;
};

export type TokenTiersOptions = {
  readonly rpcUrl: string;
  readonly tokenAddress?: string;
  readonly tiers?: readonly Tier[];
  readonly now: () => Date;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly log?: (line: Record<string, unknown>) => void;
};

const NO_TIER: Standing = { balanceTokens: null, tier: null, machineLimit: 1, readAt: null };
const BALANCE_OF = '0x70a08231';
const UNIT = 10n ** BigInt(WATT_TOKEN_DECIMALS);
/** Addresses whose answer is kept. Past this the oldest are dropped. */
const MAX_KEPT = 5_000;

export function tokenTiers(options: TokenTiersOptions): TokenTiers {
  const doFetch = options.fetch ?? fetch;
  const tokenAddress = (options.tokenAddress ?? WATT_TOKEN_ADDRESS).toLowerCase();
  const tiers = options.tiers ?? DEFAULT_TIERS;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const kept = new Map<string, { at: number; standing: Standing }>();

  const read = async (address: string): Promise<bigint> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(options.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ to: tokenAddress, data: `${BALANCE_OF}${address.slice(2).padStart(64, '0')}` }, 'latest'],
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      /* Exactly one 32-byte word. `0x` alone is what a call to an address with no
       * contract returns, and reading that as zero would hide a wrong token address. */
      if (typeof body.result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(body.result)) {
        throw new Error('balanceOf did not return one word');
      }
      return BigInt(body.result);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    tokenAddress,
    tiers,
    async standingOf(walletAddress) {
      const address = walletAddress.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(address)) return NO_TIER;

      const now = options.now().getTime();
      const last = kept.get(address);
      if (last !== undefined && now >= last.at && now - last.at < BALANCE_TTL_MS) return last.standing;

      try {
        const whole = (await read(address)) / UNIT;
        const tier = tierFor(tiers, whole);
        const standing: Standing = {
          balanceTokens: whole.toString(),
          tier,
          machineLimit: tier?.machineLimit ?? 1,
          readAt: new Date(now).toISOString(),
        };
        kept.delete(address);
        kept.set(address, { at: now, standing });
        if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
        return standing;
      } catch (error: unknown) {
        options.log?.({
          level: 'warn',
          event: 'token.balance_unread',
          reason: error instanceof Error ? error.message : String(error),
        });
        if (last !== undefined && now >= last.at && now - last.at < BALANCE_STALE_MS) return last.standing;
        return NO_TIER;
      }
    },
  };
}

/**
 * The deployment's tiers, or null when it has none.
 *
 * `WATT_TOKEN_TIERS` unset or empty is the default table. `off` turns tiers off: every
 * wallet has one machine and the chain is never asked. Anything else is parsed, and a
 * table that does not parse stops the boot.
 */
export function readTokenTiersFromEnv(
  env: Record<string, string | undefined>,
  options: Omit<TokenTiersOptions, 'tiers' | 'tokenAddress'>,
): TokenTiers | null {
  const text = (env['WATT_TOKEN_TIERS'] ?? '').trim();
  if (text.toLowerCase() === 'off') return null;
  return tokenTiers({ ...options, tiers: text === '' ? DEFAULT_TIERS : parseTiers(text) });
}
