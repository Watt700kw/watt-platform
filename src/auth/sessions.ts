/**
 * Nonces, sessions and credentials — `spec/data-model.md` §2.2 to §2.5, and
 * `openapi.yaml` `/v1/auth/*`.
 *
 * The two-step sign-in:
 *
 *   1. `POST /v1/auth/nonce` issues a nonce and the exact `statement` to sign. 120
 *      seconds, one use.
 *   2. `POST /v1/auth/verify` re-derives the message from the stored nonce, recovers the
 *      signer, and consumes the nonce in the same transaction that creates the session,
 *      so a replayed signature gets `nonce_already_used` rather than a second session.
 *
 * Nothing here stores a secret. A session token and an API key are returned once and only
 * their SHA-256 digests are kept (§1.6), so a dump of `sessions` or `api_keys` lets
 * nobody in.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { newId } from '../ledger/ids.ts';
import {
  NONCE_TTL_SECONDS,
  SESSION_SLIDE_INTERVAL_MS,
  SESSION_TTL_DAYS,
} from '../ledger/constants.ts';
import { lockBalance, type Queryable } from '../ledger/db.ts';
import { bool, int, str, strOrNull, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';
import { utcDate, nextUtcMidnight } from '../ledger/money.ts';
import {
  errors,
  apiKeyDisabled,
  fieldInvalid,
  scopeInsufficient,
  sessionRequired,
} from '../api/errors.ts';
import { buildStatement, normalizeAddress, recoverSigner, SignatureError } from './message.ts';
import { SIGN_IN_CHAIN_ID } from './message.ts';

/** A token or key's digest. §1.6: lowercase hex SHA-256. */
export function digest(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * A daily-salted digest of an IP.
 *
 * §2.3: "`ip_digest` is salted per day so the table is not a reverse-lookupable IP log."
 * The salt is the UTC date plus a server secret, so yesterday's digests cannot be matched
 * against today's and neither can be reversed by trying four billion addresses.
 */
export function ipDigest(ip: string, dayIso: string, salt: string): string {
  return createHash('sha256').update(`${utcDate(dayIso)}:${salt}:${ip}`, 'utf8').digest('hex');
}

export type AuthConfig = {
  /** Server-side salt for the daily IP digest. Never logged, never returned. */
  readonly ipSalt: string;
  readonly chainId?: number;
  readonly domain?: string;
  /**
   * Hosts this deployment serves the console from, any of which a sign-in message may
   * name. See `signInDomainFrom`. Empty means every message names `SIGN_IN_DOMAIN`.
   */
  readonly signInDomains?: readonly string[];
};

/* ---------------------------------------------------------------------------
 * Step one: the nonce.
 * ------------------------------------------------------------------------ */

export type NonceIssued = {
  nonce: string;
  statement: string;
  expiresAt: string;
  issuedAt: string;
};

/**
 * Issues a nonce and the statement to sign.
 *
 * The nonce is 128 bits from `randomBytes`, stored as `char(32)` of hex in
 * `auth_nonces.nonce`, and exists only in that row.
 */
export async function issueNonce(
  db: Queryable,
  args: { address: string; chainId?: number; nowIso: string; domain?: string },
): Promise<NonceIssued> {
  const address = normalizeAddress(args.address);
  const chainId = args.chainId ?? SIGN_IN_CHAIN_ID;
  if (chainId !== SIGN_IN_CHAIN_ID) {
    // `openapi.yaml`: "Robinhood Chain is 4663. Any other value is rejected at launch."
    throw fieldInvalid('chain_id', 'not_in_enum', `this deployment signs in on chain ${SIGN_IN_CHAIN_ID}`, {
      expected: SIGN_IN_CHAIN_ID,
    });
  }

  const nonce = randomBytes(16).toString('hex');
  const issuedAt = args.nowIso;
  const expiresAt = new Date(Date.parse(issuedAt) + NONCE_TTL_SECONDS * 1000).toISOString();
  const statement = buildStatement({
    address,
    chainId,
    nonce,
    issuedAt,
    expiresAt,
    ...(args.domain === undefined ? {} : { domain: args.domain }),
  });

  await db.query(
    `INSERT INTO auth_nonces (nonce, address, chain_id, statement, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [nonce, address, chainId, statement, issuedAt, expiresAt],
  );

  return { nonce, statement, expiresAt, issuedAt };
}

/* ---------------------------------------------------------------------------
 * Step two: verify, and sign in.
 * ------------------------------------------------------------------------ */

export type SignInResult = {
  sessionToken: string;
  expiresAt: string;
  wallet: {
    id: string;
    address: string;
    chainId: number;
    status: string;
    createdAt: string;
  };
};

/** A session token. `ws_` plus 32 bytes of base64url — returned once, never stored. */
function newSessionToken(): string {
  return `ws_${randomBytes(32).toString('base64url')}`;
}

/**
 * Verifies a signature and signs the wallet in.
 *
 * Runs inside one transaction so that consuming the nonce and creating the session are
 * one write. `openapi.yaml`: "The nonce is consumed in the same transaction that creates
 * the session, so a replayed signature gets `nonce_already_used` rather than a second
 * session."
 *
 * The nonce row is locked `FOR UPDATE`, so two simultaneous verifies of the same
 * signature serialise and the second sees `consumed_at` set.
 */
export async function verifyAndSignIn(
  tx: Queryable,
  args: {
    nonce: string;
    signature: string;
    nowIso: string;
    ip?: string | undefined;
    userAgent?: string | undefined;
    config: AuthConfig;
  },
): Promise<SignInResult> {
  if (!/^[0-9a-f]{32}$/.test(args.nonce)) {
    // A malformed nonce was never issued by this server, so it is `nonce_unknown`.
    throw errors.nonce_unknown('That sign-in request is not one we issued.');
  }

  const row = await tx.one(
    `SELECT nonce, address, chain_id, statement, issued_at, expires_at, consumed_at
       FROM auth_nonces
      WHERE nonce = $1
      FOR UPDATE`,
    [args.nonce],
  );
  if (row === null) {
    throw errors.nonce_unknown('That sign-in request is not one we issued, or it has expired.');
  }

  const consumedAt = timestampOrNull(row, 'consumed_at');
  if (consumedAt !== null) {
    throw errors.nonce_already_used('That sign-in request has already been used.', {
      details: { consumed_at: consumedAt },
    });
  }

  const expiresAt = timestamp(row, 'expires_at');
  if (Date.parse(args.nowIso) > Date.parse(expiresAt)) {
    throw errors.nonce_expired('That sign-in request has expired. Start again.', {
      details: { expired_at: expiresAt },
    });
  }

  // The statement comes from the row, never from the client.
  const statement = str(row, 'statement');
  const claimedAddress = str(row, 'address');

  let recovered: string;
  try {
    recovered = recoverSigner(statement, args.signature);
  } catch (error: unknown) {
    if (error instanceof SignatureError) {
      throw errors.invalid_signature('That signature does not match the message we issued.');
    }
    throw error;
  }
  if (recovered !== claimedAddress) {
    throw errors.invalid_signature('That signature does not match the message we issued.');
  }

  const chainId = int(row, 'chain_id');
  const wallet = await upsertWallet(tx, { address: claimedAddress, chainId, nowIso: args.nowIso });

  const token = newSessionToken();
  const sessionId = newId('session');
  const sessionExpiresAt = new Date(
    Date.parse(args.nowIso) + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  await tx.query(
    `INSERT INTO sessions
       (id, wallet_id, token_digest, issued_at, expires_at, ip_digest, user_agent_digest)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      sessionId,
      wallet.id,
      digest(token),
      args.nowIso,
      sessionExpiresAt,
      args.ip === undefined ? null : ipDigest(args.ip, args.nowIso, args.config.ipSalt),
      args.userAgent === undefined ? null : digest(args.userAgent),
    ],
  );

  // Consumed in the same transaction. A replay finds `consumed_at` set.
  await tx.query(
    `UPDATE auth_nonces SET consumed_at = $2, consumed_by_session_id = $3 WHERE nonce = $1`,
    [args.nonce, args.nowIso, sessionId],
  );

  return {
    sessionToken: token,
    expiresAt: sessionExpiresAt,
    wallet,
  };
}

