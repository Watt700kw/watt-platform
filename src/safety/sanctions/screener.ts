/**
 * The screener: a provider, a cache, and the ordering guard.
 *
 * The ordering is enforced by structure rather than by documentation.
 * `screenThenSettle` owns the settlement call: the only way to settle a payment is to
 * hand the settle function to the screener, so the screen cannot be skipped or moved
 * after it. See `policy.md` §5.2 for why that ordering is required.
 */

import type { Clock, Severity } from '../types.ts';
import { normaliseAddress, systemClock } from '../types.ts';
import type { IncidentDraft, IncidentStore } from '../incidents.ts';
import type {
  SanctionsAction,
  SanctionsFinding,
  SanctionsOutcome,
  SanctionsProvider,
  SanctionsStatus,
} from './types.ts';
import { decide } from './types.ts';

/**
 * Where a determination is persisted, so that `wallets.sanctions_status` has a writer.
 *
 * Guards in payments, auth and the ledger read that column, and it defaults to
 * `'unchecked'`. Without a writer it would stay `'unchecked'` for the life of a wallet
 * and those guards would have nothing to enforce. This is the port; the adapter over
 * the `wallets` table lives in `src/auth/sanctions.ts`.
 *
 * `spec/data-model.md` §2.1 defines both columns, `sanctions_status` and
 * `sanctions_checked_at`.
 */
export type WalletSanctionsStore = {
  record: (args: {
    walletId: string;
    status: SanctionsStatus;
    checkedAtMs: number;
    matched: readonly string[];
  }) => Promise<void>;
};

export type ScreenerConfig = {
  provider: SanctionsProvider;
  incidents: IncidentStore;
  clock: Clock;
  chainId: number;
  timeoutMs: number;
  /**
   * Null where no wallet row exists to write to yet. That is the normal case for an
   * x402 payer on their first request, which is why this is nullable. A live screen is
   * never skipped for want of somewhere to cache it.
   */
  wallets: WalletSanctionsStore | null;
  /**
   * How long a determination is reused, on the inbound paths only.
   *
   * Sanctions lists change on the order of days, and re-screening every x402 request
   * would put a vendor call on the hot path of the cheapest operation in the product.
   * Six hours is a deliberate exposure window for value coming in: an address added to
   * a list is unscreened here for up to that long. `GATES.md` G-17 asks for list
   * updates to invalidate the cache, which is what bounds the window in practice.
   *
   * It does not apply to `payout`. See `NEVER_CACHED` below.
   */
  cacheTtlMs: number;
};

type CacheRow = { finding: SanctionsFinding; expiresAtMs: number };

/**
 * Actions that are never answered from cache.
 *
 *   - Inbound (`deposit`, `x402_settle`). Screening a stale `clear` and accepting funds
 *     from a newly listed address is bad but recoverable: the operator holds the
 *     money, so it can be frozen, segregated and reported.
 *   - Outbound (`payout`). Screening a stale `clear` and sending funds to a newly
 *     listed address is not recoverable. The transfer is on chain.
 *
 * The same reasoning makes `decide()` refuse `flagged` on a payout and nowhere else,
 * and underlies G-27: the difference between the two directions is reversibility, not
 * amount.
 *
 * The cost is one vendor call per payout, and a payout refused while the screening
 * vendor is down. Both are acceptable here, where they would not be on an x402 round
 * trip: a payout is already asynchronous (`202`, submitted, confirmed at twelve
 * blocks), so a delay is an inconvenience, whereas a vendor call on the x402 hot path
 * would defeat the protocol. A screening outage that stops value from leaving is the
 * correct default. `decide('unchecked', 'payout')` already refuses, so the cache
 * agrees with the matrix rather than overriding it.
 *
 * A payout screen still writes the cache. It does not read it.
 */
const NEVER_CACHED: ReadonlySet<SanctionsAction> = new Set<SanctionsAction>(['payout']);

export class SanctionsScreener {
  readonly #config: ScreenerConfig;
  readonly #cache = new Map<string, CacheRow>();

  constructor(config: ScreenerConfig) {
    this.#config = config;
  }

  /**
   * Get a determination for an address.
   *
   * A provider failure yields `unchecked`, not `clear`. `decide()` then refuses every
   * money movement, so a screening outage stops value moving instead of letting it move
   * unscreened. This is the same fail-closed choice as `policy.md` §3.2, for the same
   * reason: failing open would be reachable by an attacker who creates load.
   */
  async statusOf(address: string, fresh = false): Promise<SanctionsFinding> {
    const key = normaliseAddress(address);
    const now = this.#config.clock.nowMs();

    if (!fresh) {
      const cached = this.#cache.get(key);
      if (cached !== undefined && cached.expiresAtMs > now) return cached.finding;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    let finding: SanctionsFinding;
    try {
      finding = await Promise.race([
        this.#config.provider.screen(key, this.#config.chainId, controller.signal),
        new Promise<never>((_r, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error(`sanctions provider "${this.#config.provider.name}" timed out`)),
          );
        }),
      ]);
      if (!isStatus(finding.status)) {
        finding = unchecked(now, `provider returned an unknown status: ${String(finding.status)}`);
      }
    } catch (cause) {
      finding = unchecked(now, cause instanceof Error ? cause.message : String(cause));
    } finally {
      clearTimeout(timer);
    }

