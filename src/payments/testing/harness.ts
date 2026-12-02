/**
 * One call that wires payments against the test harness. Test support only.
 *
 * Everything here is in memory and nothing touches a network, a credential or real
 * money. The chain is `test/harness/chain.ts`, the bus is `test/harness/events.ts`, the
 * clock is one a test controls, and the ledger is the stand-in in `ledger.ts`.
 *
 * `ChainStub` is passed as the `ChainClient` and as the `SignatureVerifier` directly,
 * with no adapter, so the call path a test exercises is the call path that ships.
 */

import { USDG_DOMAIN_NAME, ChainStub, testWallet, type TestWallet } from '../../../test/harness/chain.ts';
import { InMemoryIncidentStore } from '../../safety/incidents.ts';
import { SANCTIONS_DEFAULTS, SanctionsScreener } from '../../safety/sanctions/screener.ts';
import { walletSanctionsStore } from '../sanctions.ts';
import { ScriptedSanctionsProvider } from '../../safety/sanctions/stub-provider.ts';
import type { SanctionsStatus } from '../../safety/sanctions/types.ts';
import { testClock, type TestClock } from '../../../test/harness/clock.ts';
import { EventBus } from '../../../test/harness/events.ts';
import { idFactory, type IdFactory } from '../../../test/harness/ids.ts';
import { ASSET_DECIMALS, CHAIN_ID, type Asset } from '../../chain/constants.ts';
import type { AssetRate, FeeOracle, RateOracle, TokenRegistry } from '../../chain/ports.ts';
import { treasurySigner } from '../../chain/treasury.ts';
import type { SealerContext } from '../../receipts/sealing.ts';
import type { Caller, SettlementContext } from '../context.ts';
import { FakeLedger } from './ledger.ts';
import {
  MemoryDepositStore,
  MemoryIdempotency,
  MemoryIncidentStore,
  MemoryPayoutStore,
  MemoryReceiptStore,
  MemorySealStore,
  MemoryTopupIntentStore,
  MemoryWalletStore,
  MemoryX402PaymentStore,
  StubRunningMachines,
  memoryIds,
} from './stores.ts';

/** The USDG contract in tests. A fixed address, so a failing test prints the same one. */
export const TEST_USDG_ADDRESS = '0x0000000000000000000000000000000000000001';

/**
 * ETH's slot in a token registry.
 *
 * ETH is the native asset and has no contract, so the registry answers with the zero
 * address, the usual EVM convention for "not a token". It lets an EIP-712 domain be
 * built without a special case. Nothing transfers to it: an ETH top-up is a plain
 * transfer and an ETH payout is `sendTransfer`.
 */
export const NATIVE_ASSET_SENTINEL = '0x0000000000000000000000000000000000000000';

export type SettlementHarness = {
  clock: TestClock;
  chain: ChainStub;
  bus: EventBus;
  ids: IdFactory;
  ledger: FakeLedger;
  wallets: MemoryWalletStore;
  intents: MemoryTopupIntentStore;
  deposits: MemoryDepositStore;
  payouts: MemoryPayoutStore;
  x402: MemoryX402PaymentStore;
  receipts: MemoryReceiptStore;
  seals: MemorySealStore;
  incidents: MemoryIncidentStore;
  machines: StubRunningMachines;
  idempotency: MemoryIdempotency;
  ctx: SettlementContext;
  sealer: SealerContext;
  treasury: TestWallet;
  treasuryWalletId: string;
  /** A funded test wallet, registered on the chain and signed in. */
  user(options?: { label?: string; usdg?: string; eth?: string }): {
    caller: Caller;
    wallet: TestWallet;
  };
  rates: { setEth(rate: AssetRate | null): void };
  /** Set what one transfer costs, for the §9.1 netting tests. */
  setTransferFeeUc(uc: number): void;
  /** Mark an address on the sanctions list, as the screening provider would. */
  sanction(address: string, status: SanctionsStatus): void;
  /**
   * The screener's own incident store, distinct from `incidents` above.
   *
   * Exposed so tests can count: `decide('flagged', 'deposit')` allows the deposit and
   * opens an incident, so screening the same address twice in one request files the
   * same depositor twice.
   */
  sanctionsIncidents: InMemoryIncidentStore;
  /** Make the provider fail, as a vendor outage would, to test fail-closed behaviour. */
  sanctionsProviderFails(message: string): void;
};

