/**
 * Assembling a `SettlementContext` for the read routes.
 *
 * ## `readOnlySettlementContext` is partial by construction
 *
 * It returns exactly the ports the read handlers touch, and the type says so: a
 * `Pick<SettlementContext, …>`, not a `SettlementContext` with holes in it. Mounting
 * `GET /v1/payouts` against this type-checks. Mounting `POST /v1/payouts` against it
 * does not compile. A context with `chain` set to something that throws would let the
 * write routes mount and fail at request time.
 *
 * ## What the write paths need
 *
 * Three ports have no production implementation in this repository:
 *
 *   - `TreasurySigner` needs a KMS or remote-signer client. `readTreasuryConfig(env)`
 *     refuses to boot on a plaintext key.
 *   - `ChainClient` with writes. `src/chain/rpc.ts` implements the reads only.
 *   - `FeeOracle` needs `eth_estimateGas`/`eth_feeHistory` plus the ETH rate.
 *
 * Top-ups by plain transfer need none of them; see `transfer-topups.ts`.
 */

import type { Pool, Queryable } from '../../db/pool.ts';
import type { SettlementContext } from '../context.ts';
import {
  pgDepositStore,
  pgPayoutStore,
  pgReceiptStore,
  pgSealStore,
  pgTopupIntentStore,
} from './stores.ts';
import { signatureVerifier } from '../../chain/eip712.ts';
import { CHAIN_ID } from '../../chain/constants.ts';
import { SANCTIONS_DEFAULTS, SanctionsScreener } from '../../safety/sanctions/screener.ts';
import type { SanctionsProvider } from '../../safety/sanctions/types.ts';
import type { IncidentStore } from '../../safety/incidents.ts';
import type { Clock } from '../../safety/types.ts';
import { walletSanctionsStore } from '../../auth/sanctions.ts';

/**
 * The ports the read handlers need, and only those.
 *
 * Serves, with no chain client and no treasury:
 *
 *     GET /v1/payouts            GET /v1/deposits         GET /v1/public/seals
 *     GET /v1/payouts/{id}       GET /v1/deposits/{id}    GET /v1/public/seals/{hour}
 *     GET /v1/receipts/{id}/proof                         GET /v1/topups/intents/{id}
 *
 * The proof route is the server half of "check your own receipt against the root on
 * chain".
 */
export type ReadOnlySettlementContext = Pick<
  SettlementContext,
  'deposits' | 'payouts' | 'receipts' | 'seals' | 'intents'
>;

/**
 * Build the read-side ports over a pool or an open transaction.
 *
 * Takes a `Queryable`, not a `Pool`, so the same adapters serve a handler and a caller
 * already inside a transaction. `spec/ledger.md` §6 requires the idempotency claim, the
 * ledger entry and the row recording it to commit together, so no adapter opens its own
 * connection.
 */
export function readOnlySettlementContext(db: Queryable): ReadOnlySettlementContext {
  return {
    deposits: pgDepositStore(db),
    // Intents are here for the read alone: `GET /v1/topups/intents/{id}` reports the
    // state of an intent the client already created, and needs no chain client, no
    // treasury and no fee source. Creating one needs all three.
    intents: pgTopupIntentStore(db),
    payouts: pgPayoutStore(db),
    receipts: pgReceiptStore(db),
    seals: pgSealStore(db),
  };
}

/**
 * The ports with no production implementation. Named so the list is checkable.
 *
 * `verifier` is not on it: `src/chain/eip712.ts` implements it.
 */
export const UNIMPLEMENTED_PORTS = Object.freeze(['chain', 'treasury', 'fees'] as const);

export type UnimplementedPort = (typeof UNIMPLEMENTED_PORTS)[number];

export class SettlementPortUnavailable extends Error {
  readonly port: UnimplementedPort;
  constructor(port: UnimplementedPort, why: string) {
    super(
      `the settlement port "${port}" has no production implementation: ${why}. ` +
        `Every write path — top-ups, payouts and x402 settlement — needs it, so this ` +
        `is a request rather than something to stub. See src/payments/pg/context.ts.`,
    );
    this.name = 'SettlementPortUnavailable';
    this.port = port;
  }
}

const WHY: Readonly<Record<UnimplementedPort, string>> = Object.freeze({
  chain: 'it needs an RPC endpoint for Robinhood Chain (eip155:4663)',
  treasury:
    'signing is behind a scheme:// reference to a key service the deployment has to ' +
    'choose',
  fees: 'it needs eth_estimateGas/eth_feeHistory and the ETH rate',
});

/**
 * The whole context, once the missing adapters exist.
 *
 * It throws, naming which port and why, instead of returning an object whose chain
 * client fails on the first request. A composition root that cannot be built is a
 * startup failure; a context that builds and then throws inside a payout is the same
 * defect discovered by a user. `readTreasuryConfig` refuses to boot on a plaintext key
 * for the same reason.
 *
 * When the adapters exist this takes them as arguments. The signature is the one it
 * will keep, so `createApp` can be written against it.
 */
export function settlementContext(
  _pool: Pool,
  _config: { treasuryAddress: string },
): SettlementContext {
  const port = UNIMPLEMENTED_PORTS[0];
  throw new SettlementPortUnavailable(port, WHY[port]);
}

/**
 * The signature verifier, which can be wired on its own.
 *
 * Separate from `settlementContext` because it needs no pool, no config and no network:
 * it is local `secp256k1` recovery over an EIP-712 digest. Exported here so the
 * composition root takes it from the same place as everything else.
 */
export const verifier = signatureVerifier;

/**
 * The production screener, always built with a writer.
 *
 * `ScreenerConfig.wallets` is nullable, correctly: an x402 payer has no wallet row on
 * their first request, and a live screen must never be skipped for want of somewhere to
 * cache it. A screener built without a writer is therefore valid, compiles, screens
 * correctly, and persists nothing, which would leave `wallets.sanctions_status`
 * unwritten and every check that reads it ineffective.
 *
 * So the production screener is built here with the writer attached, and this function
 * has no variant that omits it.
 *
 * The caller supplies the provider. `DenylistProvider` is a real control for direct
 * list matching and does no indirect-exposure screening. It ships with an empty list,
 * because a stale copy of a list presented as authoritative is worse than none.
 * `src/safety/GATES.md` G-18 is the gate that the deployed list is real.
 */
export function settlementScreener(args: {
  pool: Queryable;
  provider: SanctionsProvider;
  incidents: IncidentStore;
  clock: Clock;
}): SanctionsScreener {
  return new SanctionsScreener({
    ...SANCTIONS_DEFAULTS,
    provider: args.provider,
    incidents: args.incidents,
    clock: args.clock,
    chainId: CHAIN_ID,
    // Always attached. Not a parameter, so it cannot be passed as `null`.
    wallets: walletSanctionsStore(args.pool),
  });
}