    /* An `unchecked` result is not cached. Caching a failure would turn one brief
     * vendor fault into six hours of refused top-ups. */
    if (finding.status !== 'unchecked') {
      this.#cache.set(key, { finding, expiresAtMs: now + this.#config.cacheTtlMs });
    }
    return finding;
  }

  /** Invalidate one address, or everything. For `GATES.md` G-17 list updates. */
  invalidate(address?: string): void {
    if (address === undefined) this.#cache.clear();
    else this.#cache.delete(normaliseAddress(address));
  }

  /**
   * Screen an address for an action, opening an incident where the policy says to.
   *
   * `walletId` may be null. An x402 payer screened before their wallet row exists is
   * the normal case: the address is known before anything else is.
   *
   * `payout` is screened live, never from cache. See `NEVER_CACHED`.
   */
  async check(
    address: string,
    action: SanctionsAction,
    walletId: string | null,
  ): Promise<SanctionsOutcome & { finding: SanctionsFinding }> {
    const finding = await this.statusOf(address, NEVER_CACHED.has(action));
    const outcome = decide(finding.status, action);

    /* Persist the determination, so that the cached column the guards read does not
     * stay `'unchecked'`.
     *
     * Three rules:
     *
     *   - `'unchecked'` is never written. It records a failure to screen, not a finding
     *     about the address, and writing it would overwrite a good `'clear'` with the
     *     record of a vendor outage.
     *   - A failure to write is logged, not thrown. The live screen has already
     *     happened, and this request's decision does not depend on the cache. Failing
     *     the request would turn a cache problem into a refused payment. The incident
     *     write in `screening/pipeline.ts` does throw, because there the record is the
     *     evidence for a refusal about to be made.
     *   - No wallet, no write. An x402 payer has no row on their first request.
     */
    if (
      this.#config.wallets !== null &&
      walletId !== null &&
      finding.status !== 'unchecked'
    ) {
      try {
        await this.#config.wallets.record({
          walletId,
          status: finding.status,
          checkedAtMs: finding.checkedAtMs,
          matched: finding.matched,
        });
      } catch (cause) {
        console.error('[safety] could not persist a sanctions determination:', cause);
      }
    }

    if (outcome.incidentSeverity !== null) {
      const draft: IncidentDraft = {
        kind: 'sanctions_hit',
        severity: outcome.incidentSeverity satisfies Severity,
        walletId,
        refType: 'wallet',
        refId: walletId,
        detail: {
          action,
          status: finding.status,
          matched: finding.matched,
          provider: this.#config.provider.name,
          providerRef: finding.providerRef,
          allowed: outcome.allowed,
          reason: outcome.reason,
          /* The address is the subject of the determination, so unlike a prompt it must
           * be on the record: a reviewer cannot assess a sanctions hit without it, and
           * it is already public on chain. */
          address: normaliseAddress(address),
        },
      };
      await this.#config.incidents.open(draft, finding.checkedAtMs);
    }

    return { ...outcome, finding };
  }
}

export type SettleRefusal = {
  settled: false;
  outcome: SanctionsOutcome;
  finding: SanctionsFinding;
};

export type SettleSuccess<T> = { settled: true; value: T; finding: SanctionsFinding };

/**
 * Screen, then settle. The only supported way to settle an x402 payment.
 *
 * This function enforces `policy.md` §5.2. If a payment is settled and then refused,
 * the money is on the books from a sanctioned party, and the `out_failed_is_free`
 * constraint in `spec/data-model.md` §6 requires `refunded_uc = charged_uc` to store
 * the resulting `blocked` output. The schema would then compel a return of funds to a
 * sanctioned address, which is itself the violation. Both obligations cannot be
 * satisfied after settlement.
 *
 * The screen therefore owns the settlement call. `settle` is not invoked at all on a
 * refusal, so nothing is settled, nothing is charged, and there is nothing to return.
 *
 * The payments module calls this with its own settlement function. The output path and
 * the agent layer reach it through payments.
 */
export async function screenThenSettle<T>(args: {
  screener: SanctionsScreener;
  payerAddress: string;
  walletId: string | null;
  settle: () => Promise<T>;
}): Promise<SettleSuccess<T> | SettleRefusal> {
  const { screener, payerAddress, walletId, settle } = args;
  const checked = await screener.check(payerAddress, 'x402_settle', walletId);
  if (!checked.allowed) {
    const { finding, ...outcome } = checked;
    return { settled: false, outcome, finding };
  }
  return { settled: true, value: await settle(), finding: checked.finding };
}

function isStatus(value: unknown): value is SanctionsStatus {
  return value === 'unchecked' || value === 'clear' || value === 'flagged' || value === 'blocked';
}

function unchecked(now: number, why: string): SanctionsFinding {
  return { status: 'unchecked', matched: [`screening_failed:${why}`], providerRef: null, checkedAtMs: now };
}

/** In-memory, for tests and for a single-process deployment. */
export class InMemoryWalletSanctionsStore implements WalletSanctionsStore {
  readonly rows = new Map<string, { status: SanctionsStatus; checkedAtMs: number }>();

  async record(args: {
    walletId: string;
    status: SanctionsStatus;
    checkedAtMs: number;
  }): Promise<void> {
    this.rows.set(args.walletId, { status: args.status, checkedAtMs: args.checkedAtMs });
  }
}

export const SANCTIONS_DEFAULTS = Object.freeze({
  clock: systemClock,
  timeoutMs: 3_000,
  cacheTtlMs: 6 * 60 * 60 * 1000,
  wallets: null,
});