/**
 * Finds or creates the wallet for an address.
 *
 * §2.1's `kind` upgrade: "When the holder of an `x402_payer` address later signs in, the
 * wallet's `kind` becomes `user` and its balance, ledger and receipts come with it. There
 * is no second row and no transfer." That is one `UPDATE`, and it keeps a refunded x402
 * payment reachable by its owner.
 */
async function upsertWallet(
  tx: Queryable,
  args: { address: string; chainId: number; nowIso: string },
): Promise<SignInResult['wallet']> {
  const existing = await tx.one(
    'SELECT id, address, chain_id, status, kind, created_at FROM wallets WHERE address = $1 AND chain_id = $2',
    [args.address, args.chainId],
  );

  if (existing !== null) {
    const id = str(existing, 'id');
    if (str(existing, 'kind') === 'x402_payer') {
      await tx.query(`UPDATE wallets SET kind = 'user', updated_at = now() WHERE id = $1`, [id]);
    }
    await tx.query('UPDATE wallets SET last_seen_at = $2, updated_at = now() WHERE id = $1', [
      id,
      args.nowIso,
    ]);
    return {
      id,
      address: str(existing, 'address'),
      chainId: int(existing, 'chain_id'),
      status: str(existing, 'status'),
      createdAt: timestamp(existing, 'created_at'),
    };
  }

  const walletId = newId('wallet');
  await tx.query(
    `INSERT INTO wallets (id, address, chain_id, kind, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, 'user', $4, $4)`,
    [walletId, args.address, args.chainId, args.nowIso],
  );
  // The balance row is created here rather than waiting for the first charge, so a
  // brand-new wallet's `GET /v1/balance` reads a row instead of a default.
  await lockBalance(tx, walletId);

  return {
    id: walletId,
    address: args.address,
    chainId: args.chainId,
    status: 'active',
    createdAt: args.nowIso,
  };
}

