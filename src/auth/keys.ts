/**
 * API keys: minting, the daily cap, and the kill switch.
 *
 * `spec/data-model.md` §2.4 and `openapi.yaml` `/v1/keys/*`. Four properties are enforced
 * here, each as a refusal rather than a convention:
 *
 *   - A key can never hold `keys:write` or `payouts:write`. Enforced in `assertScopes`,
 *     so such a key cannot be stored, not merely cannot be asked for.
 *   - Only the owning wallet, on a session, may flip the kill switch. Every function here
 *     that mutates a key takes a `SessionCredential`, not a `Credential`, so a key
 *     presenting itself cannot reach them: the type system refuses before the code does.
 *   - The secret is returned once. Only its digest is stored (§1.6).
 *   - A wallet that is not allowed to act cannot touch a key. Every mutator here opens
 *     with `assertMutable`, so a frozen, closed or sanctioned wallet is refused before
 *     anything is read or written. §3 of errors.md says all mutating calls fail for a
 *     frozen wallet, and minting a new credential is the mutation a freeze most needs to
 *     stop. The check is here and not in `api/routes.ts`, so that a new caller of these
 *     functions cannot bypass it.
 *
 * Every mutation is written to `audit_log`. §9.2: "Required for: the kill switch, cap
 * changes, freezes, goodwill refunds, operator stops. 'Only the owning wallet can flip
 * it' is a claim that needs a record."
 */

import { randomBytes } from 'node:crypto';

import { newId } from '../ledger/ids.ts';
import { MAX_TOPUP_UC } from '../ledger/constants.ts';
import { assertNonNegativeUc, nextUtcMidnight, utcDate } from '../ledger/money.ts';
import { type Queryable } from '../ledger/db.ts';
import { bool, int, str, strOrNull, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';
import { errors, fieldInvalid } from '../api/errors.ts';
import {
  API_KEY_SCOPES,
  assertMutable,
  assertScopes,
  digest,
  type ApiKeyScope,
  type Credential,
  type SessionCredential,
} from './sessions.ts';

/** Crockford base32, as `spec/data-model.md` §1.1 uses for ids. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** §2.4: `wk_` + 32 Crockford base32 characters. Returned once, at creation. */
export function newApiKeySecret(): string {
  // Rejection-free: take 5 bits at a time from random bytes. 160 bits of entropy.
  const bytes = randomBytes(32);
  let out = '';
  for (let i = 0; i < 32; i += 1) out += ALPHABET[bytes[i]! % 32];
  return `wk_${out}`;
}

export type ApiKeyView = {
  id: string;
  label: string;
  key_prefix: string;
  scopes: ApiKeyScope[];
  daily_cap_uc: number;
  spent_today_uc: number;
  remaining_today_uc: number;
  resets_at: string;
  enabled: boolean;
  disabled_at: string | null;
  last_used_at: string | null;
  created_at: string;
};

/** The cap's bounds: `api_keys_cap_range CHECK (>= 0 AND <= 1000000000)`. */
export function assertDailyCap(value: unknown): number {
  const cap = assertNonNegativeUc(value, 'daily_cap_uc');
  if (cap > MAX_TOPUP_UC) {
    throw fieldInvalid('daily_cap_uc', 'above_maximum', 'the maximum daily cap is $1,000', {
      maximum: MAX_TOPUP_UC,
    });
  }
  return cap;
}

function assertLabel(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw fieldInvalid('label', 'required', 'a key needs a label you will recognise later');
  }
  if (value.length > 64) {
    throw fieldInvalid('label', 'too_long', 'a label is at most 64 characters', { max: 64 });
  }
  return value;
}

export type CreateKeyResult = { key: ApiKeyView; secret: string };

/**
 * Mints a key. Session only.
 *
 * `openapi.yaml`: "An API key cannot create another key, so a leaked key cannot widen its
 * own access." The `session` parameter is a `SessionCredential`, so the type enforces it.
 */
