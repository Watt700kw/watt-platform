/**
 * A frozen, closed or sanctioned wallet cannot manage API keys, and can still read
 * everything it owns.
 *
 * §3 of `spec/errors.md` says a frozen wallet's mutating calls fail and its reads keep
 * working. The spending paths make their own check (`charge()`, `outputs/create.ts`,
 * `payments/guards.ts`). Key management relies on `assertMutable` in `sessions.ts`:
 * without it a frozen account could mint a new API key, widen an existing one's scopes,
 * raise its daily cap, or switch a disabled key back on.
 *
 * The guard is at the top of all four mutators in `keys.ts` rather than in
 * `api/routes.ts`, so no caller can bypass it: not the HTTP layer, not the MCP tool
 * layer, not a future internal one.
 *
 * ## The three groups
 *
 *   1. Too little: a mutator with no guard. Every mutator is driven here, by name, for
 *      every refusing status.
 *   2. Too much: a guard on a read, or a guard that refuses `'unchecked'` or `'flagged'`.
 *      A frozen customer must still see their money, and `'unchecked'` is every new
 *      wallet's default, so refusing it would lock every first-time user out of their
 *      first key.
 *   3. Half-applied later: a mutator added in future. The last group reads this
 *      directory's source and fails if a function takes a `SessionCredential` and does
 *      not call the guard.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  authenticate,
  digest,
  requireScope,
  type SessionCredential,
} from './sessions.ts';
import {
  apiKeyUsage,
  createApiKey,
  deleteApiKey,
  getApiKey,
  listApiKeys,
  setApiKeyEnabled,
  updateApiKey,
} from './keys.ts';
import { newId } from '../ledger/ids.ts';
import { transaction, type Pool } from '../ledger/db.ts';
import { balanceOf, listReceipts } from '../ledger/read.ts';
import { isWattError } from '../api/errors.ts';
import { createFixture, nextAddress, skipReason, TEST_CHAIN_ID, type Fixture } from '../ledger/testing.ts';

const skip = skipReason();
let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  fixture = await createFixture('auth_mutability', { max: 4 });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const AT = '2026-11-27T14:00:00.000Z';

type WalletStatus = 'active' | 'frozen' | 'closed';
type SanctionsStatus = 'unchecked' | 'clear' | 'flagged' | 'blocked';

/**
 * A wallet in a chosen state, with a live session resolved against it.
 *
 * The session row is written directly rather than through `verifyAndSignIn`, because
 * these tests are about what a credential may do, not how it was obtained.
 * `sign-in.test.ts` covers the signature path.
 *
 * The credential comes back from `authenticate`, so `credential.wallet` is the wallet row
 * as the request found it. Production behaves the same way: `routes.ts` resolves the
 * credential per request, so a wallet frozen mid-session is refused on its next call.
 */
