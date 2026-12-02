/**
 * Prefixed ULIDs, per `spec/data-model.md` §1.1.
 *
 * `test/harness/ids.ts` generates these deterministically so a failing test prints the
 * same ids every run. This is the production generator, and it differs in the two ways
 * that matter outside a test:
 *
 *   - Random, from `randomBytes`. A ULID whose low 80 bits are a counter is
 *     guessable, and these ids appear in URLs.
 *   - Monotonic within a millisecond. §1.1 relies on ULIDs sorting by creation time
 *     so that cursor pagination is a plain `WHERE id > :cursor` with no secondary sort
 *     key. Two ids generated in the same millisecond with independent randomness sort
 *     arbitrarily against each other, which would let a page skip a row. So within a
 *     millisecond the random part is incremented rather than redrawn, which is the
 *     monotonic variant of the ULID spec.
 */

import { randomBytes } from 'node:crypto';

/** Crockford base32. I, L, O and U are absent so a transcribed id cannot be misread. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The type prefixes, from the table in `spec/data-model.md` §1.1. */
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
  // Community hosts, `spec/data-model.md` §13.
  host: 'hst',
  hostToken: 'htk',
  hostMachine: 'hmc',
  hostGpuModel: 'hgm',
  hostGpu: 'hgp',
  hostJob: 'hjb',
  hostCheck: 'hck',
  hostEvent: 'hev',
  hostDispute: 'hdp',
  hostPayoutRequest: 'hpr',
  /** No table: the receipt subject of a withdrawn host payout's release mirror. */
  hostReleaseReversal: 'hpx',
  communityAllowlist: 'cal',
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** The shape every id in the product matches. */
export const ID_PATTERN = /^[a-z0-9]{3,4}_[0-9A-HJKMNP-TV-Z]{26}$/;

const TIME_CHARS = 10;
const RANDOM_CHARS = 16;
const RANDOM_BITS = 80n;
const RANDOM_MAX = (1n << RANDOM_BITS) - 1n;

function encode(value: bigint, length: number): string {
  let out = '';
  let remaining = value;
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[Number(remaining % 32n)] + out;
    remaining /= 32n;
  }
  return out;
}

function draw(): bigint {
  const bytes = randomBytes(10);
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

let lastMs = -1;
let lastRandom = 0n;

/** A bare ULID: 10 characters of timestamp, 16 of randomness. */
export function ulid(nowMs: number = Date.now()): string {
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new Error(`ulid: ${nowMs} is not a timestamp in integer milliseconds`);
  }

  if (nowMs === lastMs) {
    // Same millisecond: increment rather than redraw, so the pair still sorts by
    // creation order. See the header comment.
    lastRandom = lastRandom === RANDOM_MAX ? draw() : lastRandom + 1n;
  } else if (nowMs < lastMs) {
    // A clock that went backwards. Keep the last millisecond rather than emit an id
    // that sorts before one already handed out — a cursor walk must not see a new row
    // appear behind it.
    lastRandom = lastRandom === RANDOM_MAX ? draw() : lastRandom + 1n;
    return encode(BigInt(lastMs), TIME_CHARS) + encode(lastRandom, RANDOM_CHARS);
  } else {
    lastMs = nowMs;
    lastRandom = draw();
  }

  return encode(BigInt(lastMs), TIME_CHARS) + encode(lastRandom, RANDOM_CHARS);
}

/** `ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC` */
export function newId(kind: IdKind, nowMs?: number): string {
  return `${ID_PREFIXES[kind]}_${nowMs === undefined ? ulid() : ulid(nowMs)}`;
}

export function isId(value: unknown, kind?: IdKind): boolean {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) return false;
  if (kind === undefined) return true;
  return value.startsWith(`${ID_PREFIXES[kind]}_`);
}

/**
 * The id kind a value claims to be, or null.
 *
 * §1.1: "The prefix means a misrouted id is caught by a type check rather than by a
 * wrong answer."
 */
export function kindOf(value: string): IdKind | null {
  const prefix = value.slice(0, value.indexOf('_'));
  for (const [kind, candidate] of Object.entries(ID_PREFIXES)) {
    if (candidate === prefix) return kind as IdKind;
  }
  return null;
}

/** Throws unless `value` is an id of `kind`. Used where a caller hands us an id. */
export function assertId(value: unknown, kind: IdKind, field: string): string {
  if (!isId(value, kind)) {
    throw new Error(`${field} must be a ${ID_PREFIXES[kind]}_ id, got ${String(value)}`);
  }
  return value as string;
}