export async function createApiKey(
  tx: Queryable,
  args: {
    session: SessionCredential;
    label: unknown;
    scopes: unknown;
    dailyCapUc: unknown;
    nowIso: string;
    requestId?: string;
  },
): Promise<CreateKeyResult> {
  // Checked before the body is validated: a frozen wallet is refused whatever it sent,
  // rather than being answered with a validation error about its request.
  assertMutable(args.session);

  const label = assertLabel(args.label);
  const scopes = assertScopes(args.scopes);
  const dailyCapUc = assertDailyCap(args.dailyCapUc);

  const secret = newApiKeySecret();
  const apiKeyId = newId('apiKey');
  // §2.4: "`wk_` + first 8 chars, shown in lists." Enough to recognise a key, not to use it.
  const keyPrefix = secret.slice(0, 11);

  await tx.query(
    `INSERT INTO api_keys
       (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc, enabled,
        created_by_session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)`,
    [
      apiKeyId,
      args.session.walletId,
      label,
      keyPrefix,
      digest(secret),
      scopes.join(','),
      dailyCapUc,
      args.session.sessionId,
    ],
  );

  await audit(tx, {
    actorType: 'wallet',
    actorId: args.session.walletId,
    action: 'apikey.created',
    targetId: apiKeyId,
    after: { label, scopes, daily_cap_uc: dailyCapUc },
    nowIso: args.nowIso,
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
  });

  return {
    key: {
      id: apiKeyId,
      label,
      key_prefix: keyPrefix,
      scopes,
      daily_cap_uc: dailyCapUc,
      spent_today_uc: 0,
      remaining_today_uc: dailyCapUc,
      resets_at: nextUtcMidnight(args.nowIso),
      enabled: true,
      disabled_at: null,
      last_used_at: null,
      created_at: args.nowIso,
    },
    secret,
  };
}

/** One key, scoped to the caller's wallet. */
export async function getApiKey(
  db: Queryable,
  args: { walletId: string; apiKeyId: string; nowIso: string },
): Promise<ApiKeyView> {
  const row = await db.one(
    `SELECT id, wallet_id, label, key_prefix, scopes, daily_cap_uc, enabled, disabled_at,
            last_used_at, deleted_at, created_at
       FROM api_keys
      WHERE id = $1`,
    [args.apiKeyId],
  );
  // §4 of errors.md: not found, or not visible — never distinguish the two.
  if (row === null || str(row, 'wallet_id') !== args.walletId || strOrNull(row, 'deleted_at') !== null) {
    throw errors.not_found('No such key.');
  }
  return toView(db, row, args.nowIso);
}

export type ApiKeyPage = { data: ApiKeyView[]; nextCursor: string | null; hasMore: boolean };

export async function listApiKeys(
  db: Queryable,
  args: { walletId: string; cursor?: string | undefined; limit: number; nowIso: string },
): Promise<ApiKeyPage> {
  const params: unknown[] = [args.walletId];
  let cursorClause = '';
  if (args.cursor !== undefined && args.cursor !== '') {
    params.push(args.cursor);
    cursorClause = ` AND id > $${params.length}`;
  }
  params.push(args.limit + 1);

  const result = await db.query(
    `SELECT id, wallet_id, label, key_prefix, scopes, daily_cap_uc, enabled, disabled_at,
            last_used_at, deleted_at, created_at
       FROM api_keys
      WHERE wallet_id = $1 AND deleted_at IS NULL${cursorClause}
      ORDER BY id
      LIMIT $${params.length}`,
    params,
  );

  const rows = result.rows.slice(0, args.limit);
  const hasMore = result.rows.length > args.limit;
  const data: ApiKeyView[] = [];
  for (const row of rows) data.push(await toView(db, row, args.nowIso));

  return {
    data,
    hasMore,
    // Ids are ULIDs, so a forward walk on `id` needs no secondary sort (§1.1).
    nextCursor: hasMore ? (rows[rows.length - 1] === undefined ? null : str(rows[rows.length - 1]!, 'id')) : null,
  };
}

/**
 * Changes a key's label, scopes or cap. Session only.
 *
 * `openapi.yaml`: "A lowered cap takes effect immediately against today's
 * already-accumulated spend: it blocks further spend today and claws nothing back." No
 * code is needed for that: the cap is read fresh inside `charge()` and compared against
 * `spent_uc`, which nothing here touches.
 */