export function settlementHarness(options: { startIso?: string } = {}): SettlementHarness {
  const clock = options.startIso === undefined ? testClock() : testClock(options.startIso);
  const chain = new ChainStub({ clock });
  const ids = idFactory({ seed: 3 });
  const bus = new EventBus({ clock, ids: idFactory({ seed: 11 }) });

  const wallets = new MemoryWalletStore(ids);
  const intents = new MemoryTopupIntentStore();
  const deposits = new MemoryDepositStore();
  const payouts = new MemoryPayoutStore();
  const x402 = new MemoryX402PaymentStore();
  const receipts = new MemoryReceiptStore();
  const seals = new MemorySealStore();
  const incidents = new MemoryIncidentStore(ids);
  const machines = new StubRunningMachines();
  const idempotency = new MemoryIdempotency();
  const ledger = new FakeLedger({ clock, wallets, receipts, bus, ids: idFactory({ seed: 23 }) });

  const treasury = chain.register(testWallet('treasury'));
  const treasuryWallet = wallets.seed({
    address: treasury.address,
    chainId: CHAIN_ID,
    status: 'active',
    kind: 'treasury',
    sanctionsStatus: 'clear',
    sanctionsCheckedAt: null,
    frozenAt: null,
  });
  // The treasury has to hold what it pays out.
  chain.fund(treasury.address, 'USDG', '1000000000000');
  chain.fund(treasury.address, 'ETH', '1000000000000000000000');

  const tokens: TokenRegistry = {
    addressFor(asset: Asset) {
      return asset === 'USDG' ? TEST_USDG_ADDRESS : NATIVE_ASSET_SENTINEL;
    },
    /* The token's own EIP-712 domain name. `USDG` is the symbol; `Global Dollar` is what
     * the deployed contract hashes into its domain separator. Signing over the wrong one
     * reverts on chain while passing every test here. See `ports.ts`. */
    domainNameFor(asset: Asset) {
      return asset === 'USDG' ? USDG_DOMAIN_NAME : 'Ether';
    },
  };

  // A fee quote the tests can move. The default is a tenth of a cent, the order of
  // magnitude of a cheap L2 transfer. The netting tests set it explicitly.
  let transferFeeUc = 1_000;
  const fees: FeeOracle = {
    async transferFeeUc() {
      return transferFeeUc;
    },
  };

  let ethRate: AssetRate | null = null;
  const rates: RateOracle = {
    rateFor(asset, atIso) {
      if (asset === 'USDG') {
        return { rateUcPerWholeUnit: 1_000_000, rateSource: 'fixed:usdg', rateAt: atIso };
      }
      if (ethRate === null) throw new Error('no ETH rate configured in this test');
      return { ...ethRate, rateAt: atIso };
    },
  };

  const signer = treasurySigner(chain, treasury.address);

  // Every address reads `clear` from this provider unless a test says otherwise. The
  // screener is a required dependency, so a test that does not set up sanctions still
  // exercises the call.
  const sanctionsProvider = new ScriptedSanctionsProvider(clock);
  const sanctionsIncidents = new InMemoryIncidentStore(clock);
  const sanctions = new SanctionsScreener({
    ...SANCTIONS_DEFAULTS,
    provider: sanctionsProvider,
    incidents: sanctionsIncidents,
    clock,
    chainId: CHAIN_ID,
    // The screener's findings land in the same `wallets` row the guards read, so the
    // tests exercise the production write path. `InMemoryWalletSanctionsStore` would be
    // a second, separate row.
    wallets: walletSanctionsStore(wallets),
  });

  const ctx: SettlementContext = {
    clock,
    ids: memoryIds(ids),
    ledger,
    chain,
    verifier: chain,
    treasury: signer,
    tokens,
    rates,
    fees,
    wallets,
    intents,
    deposits,
    payouts,
    x402,
    receipts,
    seals,
    machines,
    sanctions,
    incidents,
    idempotency,
    events: bus,
  };

  const sealer: SealerContext = {
    clock,
    treasuryWalletId: treasuryWallet.id,
    chain,
    treasury: signer,
    receipts,
    seals,
    incidents,
    events: bus,
  };

  let userCount = 0;
  return {
    clock,
    chain,
    bus,
    ids,
    ledger,
    wallets,
    intents,
    deposits,
    payouts,
    x402,
    receipts,
    seals,
    incidents,
    machines,
    idempotency,
    ctx,
    sealer,
    treasury,
    treasuryWalletId: treasuryWallet.id,
    user(opts = {}) {
      userCount += 1;
      const wallet = chain.register(testWallet(opts.label ?? `user-${userCount}`));
      if (opts.usdg !== undefined) chain.fund(wallet.address, 'USDG', opts.usdg);
      if (opts.eth !== undefined) chain.fund(wallet.address, 'ETH', opts.eth);
      const row = wallets.seed({
        address: wallet.address,
        chainId: CHAIN_ID,
        status: 'active',
        kind: 'user',
        sanctionsStatus: 'clear',
        sanctionsCheckedAt: null,
        frozenAt: null,
      });
      return {
        wallet,
        caller: {
          walletId: row.id,
          address: row.address,
          chainId: CHAIN_ID,
          credential: 'session',
          status: row.status,
          sanctionsStatus: row.sanctionsStatus,
          frozenAt: null,
        },
      };
    },
    rates: {
      setEth(rate) {
        ethRate = rate;
      },
    },
    sanction(address, status) {
      sanctionsProvider.set(address.toLowerCase(), status);
    },
    sanctionsIncidents,
    setTransferFeeUc(uc) {
      transferFeeUc = uc;
    },
    sanctionsProviderFails(message) {
      sanctionsProvider.fail(message);
    },
  };
}

/** `ASSET_DECIMALS` re-exported so a test need not reach into `src/chain` for it. */
export { ASSET_DECIMALS };