async function signedIn(
  options: { status?: WalletStatus; sanctions?: SanctionsStatus } = {},
): Promise<{ session: SessionCredential; token: string; walletId: string }> {
  const walletId = newId('wallet');
  const status = options.status ?? 'active';
  await pool.query(
    `INSERT INTO wallets (id, address, chain_id, status, sanctions_status, frozen_at, first_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      walletId,
      nextAddress(),
      TEST_CHAIN_ID,
      status,
      options.sanctions ?? 'clear',
      status === 'frozen' ? AT : null,
      AT,
    ],
  );

  const token = `ws_${randomBytes(32).toString('base64url')}`;
  await pool.query(
    `INSERT INTO sessions (id, wallet_id, token_digest, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [newId('session'), walletId, digest(token), AT, '2026-12-27T14:00:00.000Z'],
  );

  const session = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;
  return { session, token, walletId };
}

/** Moves a wallet into a state, the way an operator freeze or a sanctions screen would. */
async function setWalletState(
  walletId: string,
  state: { status?: WalletStatus; sanctions?: SanctionsStatus },
): Promise<void> {
  await pool.query(
    `UPDATE wallets
        SET status = COALESCE($2, status),
            sanctions_status = COALESCE($3, sanctions_status),
            frozen_at = CASE WHEN $2 = 'frozen' THEN $4 ELSE frozen_at END
      WHERE id = $1`,
    [walletId, state.status ?? null, state.sanctions ?? null, AT],
  );
}

/** A key to mutate, minted while the wallet was still allowed to mint one. */
async function keyFor(session: SessionCredential): Promise<string> {
  const created = await transaction(pool, (tx) =>
    createApiKey(tx, {
      session,
      label: 'agent',
      scopes: ['outputs:write'],
      dailyCapUc: 1_000_000,
      nowIso: AT,
    }),
  );
  return created.key.id;
}

/**
 * Every mutating key operation, by name, as a one-argument call.
 *
 * Table-driven, because the rule is that every mutator refuses. The source scan at the
 * bottom checks that this list is complete.
 */
const MUTATORS: ReadonlyArray<{
  name: string;
  run: (session: SessionCredential, apiKeyId: string) => Promise<unknown>;
}> = [
  {
    name: 'createApiKey',
    run: (session) =>
      createApiKey(pool, {
        session,
        label: 'a new credential',
        scopes: ['outputs:write'],
        dailyCapUc: 1_000,
        nowIso: AT,
      }),
  },
  {
    name: 'updateApiKey (rename)',
    run: (session, apiKeyId) => updateApiKey(pool, { session, apiKeyId, label: 'renamed', nowIso: AT }),
  },
  {
    name: 'updateApiKey (widen scopes)',
    run: (session, apiKeyId) =>
      updateApiKey(pool, { session, apiKeyId, scopes: ['outputs:write', 'ssh:write'], nowIso: AT }),
  },
  {
    name: 'updateApiKey (raise the cap)',
    run: (session, apiKeyId) =>
      updateApiKey(pool, { session, apiKeyId, dailyCapUc: 1_000_000_000, nowIso: AT }),
  },
  {
    name: 'setApiKeyEnabled (disable)',
    run: (session, apiKeyId) =>
      setApiKeyEnabled(pool, { session, apiKeyId, enabled: false, nowIso: AT }),
  },
  {
    name: 'setApiKeyEnabled (enable)',
    run: (session, apiKeyId) =>
      setApiKeyEnabled(pool, { session, apiKeyId, enabled: true, nowIso: AT }),
  },
  {
    name: 'deleteApiKey',
    run: (session, apiKeyId) => deleteApiKey(pool, { session, apiKeyId, nowIso: AT }),
  },
];

describe('a wallet that may not act cannot manage API keys', { skip }, () => {
  for (const [state, expected] of [
    [{ status: 'frozen' as WalletStatus }, 'wallet_frozen'],
    [{ status: 'closed' as WalletStatus }, 'forbidden'],
    [{ sanctions: 'blocked' as SanctionsStatus }, 'wallet_sanctioned'],
  ] as const) {
    const label = state.status ?? `sanctions ${String(state.sanctions)}`;

    test(`every key mutation is refused with ${expected} for a ${label} wallet`, async () => {
      const { session, walletId, token } = await signedIn();
      const apiKeyId = await keyFor(session);
      await setWalletState(walletId, state);
      // Re-resolved, as every request does: the refusal must be reached through the
      // credential the route holds, not one hand-built for the test.
      const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;

      for (const mutator of MUTATORS) {
        await assert.rejects(
          () => mutator.run(frozen, apiKeyId),
          (error: unknown) => {
            assert.ok(isWattError(error), `${mutator.name} threw something that is not a WattError`);
            assert.equal(error.code, expected, mutator.name);
            assert.equal(error.status, 403, mutator.name);
            return true;
          },
          `${mutator.name} let a ${label} wallet through`,
        );
      }
    });
  }

  test('the refusal happens before anything is written', async () => {
    // The guard is the first statement in each mutator, ahead of the field validation,
    // the key lookup and the audit insert. Below any of those, a frozen wallet's refused
    // call could still leave a row behind.
    const { session, walletId, token } = await signedIn();
    const apiKeyId = await keyFor(session);
    await setWalletState(walletId, { status: 'frozen' });
    const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;

    const auditBefore = await pool.query('SELECT count(*)::int AS n FROM audit_log WHERE actor_id = $1', [walletId]);
    for (const mutator of MUTATORS) {
      await assert.rejects(() => mutator.run(frozen, apiKeyId));
    }

    const keys = await pool.query('SELECT count(*)::int AS n FROM api_keys WHERE wallet_id = $1', [walletId]);
    assert.equal(keys.rows[0]?.['n'], 1, 'no second key was minted');
    const auditAfter = await pool.query('SELECT count(*)::int AS n FROM audit_log WHERE actor_id = $1', [walletId]);
    assert.equal(
      auditAfter.rows[0]?.['n'],
      auditBefore.rows[0]?.['n'],
      'a refused mutation wrote an audit row, so it got past the guard',
    );

    const row = await pool.one<{ label: string; scopes: string; daily_cap_uc: string; enabled: boolean; deleted_at: string | null }>(
      'SELECT label, scopes, daily_cap_uc, enabled, deleted_at FROM api_keys WHERE id = $1',
      [apiKeyId],
    );
    assert.equal(row?.label, 'agent', 'the key was renamed by a frozen wallet');
    assert.equal(row?.scopes, 'outputs:write', 'a frozen wallet widened its scopes');
    assert.equal(Number(row?.daily_cap_uc), 1_000_000, 'a frozen wallet raised its cap');
    assert.equal(row?.enabled, true);
    assert.equal(row?.deleted_at, null, 'a frozen wallet deleted a key');
  });

  test('the frozen refusal carries the timestamp and the contact a user can act on', async () => {
    const { session, walletId, token } = await signedIn();
    await keyFor(session);
    await setWalletState(walletId, { status: 'frozen' });
    const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;

    await assert.rejects(
      () => createApiKey(pool, { session: frozen, label: 'x', scopes: ['outputs:write'], dailyCapUc: 0, nowIso: AT }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.details?.['contact'], 'abuse@watt.locker');
        assert.equal(error.details?.['frozen_at'], AT, 'the user is told when, so they can say what happened then');
        return true;
      },
    );
  });

  test('the kill switch cannot be flipped back on, whatever position it is in', async () => {
    // `setApiKeyEnabled` returns early and idempotently when the switch is already in
    // the requested position, so a guard placed after that return would let a frozen
    // wallet through on that path. An operator freezing an account disables its keys,
    // which puts every key in the state that takes the early return.
    const { session, walletId, token } = await signedIn();
    const apiKeyId = await keyFor(session);
    await transaction(pool, (tx) => setApiKeyEnabled(tx, { session, apiKeyId, enabled: false, nowIso: AT }));
    await setWalletState(walletId, { status: 'frozen' });
    const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;

    // Already disabled: asking for `false` is the no-op path, and asking for `true` is
    // the real re-arming. Both are mutating calls, so both are refused.
    for (const enabled of [false, true]) {
      await assert.rejects(
        () => setApiKeyEnabled(pool, { session: frozen, apiKeyId, enabled, nowIso: AT }),
        (error: unknown) => isWattError(error) && error.code === 'wallet_frozen',
        `setApiKeyEnabled(${String(enabled)}) was allowed`,
      );
    }
    const row = await pool.one<{ enabled: boolean }>('SELECT enabled FROM api_keys WHERE id = $1', [apiKeyId]);
    assert.equal(row?.enabled, false, 'the switch is still down');
  });

  test('an already-deleted key is still refused, not answered idempotently', async () => {
    // As for the kill switch: `deleteApiKey` returns silently for a key that is already
    // gone. A frozen wallet must get the refusal either way, so the answer never depends
    // on state the caller can probe.
    const { session, walletId, token } = await signedIn();
    const apiKeyId = await keyFor(session);
    await transaction(pool, (tx) => deleteApiKey(tx, { session, apiKeyId, nowIso: AT }));
    await setWalletState(walletId, { status: 'frozen' });
    const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;

    await assert.rejects(
      () => deleteApiKey(pool, { session: frozen, apiKeyId, nowIso: AT }),
      (error: unknown) => isWattError(error) && error.code === 'wallet_frozen',
    );
  });
});

