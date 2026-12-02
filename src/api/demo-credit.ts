/**
 * Promotional credit for a wallet signing in for the first time, on a demo deployment.
 *
 * A freshly deployed instance with no chain behind it can credit nobody, so every new
 * wallet has a zero balance and every purchase is a `402 insufficient_balance`.
 * `scripts/grant-credit.ts` solves that for an operator at a terminal; this solves it
 * for a person opening the URL.
 *
 * It is off by default, enabled by `WATT_DEMO_CREDIT_UC`, and refused outright when
 * `WATT_ENV` says this is production or staging. There is no endpoint that grants
 * credit: free credit is a budget decision, so it is a property of the deployment,
 * applied once per wallet, and a browser cannot ask for it.
 *
 * Once per wallet is enforced two ways. The grant runs only for a wallet with no ledger
 * history at all, which stops a returning visitor from collecting it again by signing in
 * again. Its idempotency key is derived from the wallet id, so two sign-ins racing each
 * other produce one grant and one replay rather than two grants. Neither stops a visitor
 * from generating a new keypair and signing in as a new wallet, which is why this is for
 * demos and refuses to run anywhere else.
 */

import { grant } from '../ledger/index.ts';
import { newId } from '../ledger/ids.ts';
import type { Pool } from '../ledger/db.ts';

/** Environments where free credit is never handed out, whatever the variable says. */
const PROTECTED = new Set(['production', 'prod', 'staging']);

export type DemoCreditError = { readonly problem: string };

/**
 * Reads the setting, or explains why there is none.
 *
 * A malformed value such as `WATT_DEMO_CREDIT_UC=$0.02` is an error rather than a silent
 * zero, so the operator is told it did not parse.
 */
export function readDemoCredit(
  env: Record<string, string | undefined>,
): { amountUc: number } | null | DemoCreditError {
  const raw = env['WATT_DEMO_CREDIT_UC'];
  if (raw === undefined || raw.trim() === '') return null;

  const environment = (env['WATT_ENV'] ?? '').toLowerCase();
  if (PROTECTED.has(environment)) {
    return { problem: `WATT_DEMO_CREDIT_UC is set but WATT_ENV=${environment}; ignoring it.` };
  }
  if (!/^\d+$/.test(raw.trim())) {
    return { problem: `WATT_DEMO_CREDIT_UC must be whole micro-credits, got "${raw}".` };
  }
  const amountUc = Number.parseInt(raw.trim(), 10);
  if (amountUc <= 0) return { problem: 'WATT_DEMO_CREDIT_UC must be greater than zero.' };
  return { amountUc };
}

export type DemoCreditGrant = {
  readonly amountUc: number;
  /** Runs the grant for a wallet that has never had an entry. Returns what it did. */
  readonly forNewWallet: (
    walletId: string,
    nowIso: string,
  ) => Promise<'granted' | 'already had history' | 'failed'>;
};

export function demoCredit(pool: Pool, amountUc: number): DemoCreditGrant {
  return {
    amountUc,
    forNewWallet: async (walletId, nowIso) => {
      const existing = await pool.one<{ count: number }>(
        'SELECT count(*)::int AS count FROM ledger_entries WHERE wallet_id = $1',
        [walletId],
      );
      if ((existing?.count ?? 1) > 0) return 'already had history';
      try {
        await grant(pool, {
          /* Derived from the wallet, not random: a second sign-in that races the first
           * replays this claim instead of writing a second grant. */
          idempotencyKey: `demo-credit-${walletId}`,
          walletId,
          grantId: newId('ledgerEntry').replace(/^led_/, 'grt_'),
          campaign: 'demo',
          amountUc,
          receiptWhat: 'credit · demo',
          occurredAt: nowIso,
        });
        return 'granted';
      } catch {
        /* Sign-in has already succeeded and must not fail because the grant did. The
         * caller logs it; the visitor sees a zero balance and a `402`, which is the
         * behaviour without this module. */
        return 'failed';
      }
    },
  };
}
