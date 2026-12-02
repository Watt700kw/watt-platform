/**
 * Host tokens: the one credential the host agent has (`docs/marketplace.md` D-2).
 *
 * `wh_` + 32 Crockford base32 characters, 160 bits, shown once and stored only as its
 * SHA-256 digest — the shape of an API key, and refused by every route but the agent's
 * four (`src/auth/sessions.ts` turns one away by its prefix). A token authenticates the
 * host's agent and nothing else: it cannot read a customer, an earning or a payout, and
 * once it has registered a machine it acts for that machine alone, for good.
 */

import { randomBytes } from 'node:crypto';

import { digest } from '../auth/sessions.ts';
import { errors } from '../api/errors.ts';
import type { Queryable } from '../ledger/db.ts';
import { str, strOrNull, timestampOrNull } from '../ledger/rows.ts';
import type { HostState } from './store.ts';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const HOST_TOKEN_PATTERN = /^wh_[0-9A-HJKMNP-TV-Z]{32}$/;

/** A fresh secret. 32 bytes, 5 bits each: exactly the alphabet, so nothing is biased. */
export function newHostTokenSecret(): string {
  const bytes = randomBytes(32);
  let out = '';
  for (let i = 0; i < 32; i += 1) out += ALPHABET[bytes[i]! % 32];
  return `wh_${out}`;
}

/** `wh_` + the first 8 characters: enough to recognise in a list, useless to use. */
export function hostTokenPrefix(secret: string): string {
  return secret.slice(0, 11);
}

export const hostTokenDigest = digest;

/** Who a valid host token speaks for. */
export type AgentCredential = {
  readonly tokenId: string;
  readonly hostId: string;
  readonly hostState: HostState;
  readonly walletId: string;
  /** Null until the token's first registration binds it. */
  readonly machineId: string | null;
  /** The token this one rotates, for a rotation not yet used (§14). */
  readonly rotatesTokenId: string | null;
};

/** The bearer token of a request, if it carries one. */
export function bearerOf(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers['authorization'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match === null ? undefined : match[1];
}

/**
 * The agent behind a request, or one of the agent routes' refusals.
 *
 * Anything that is not a host token is `401 unauthenticated` naming the one credential
 * these routes take, so a session or an API key presented here is told what to send
 * rather than read as a token that happens not to exist.
 */
export async function authenticateAgent(
  db: Queryable,
  token: string | undefined,
  nowIso: string,
): Promise<AgentCredential> {
  if (token === undefined || token === '' || !token.startsWith('wh_')) {
    throw errors.unauthenticated('The host agent endpoints take a host token.', {
      details: { credentials: ['host_token'] },
    });
  }
  if (!HOST_TOKEN_PATTERN.test(token)) {
    throw errors.host_token_invalid('That host token is not valid.');
  }
  const row = await db.one(
    `SELECT t.id, t.host_id, t.machine_id, t.rotates_token_id, t.revoked_at, t.last_used_at,
            h.state AS host_state, h.wallet_id, h.suspended_reason,
            w.status AS wallet_status, w.sanctions_status
       FROM host_tokens t
       JOIN hosts h ON h.id = t.host_id
       JOIN wallets w ON w.id = h.wallet_id
      WHERE t.token_digest = $1`,
    [hostTokenDigest(token)],
  );
  if (row === null) throw errors.host_token_invalid('That host token is not valid.');

  const revokedAt = timestampOrNull(row, 'revoked_at');
  if (revokedAt !== null) {
    throw errors.host_token_revoked('This host token has been revoked by its host.', {
      details: { revoked_at: revokedAt },
    });
  }
  const hostState = str(row, 'host_state') as HostState;
  if (hostState !== 'active') {
    throw hostSuspended(hostState === 'closed' ? 'host_closed' : (strOrNull(row, 'suspended_reason') ?? 'suspended'));
  }
  /* A frozen or sanctioned wallet's machine serves nobody: its rentals end at their last
   * confirmed second, as for any host that stops answering. */
  if (str(row, 'wallet_status') !== 'active' || str(row, 'sanctions_status') === 'blocked') {
    throw hostSuspended('wallet');
  }

  /* At most once a minute: a heartbeat every fifteen seconds is not a reason to write the
   * token row four times a minute. */
  const lastUsedAt = timestampOrNull(row, 'last_used_at');
  if (lastUsedAt === null || Date.parse(nowIso) - Date.parse(lastUsedAt) >= 60_000) {
    await db.query('UPDATE host_tokens SET last_used_at = $2, updated_at = now() WHERE id = $1', [
      str(row, 'id'),
      nowIso,
    ]);
  }

  return {
    tokenId: str(row, 'id'),
    hostId: str(row, 'host_id'),
    hostState,
    walletId: str(row, 'wallet_id'),
    machineId: strOrNull(row, 'machine_id'),
    rotatesTokenId: strOrNull(row, 'rotates_token_id'),
  };
}

export function hostSuspended(reason: string) {
  return errors.host_suspended('This host or machine is suspended. Contact us before it serves again.', {
    details: { reason, contact: 'contact@watt.locker' },
  });
}