describe('the guard does not go further than it should', { skip }, () => {
  test('a frozen wallet still signs in, reads its balance, lists its keys and reads its receipts', async () => {
    // §3 of errors.md and `safety/runbook.md`: reads of own data keep working during a
    // freeze, so a customer can still see their money.
    const { session, walletId, token } = await signedIn();
    const apiKeyId = await keyFor(session);
    await setWalletState(walletId, { status: 'frozen' });

    // Signing in with the existing session still resolves.
    const frozen = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;
    assert.equal(frozen.wallet.status, 'frozen', 'the credential knows, and is still issued');
    requireScope(frozen, 'keys:read');

    const list = await listApiKeys(pool, { walletId, limit: 10, nowIso: AT });
    assert.equal(list.data.length, 1, 'a frozen wallet can see the keys it owns');
    const one = await getApiKey(pool, { walletId, apiKeyId, nowIso: AT });
    assert.equal(one.id, apiKeyId);
    const usage = await apiKeyUsage(pool, { walletId, apiKeyId, nowIso: AT });
    assert.equal(usage.api_key_id, apiKeyId);

    const balance = await balanceOf(pool, walletId);
    assert.equal(balance.walletId, walletId, 'a frozen wallet can still see its money');
    const receipts = await listReceipts(pool, { walletId });
    assert.deepEqual(receipts.data, [], 'and read its receipts, of which it has none yet');
  });

  test('an unscreened wallet can still create its first key', async () => {
    // `sanctions_status` defaults to `'unchecked'` for every wallet and only leaves that
    // value once something screens the address (`spec/data-model.md` §2.1). A guard that
    // refused `'unchecked'` would refuse every first-time user.
    const { session } = await signedIn({ sanctions: 'unchecked' });
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, { session, label: 'first key', scopes: ['outputs:write'], dailyCapUc: 1_000, nowIso: AT }),
    );
    assert.match(created.secret, /^wk_[0-9A-HJKMNP-TV-Z]{32}$/);
  });

  test('a flagged wallet can still manage its keys', async () => {
    // The matrix in `safety/sanctions/types.ts` refuses `'flagged'` on a payout alone,
    // the one leg where WATT sends value, and allows service, deposits and everything
    // else, because a flag is usually indirect exposure that many ordinary addresses
    // have. Managing a key moves no money, and `assertMutable` must not become a second,
    // stricter copy of that matrix.
    const { session } = await signedIn({ sanctions: 'flagged' });
    const apiKeyId = await keyFor(session);
    const updated = await transaction(pool, (tx) =>
      updateApiKey(tx, { session, apiKeyId, label: 'renamed while flagged', nowIso: AT }),
    );
    assert.equal(updated.label, 'renamed while flagged');
    const off = await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId, enabled: false, nowIso: AT }),
    );
    assert.equal(off.enabled, false, 'a flagged wallet can still reach its own kill switch');
  });
});