export async function updateApiKey(
  tx: Queryable,
  args: {
    session: SessionCredential;
    apiKeyId: string;
    label?: unknown;
    scopes?: unknown;
    dailyCapUc?: unknown;
    nowIso: string;
    requestId?: string;
  },
): Promise<ApiKeyView> {
  // Ahead of the lookup, so a frozen wallet's refusal says nothing about whether the key
  // it named exists.
  assertMutable(args.session);

  const before = await getApiKey(tx, {
    walletId: args.session.walletId,
    apiKeyId: args.apiKeyId,
    nowIso: args.nowIso,
  });

  const sets: string[] = [];
  const params: unknown[] = [args.apiKeyId];
  const after: Record<string, unknown> = {};

  if (args.label !== undefined) {
    const label = assertLabel(args.label);
    params.push(label);
    sets.push(`label = $${params.length}`);
    after['label'] = label;
  }
  if (args.scopes !== undefined) {
    const scopes = assertScopes(args.scopes);
    params.push(scopes.join(','));
    sets.push(`scopes = $${params.length}`);
    after['scopes'] = scopes;
  }
  if (args.dailyCapUc !== undefined) {
    const cap = assertDailyCap(args.dailyCapUc);
    params.push(cap);
    sets.push(`daily_cap_uc = $${params.length}`);
    after['daily_cap_uc'] = cap;
  }

  if (sets.length === 0) {
    throw fieldInvalid('body', 'required', 'nothing to change');
  }

  await tx.query(
    `UPDATE api_keys SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
    params,
  );

  await audit(tx, {
    actorType: 'wallet',
    actorId: args.session.walletId,
    action: 'apikey.updated',
    targetId: args.apiKeyId,
    before: { label: before.label, scopes: before.scopes, daily_cap_uc: before.daily_cap_uc },
    after,
    nowIso: args.nowIso,
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
  });

  return getApiKey(tx, {
    walletId: args.session.walletId,
    apiKeyId: args.apiKeyId,
    nowIso: args.nowIso,
  });
}

/**
 * The kill switch. `POST /v1/keys/{id}/disable`. Session only, audited, idempotent.
 *
 * "Only the owning wallet, on a session, can call this. A key cannot disable itself or
 * any other key: a compromised agent must not be able to silence the switch that stops
 * it."
 *
 * Disabling a disabled key returns 200 with the current state.
 */
export async function setApiKeyEnabled(
  tx: Queryable,
  args: {
    session: SessionCredential;
    apiKeyId: string;
    enabled: boolean;
    nowIso: string;
    requestId?: string;
  },
): Promise<ApiKeyView> {
  // Checked before the idempotent early return below, so the answer to a frozen wallet
  // does not depend on the key's current state. Setting the switch to the position it is
  // already in is still a mutating call.
  assertMutable(args.session);

  const before = await getApiKey(tx, {
    walletId: args.session.walletId,
    apiKeyId: args.apiKeyId,
    nowIso: args.nowIso,
  });

  if (before.enabled === args.enabled) {
    return before;
  }

  await tx.query(
    `UPDATE api_keys
        SET enabled = $2, disabled_at = $3, disabled_by = $4, updated_at = now()
      WHERE id = $1`,
    [args.apiKeyId, args.enabled, args.enabled ? null : args.nowIso, args.enabled ? null : 'owner'],
  );

  await audit(tx, {
    actorType: 'wallet',
    actorId: args.session.walletId,
    action: args.enabled ? 'apikey.enabled' : 'apikey.disabled',
    targetId: args.apiKeyId,
    before: { enabled: before.enabled },
    after: { enabled: args.enabled },
    nowIso: args.nowIso,
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
  });

  if (!args.enabled) {
    // `spec/events.md` §3.1: the agent layer and the dashboard listen for this event.
    const { enqueue } = await import('../ledger/outbox.ts');
    await enqueue(tx, {
      name: 'apikey.disabled',
      walletId: args.session.walletId,
      ref: { type: 'api_key', id: args.apiKeyId },
      occurredAt: args.nowIso,
      payload: {
        api_key_id: args.apiKeyId,
        disabled_by: 'owner',
        disabled_at: args.nowIso,
      },
    });
  }

  return getApiKey(tx, {
    walletId: args.session.walletId,
    apiKeyId: args.apiKeyId,
    nowIso: args.nowIso,
  });
}

/**
 * Deletes a key. Session only. Soft delete, per §1.7.
 *
 * `openapi.yaml`: "Irreversible. To stop a key temporarily, use
 * `POST /v1/keys/{key_id}/disable`, which is reversible and is what the one-click kill
 * switch calls." The delete is soft because `ledger_entries.api_key_id` references the
 * key and the ledger never deletes.
 */
export async function deleteApiKey(
  tx: Queryable,
  args: { session: SessionCredential; apiKeyId: string; nowIso: string; requestId?: string },
): Promise<void> {
  // As for the kill switch: checked before the lookup and before the already-deleted
  // early return, so the refusal is about the wallet and is the same every time.
  assertMutable(args.session);

  const row = await tx.one('SELECT id, wallet_id, deleted_at FROM api_keys WHERE id = $1', [
    args.apiKeyId,
  ]);
  if (row === null || str(row, 'wallet_id') !== args.session.walletId) {
    throw errors.not_found('No such key.');
  }
  if (strOrNull(row, 'deleted_at') !== null) return; // Idempotent.

  await tx.query(
    `UPDATE api_keys SET deleted_at = $2, enabled = false, disabled_at = COALESCE(disabled_at, $2),
            disabled_by = COALESCE(disabled_by, 'owner'), updated_at = now()
      WHERE id = $1`,
    [args.apiKeyId, args.nowIso],
  );

  await audit(tx, {
    actorType: 'wallet',
    actorId: args.session.walletId,
    action: 'apikey.deleted',
    targetId: args.apiKeyId,
    nowIso: args.nowIso,
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
  });
}

export type UsageDay = { utc_date: string; spent_uc: number; charge_count: number };

/**
 * Daily spend history. `GET /v1/keys/{id}/usage`.
 *
 * "`spent_uc` never decreases: a refund does not return budget." Nothing in the ledger
 * decrements this table, so the series is monotone.
 */
export async function apiKeyUsage(
  db: Queryable,
  args: {
    walletId: string;
    apiKeyId: string;
    from?: string | undefined;
    to?: string | undefined;
    nowIso: string;
  },
): Promise<{ api_key_id: string; daily_cap_uc: number; days: UsageDay[] }> {
  const key = await getApiKey(db, {
    walletId: args.walletId,
    apiKeyId: args.apiKeyId,
    nowIso: args.nowIso,
  });

  const params: unknown[] = [args.apiKeyId];
  const conditions = ['api_key_id = $1'];
  if (args.from !== undefined) {
    params.push(utcDate(args.from));
    conditions.push(`utc_date >= $${params.length}`);
  }
  if (args.to !== undefined) {
    params.push(utcDate(args.to));
    conditions.push(`utc_date < $${params.length}`);
  }

  const result = await db.query(
    `SELECT utc_date::text AS utc_date, spent_uc, charge_count
       FROM api_key_daily_spend
      WHERE ${conditions.join(' AND ')}
      ORDER BY utc_date`,
    params,
  );

  return {
    api_key_id: args.apiKeyId,
    daily_cap_uc: key.daily_cap_uc,
    days: result.rows.map((row) => ({
      utc_date: str(row, 'utc_date'),
      spent_uc: uc(row, 'spent_uc'),
      charge_count: int(row, 'charge_count'),
    })),
  };
}

async function toView(
  db: Queryable,
  row: Record<string, unknown>,
  nowIso: string,
): Promise<ApiKeyView> {
  const apiKeyId = str(row, 'id');
  const dailyCapUc = uc(row, 'daily_cap_uc');
  const spend = await db.one(
    'SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1 AND utc_date = $2',
    [apiKeyId, utcDate(nowIso)],
  );
  const spentTodayUc = spend === null ? 0 : uc(spend, 'spent_uc');

  return {
    id: apiKeyId,
    label: str(row, 'label'),
    key_prefix: str(row, 'key_prefix'),
    scopes: str(row, 'scopes').split(',').filter(Boolean) as ApiKeyScope[],
    daily_cap_uc: dailyCapUc,
    spent_today_uc: spentTodayUc,
    remaining_today_uc: Math.max(0, dailyCapUc - spentTodayUc),
    resets_at: nextUtcMidnight(nowIso),
    enabled: bool(row, 'enabled'),
    disabled_at: timestampOrNull(row, 'disabled_at'),
    last_used_at: timestampOrNull(row, 'last_used_at'),
    created_at: timestamp(row, 'created_at'),
  };
}

/** `spec/data-model.md` §9.2. Append-only, and required for every key mutation. */
export async function audit(
  tx: Queryable,
  args: {
    actorType: 'wallet' | 'api_key' | 'operator' | 'system';
    actorId: string | null;
    action: string;
    targetId: string;
    targetType?: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    nowIso: string;
    requestId?: string;
    ipDigest?: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log
       (id, actor_type, actor_id, action, target_type, target_id, before, after, request_id,
        ip_digest, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      newId('audit'),
      args.actorType,
      args.actorId,
      args.action,
      args.targetType ?? 'api_key',
      args.targetId,
      args.before ?? null,
      args.after ?? null,
      args.requestId ?? null,
      args.ipDigest ?? null,
      args.nowIso,
    ],
  );
}

export { API_KEY_SCOPES, assertScopes, type ApiKeyScope, type Credential };
