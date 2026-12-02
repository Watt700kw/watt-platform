/**
 * Everything the settlement handlers are given, in one object.
 *
 * Constructor injection, not module-level singletons, because of `spec/ledger.md` §7.2:
 * money code never reads a clock, a provider, an RPC or an environment variable of its
 * own. Each of those is a field here, so a test can arrange a reorg, a replay or a
 * 12-block confirmation without a chain.
 */

import type { Clock } from '../../test/harness/clock.ts';
import type {
  ChainClient,
  FeeOracle,
  RateOracle,
  SignatureVerifier,
  TokenRegistry,
  TreasurySigner,
} from '../chain/ports.ts';
import type { ReceiptStore, SealStore } from '../receipts/ports.ts';
import type { SanctionsScreener } from '../safety/sanctions/screener.ts';
import type { LedgerPort } from './ledger-port.ts';
import type {
  DepositStore,
  EventPublisher,
  IdPort,
  IdempotencyPort,
  IncidentStore,
  PayoutStore,
  RunningMachinesPort,
  TopupIntentStore,
  WalletStore,
  X402PaymentStore,
} from './ports.ts';

export type SettlementContext = {
  clock: Clock;
  ids: IdPort;
  ledger: LedgerPort;
  chain: ChainClient;
  verifier: SignatureVerifier;
  treasury: TreasurySigner;
  tokens: TokenRegistry;
  rates: RateOracle;
  fees: FeeOracle;
  wallets: WalletStore;
  intents: TopupIntentStore;
  deposits: DepositStore;
  payouts: PayoutStore;
  x402: X402PaymentStore;
  /**
   * Receipts and seals, for the read side.
   *
   * The ledger writes a receipt's content through `charge()`, and the API serves
   * `/v1/receipts` and `/v1/receipts/{id}` from the pool. Payments writes a receipt's
   * place in an hour's tree and serves `/v1/receipts/{id}/proof` and
   * `/v1/public/seals`. Only the proof needs the seal.
   */
  receipts: ReceiptStore;
  seals: SealStore;
  machines: RunningMachinesPort;
  /**
   * The live sanctions screener. Required.
   *
   * `wallets.sanctions_status` is a cached column, and `guards.ts` reads it. That covers
   * a wallet already screened and says nothing about an address seen for the first
   * time. An x402 payer is always that case: there is no sign-in, no prior row, and the
   * first action taken for them is relaying a transfer.
   *
   * A deployment without it would have no screening on the paths where value crosses
   * the platform boundary, so the field is not optional and a test asserts the calls
   * happen.
   */
  sanctions: SanctionsScreener;
  incidents: IncidentStore;
  idempotency: IdempotencyPort;
  events: EventPublisher;
};

/**
 * Who is calling, and with what.
 *
 * `wallet` is resolved by authentication before any of this runs. A payout requires a
 * signed-in session and can never be authorised by an API key: "an API key can never
 * move money off the platform" (`spec/openapi.yaml` `/v1/payouts`). The credential type
 * therefore travels with the request and is never inferred.
 */
export type CallerCredential = 'session' | 'api_key' | 'x402';

export type Caller = {
  walletId: string;
  /** Lowercase. The payout destination, and never read from a request body. */
  address: string;
  chainId: number;
  credential: CallerCredential;
  status: 'active' | 'frozen' | 'closed';
  sanctionsStatus: 'unchecked' | 'clear' | 'flagged' | 'blocked';
  frozenAt: string | null;
};

export type RequestMeta = {
  requestId: string;
  idempotencyKey: unknown;
};