/** Revokes the presenting session. Idempotent — revoking a revoked session is a 204. */
export async function revokeSession(
  db: Queryable,
  args: { token: string; nowIso: string; reason?: string },
): Promise<void> {
  await db.query(
    `UPDATE sessions SET revoked_at = $2, revoked_reason = $3
      WHERE token_digest = $1 AND revoked_at IS NULL`,
    [digest(args.token), args.nowIso, args.reason ?? 'signed out'],
  );
}

/** Sweeps nonces. §2.2: "Consumed and expired rows are swept after 24 hours." */
export async function sweepNonces(db: Queryable, nowIso: string): Promise<number> {
  const cutoff = new Date(Date.parse(nowIso) - 24 * 60 * 60 * 1000).toISOString();
  const result = await db.query(
    'DELETE FROM auth_nonces WHERE (consumed_at IS NOT NULL AND consumed_at < $1) OR expires_at < $1',
    [cutoff],
  );
  return result.rowCount ?? 0;
}

/* ---------------------------------------------------------------------------
 * Credentials: what a presented bearer token turns into.
 * ------------------------------------------------------------------------ */

/** `spec/data-model.md` §2.4, the fixed scope set. */
export const API_KEY_SCOPES = [
  'balance:read',
  'outputs:read',
  'outputs:write',
  'machines:read',
  'machines:write',
  'keys:read',
  'receipts:read',
  'ssh:read',
  'ssh:write',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * The two scopes that can never exist. §2.4.
 *
 * An API key can never manage keys and never move money off-platform: no `keys:write`
 * and no `payouts:write`. A leaked key must not be able to widen its own access, and a
 * compromised agent must not be able to silence the switch that stops it.
 *
 * They are named here so the refusal has something to compare against.
 */
export const FORBIDDEN_SCOPES = ['keys:write', 'payouts:write'] as const;

export function assertScopes(values: unknown): ApiKeyScope[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw fieldInvalid('scopes', 'required', 'a key needs at least one scope');
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') {
      throw fieldInvalid('scopes', 'wrong_type', 'a scope is a string');
    }
    if ((FORBIDDEN_SCOPES as readonly string[]).includes(value)) {
      throw fieldInvalid(
        'scopes',
        'not_in_enum',
        `${value} can never be granted to an API key: a key cannot mint another key or ` +
          'move money off the platform. Both require a session.',
        { forbidden: [...FORBIDDEN_SCOPES] },
      );
    }
    if (!(API_KEY_SCOPES as readonly string[]).includes(value)) {
      throw fieldInvalid('scopes', 'not_in_enum', `${value} is not a scope`, {
        allowed: [...API_KEY_SCOPES],
      });
    }
    if (seen.has(value)) {
      throw fieldInvalid('scopes', 'not_unique', `${value} is listed twice`);
    }
    seen.add(value);
  }
  // Stored sorted, per §2.4.
  return [...seen].sort() as ApiKeyScope[];
}