describe('the guard cannot be half-applied', () => {
  /**
   * The only group here that needs no database.
   *
   * It takes `session: SessionCredential` as the definition of a mutator, the convention
   * `keys.ts` states in its header, and checks that each such function calls
   * `assertMutable`. `sign-in.test.ts` scans the tree the same way.
   */
  const sourceFunctions = (): Array<{ file: string; name: string; body: string }> => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const found: Array<{ file: string; name: string; body: string }> = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      const text = readFileSync(join(dir, entry.name), 'utf8');
      // Each chunk runs from one top-level `export function` to the next, which is enough
      // to tell a signature and a body apart in a file that declares one per export.
      const chunks = text.split(/\nexport (?:async )?function /).slice(1);
      for (const chunk of chunks) {
        const name = /^(\w+)/.exec(chunk)?.[1];
        if (name !== undefined) found.push({ file: entry.name, name, body: chunk });
      }
    }
    return found;
  };

  test('every function taking a SessionCredential calls assertMutable', () => {
    const unguarded = sourceFunctions()
      .filter((fn) => /session: SessionCredential/.test(fn.body))
      .filter((fn) => !/assertMutable\(/.test(fn.body))
      .map((fn) => `${fn.file}: ${fn.name}`);

    assert.deepEqual(
      unguarded,
      [],
      'these mutate on behalf of a wallet without checking that the wallet may act — ' +
        'which is how `assertMutable` came to have zero callers:\n  ' +
        unguarded.join('\n  '),
    );
  });

  test('the list of mutators is exactly the four this file drives', () => {
    // A fifth mutator fails this test until it is added to `MUTATORS` above, which is
    // what proves its guard refuses rather than merely being present.
    const mutators = sourceFunctions()
      .filter((fn) => /session: SessionCredential/.test(fn.body))
      .map((fn) => `${fn.file}: ${fn.name}`)
      .sort();

    assert.deepEqual(mutators, [
      'keys.ts: createApiKey',
      'keys.ts: deleteApiKey',
      'keys.ts: setApiKeyEnabled',
      'keys.ts: updateApiKey',
    ]);
  });

  test('the read operations do not call assertMutable', () => {
    // A freeze that stopped the reads too would hide a customer's money from them.
    // These three are the whole of `keys.ts`'s read surface.
    const guardedReads = sourceFunctions()
      .filter((fn) => ['getApiKey', 'listApiKeys', 'apiKeyUsage'].includes(fn.name))
      .filter((fn) => /assertMutable\(/.test(fn.body))
      .map((fn) => fn.name);

    assert.deepEqual(guardedReads, [], 'a frozen wallet must still be able to see what it owns');
  });
});
