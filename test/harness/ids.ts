/**
 * Prefixed ULIDs, per `spec/data-model.md` §1.1.
 *
 * Deterministic by default: a test that fails prints the same ids every run, and a
 * fixture can be compared byte-for-byte. Pass `random: true` where uniqueness across
 * processes matters.
 */

import { randomBytes } from 'node:crypto';

/** Crockford base32. I, L, O and U are absent so a transcribed id cannot be misread. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const ID_PREFIXES = {
  wallet: 'wal',
  session: 'ses',
  apiKey: 'key',
  ledgerEntry: 'led',
  posting: 'pst',
  hold: 'hld',
  idempotency: 'idk',
  provider: 'prv',
  machineClass: 'mcl',
  machineOffer: 'mof',
  instance: 'ins',
  meteringTick: 'tck',
  sshKey: 'ssh',
  model: 'mdl',
  output: 'out',
  receipt: 'rcp',
  seal: 'sel',
  deposit: 'dep',
  topupIntent: 'tui',
  payout: 'pay',
  x402Payment: 'x4p',
  providerCost: 'pce',
  event: 'evt',
  audit: 'aud',
  incident: 'inc',
  booking: 'bkg',
  request: 'req',
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

function encode(value: bigint, length: number): string {
  let out = '';
  let v = value;
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[Number(v % 32n)] + out;
    v /= 32n;
  }
  return out;
}

export type IdFactory = {
  /** `ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC` */
  next(kind: IdKind): string;
  /** A ULID with no prefix. */
  nextUlid(): string;
  reset(): void;
};

export function idFactory(
  options: { seed?: number; startMs?: number; random?: boolean } = {},
): IdFactory {
  const startMs = options.startMs ?? Date.parse('2026-11-27T14:00:00.000Z');
  const seed = options.seed ?? 1;
  let counter = 0;

  const make = (): string => {
    counter += 1;
    const timePart = encode(BigInt(startMs + counter), 10);
    if (options.random) {
      const bytes = randomBytes(10);
      let v = 0n;
      for (const b of bytes) v = (v << 8n) | BigInt(b);
      return timePart + encode(v, 16);
    }
    // Deterministic: a 80-bit value mixed from the seed and the counter. Not for
    // anything security-sensitive — it is a test fixture generator.
    const v = (BigInt(seed) * 0x9e3779b97f4a7c15n + BigInt(counter) * 0xbf58476d1ce4e5b9n) &
      ((1n << 80n) - 1n);
    return timePart + encode(v, 16);
  };

  return {
    next(kind: IdKind) {
      return `${ID_PREFIXES[kind]}_${make()}`;
    },
    nextUlid() {
      return make();
    },
    reset() {
      counter = 0;
    },
  };
}

/** The shape every id in the product matches. */
export const ID_PATTERN = /^[a-z0-9]{3,4}_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isId(value: unknown, kind?: IdKind): boolean {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) return false;
  if (kind === undefined) return true;
  return value.startsWith(`${ID_PREFIXES[kind]}_`);
}