/** A session credential: full access to the wallet, including key management. */
export type SessionCredential = {
  type: 'session';
  walletId: string;
  sessionId: string;
  wallet: WalletRecord;
};

/** An API key credential: scoped, capped, and unable to manage keys or move money out. */
export type ApiKeyCredential = {
  type: 'api_key';
  walletId: string;
  apiKeyId: string;
  scopes: ApiKeyScope[];
  dailyCapUc: number;
  spentTodayUc: number;
  remainingTodayUc: number;
  resetsAt: string;
  wallet: WalletRecord;
};

export type Credential = SessionCredential | ApiKeyCredential;

export type WalletRecord = {
  id: string;
  address: string;
  chainId: number;
  status: 'active' | 'frozen' | 'closed';
  sanctionsStatus: string;
  frozenAt: string | null;
  createdAt: string;
};

/**
 * Resolves `Authorization: Bearer <token>` to a credential.
 *
 * `openapi.yaml` distinguishes the two by prefix: an API key begins `wk_`, a session
 * token does not. A bad key is `api_key_invalid` and a bad session is `unauthenticated`,
 * so an operator debugging an agent knows which one it presented.
 */
export async function authenticate(
  db: Queryable,
  args: { token: string | undefined; nowIso: string },
): Promise<Credential> {
  // `details.credentials`, not `details.accepts`. `errors.md` §3: `accepts` belongs to
  // the x402 challenge and holds payment-requirement objects. Reusing it for an array of
  // credential names would give one field two types, and an agent parsing
  // `details.accepts` to work out how to pay would receive
  // `["session", "api_key", "x402"]` from a 401.
  const token = args.token;
  if (token === undefined || token === '') {
    throw errors.unauthenticated('This endpoint needs a credential.', {
      details: { credentials: ['session', 'api_key', 'x402'] },
    });
  }

  /* A host token authenticates the host agent and nothing else (`docs/marketplace.md`
   * D-2). Refused here by its prefix, before any lookup, so no route outside the agent's
   * four ever reads one as a session that happens not to exist. */
  if (token.startsWith('wh_')) {
    throw errors.unauthenticated('A host token works only on the host agent endpoints.', {
      details: { credentials: ['session', 'api_key', 'x402'] },
    });
  }

  return token.startsWith('wk_')
    ? authenticateApiKey(db, token, args.nowIso)
    : authenticateSession(db, token, args.nowIso);
}

async function authenticateSession(
  db: Queryable,
  token: string,
  nowIso: string,
): Promise<SessionCredential> {
  const row = await db.one(
    `SELECT s.id, s.wallet_id, s.expires_at, s.revoked_at, s.last_used_at,
            w.address, w.chain_id, w.status, w.sanctions_status, w.frozen_at, w.created_at
       FROM sessions s
       JOIN wallets w ON w.id = s.wallet_id
      WHERE s.token_digest = $1`,
    [digest(token)],
  );
  if (row === null) {
    throw errors.unauthenticated('That credential is not valid.', {
      details: { credentials: ['session', 'api_key', 'x402'] },
    });
  }

  const revokedAt = timestampOrNull(row, 'revoked_at');
  if (revokedAt !== null) {
    throw errors.session_revoked('That session has been signed out.');
  }
  const expiresAt = timestamp(row, 'expires_at');
  if (Date.parse(nowIso) > Date.parse(expiresAt)) {
    throw errors.session_expired('That session has expired. Sign in again.', {
      details: { expired_at: expiresAt },
    });
  }

  // §2.3: the session slides on use, "by at most once per hour (so `last_used_at` is not
  // a write per request)".
  const lastUsedAt = timestampOrNull(row, 'last_used_at');
  const nowMs = Date.parse(nowIso);
  if (lastUsedAt === null || nowMs - Date.parse(lastUsedAt) > SESSION_SLIDE_INTERVAL_MS) {
    const slidExpiry = new Date(nowMs + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await db.query('UPDATE sessions SET last_used_at = $2, expires_at = $3 WHERE id = $1', [
      str(row, 'id'),
      nowIso,
      slidExpiry,
    ]);
  }

  return {
    type: 'session',
    walletId: str(row, 'wallet_id'),
    sessionId: str(row, 'id'),
    wallet: toWalletRecord(row),
  };
}

async function authenticateApiKey(
  db: Queryable,
  token: string,
  nowIso: string,
): Promise<ApiKeyCredential> {
  if (!/^wk_[0-9A-HJKMNP-TV-Z]{32}$/.test(token)) {
    // Not the shape of a key this server issues. Still `api_key_invalid`, because the
    // caller presented a key.
    throw errors.api_key_invalid('That API key is not valid.');
  }

  const row = await db.one(
    `SELECT k.id, k.wallet_id, k.scopes, k.daily_cap_uc, k.enabled, k.disabled_at, k.deleted_at,
            w.address, w.chain_id, w.status, w.sanctions_status, w.frozen_at, w.created_at
       FROM api_keys k
       JOIN wallets w ON w.id = k.wallet_id
      WHERE k.key_digest = $1`,
    [digest(token)],
  );
  // §3 of errors.md: "No key with that hash. Also returned for a well-formed key that was
  // deleted."
  if (row === null || strOrNull(row, 'deleted_at') !== null) {
    throw errors.api_key_invalid('That API key is not valid.');
  }
  if (!bool(row, 'enabled')) {
    throw apiKeyDisabled(timestampOrNull(row, 'disabled_at') ?? nowIso);
  }

  const apiKeyId = str(row, 'id');
  const dailyCapUc = uc(row, 'daily_cap_uc');
  const spend = await db.one(
    'SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1 AND utc_date = $2',
    [apiKeyId, utcDate(nowIso)],
  );
  const spentTodayUc = spend === null ? 0 : uc(spend, 'spent_uc');

  await db.query('UPDATE api_keys SET last_used_at = $2 WHERE id = $1', [apiKeyId, nowIso]);

  return {
    type: 'api_key',
    walletId: str(row, 'wallet_id'),
    apiKeyId,
    scopes: str(row, 'scopes').split(',').filter(Boolean) as ApiKeyScope[],
    dailyCapUc,
    spentTodayUc,
    remainingTodayUc: Math.max(0, dailyCapUc - spentTodayUc),
    resetsAt: nextUtcMidnight(nowIso),
    wallet: toWalletRecord(row),
  };
}

function toWalletRecord(row: Record<string, unknown>): WalletRecord {
  return {
    id: str(row, 'wallet_id'),
    address: str(row, 'address'),
    chainId: int(row, 'chain_id'),
    status: str(row, 'status') as WalletRecord['status'],
    sanctionsStatus: str(row, 'sanctions_status'),
    frozenAt: timestampOrNull(row, 'frozen_at'),
    createdAt: timestamp(row, 'created_at'),
  };
}

/**
 * Requires a scope. A session always has every scope; a key has what it was granted.
 *
 * `openapi.yaml` lists `sessionAuth` and `apiKeyAuth` per route, and the routes that list
 * only `sessionAuth` go through `requireSession` instead.
 */
export function requireScope(credential: Credential, scope: ApiKeyScope): void {
  if (credential.type === 'session') return;
  if (!credential.scopes.includes(scope)) {
    throw scopeInsufficient(scope, credential.scopes);
  }
}

/**
 * Requires a session rather than a key, for the twelve operations `openapi.yaml` declares
 * `sessionAuth` alone.
 *
 * The refusal names no scope, because there is none to name: §2.4 forbids any key from
 * holding `payouts:write` or `keys:write`, so pointing a caller at a scope would point at
 * a remedy that does not exist.
 *
 * This is the only place the refusal is raised. `sign-in.test.ts` scans the tree for
 * other callers of `sessionRequired`.
 *
 * `operation` is a human-readable phrase, not an identifier. It is the subject of the
 * refusal's sentence: "Creating an API key", not "keys".
 */
export function requireSession(credential: Credential, operation: string): SessionCredential {
  if (credential.type === 'session') return credential;
  throw sessionRequired(operation);
}

/**
 * Refuses a mutating call on a wallet that is not allowed to act.
 *
 * §3 of errors.md: for a frozen wallet all mutating calls fail and reads of its own data
 * still work. A mutating operation calls this and a read does not, so a frozen customer
 * can still see their balance, keys and receipts.
 *
 * Spending is guarded separately: `charge()`, `outputs/create.ts` and
 * `payments/guards.ts` each make their own check. This function guards the operations
 * that act without spending. `auth/keys.ts` calls it at the top of all four of its
 * mutators, and `auth/mutability.test.ts` scans this directory so that a mutator written
 * without the guard fails a test.
 *
 * ## Which statuses refuse
 *
 * `status` is switched over exhaustively rather than tested with an `if`, so that adding
 * a fourth wallet status is a type error in this function rather than a permissive
 * fall-through.
 *
 * `sanctions_status` refuses `'blocked'` and nothing else:
 *
 *   - `'unchecked'` is every new wallet's default (`spec/data-model.md` §2.1) and stays
 *     until something screens the address. Refusing it here would mean no first-time user
 *     could create their first API key.
 *   - `'flagged'` is a signal, not a determination. The matrix in
 *     `safety/sanctions/types.ts` refuses it on a payout alone, the one leg where the
 *     platform sends value, and allows service, deposits and everything else, because a
 *     flag is typically indirect exposure that many ordinary addresses have. Managing a
 *     key moves no money, and this function must not hold a second, stricter copy of
 *     that matrix.
 *
 * There is no `'hit'` status: the column's `CHECK` constraint admits `'unchecked'`,
 * `'clear'`, `'flagged'` and `'blocked'` only. A sanctions hit is the incident the
 * screener opens, which is a different record.
 */
export function assertMutable(credential: Credential): void {
  const wallet = credential.wallet;
  switch (wallet.status) {
    case 'active':
      break;
    case 'frozen':
      throw errors.wallet_frozen('This wallet is frozen. Contact abuse@watt.locker.', {
        details: { frozen_at: wallet.frozenAt, contact: 'abuse@watt.locker' },
      });
    case 'closed':
      // A closed wallet is refused too. The code is `forbidden` rather than
      // `wallet_frozen`, as in `payments/guards.ts`: a closure is not a freeze,
      // `frozen_at` would be null, and `wallet_frozen`'s details promise a timestamp and
      // a contact for reopening the account.
      throw errors.forbidden('This wallet is closed.');
    default: {
      // Unreachable while `status` is the three-value union. This branch turns a new
      // status into a compile error here.
      const unreachable: never = wallet.status;
      throw new Error(`unknown wallet status ${String(unreachable)}`);
    }
  }
  if (wallet.sanctionsStatus === 'blocked') {
    throw errors.wallet_sanctioned('This wallet cannot be used right now.');
  }
}

/** Constant-time comparison, for anywhere a secret is compared outside a digest lookup. */
export function secretEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
}
