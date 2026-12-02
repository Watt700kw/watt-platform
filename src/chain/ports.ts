/**
 * Everything payments and the chain code need from the outside world, as ports.
 *
 * The shapes are identical to `test/harness/chain.ts`, so the stub satisfies them
 * structurally with no adapter. An adapter is a place where the code under test and the
 * code shipped can differ, and the property these ports protect, "a double-spent
 * authorisation credits exactly once", must be tested on the real call path.
 *
 * Nothing here reads a clock, a database or an environment variable. `occurredAt` is
 * always an argument (`spec/ledger.md` §7.2).
 */

import type { Asset } from './constants.ts';

/** A port may be sync (the stub) or async (an RPC). Callers always `await`. */
export type MaybePromise<T> = T | Promise<T>;

export type TypedData = {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
};

/** An EIP-3009 `TransferWithAuthorization`, exactly as it is signed. */
export type Authorization = {
  from: string;
  to: string;
  /** Base units, decimal string. Never a number (`spec/ledger.md` §2.3). */
  value: string;
  /** Unix seconds. */
  validAfter: number;
  /** Unix seconds. */
  validBefore: number;
  /** 32 bytes, lowercase hex. The replay key, together with `from`. */
  nonce: string;
};

export type ChainTransactionView = {
  hash: string;
  blockNumber: number;
  logIndex: number;
  from: string;
  to: string;
  asset: Asset;
  value: string;
  kind: 'transfer' | 'transfer_with_authorization' | 'seal';
  payload: string | null;
  reverted: boolean;
};

/**
 * The chain, as payments reads and writes it.
 *
 * A method that throws must throw something carrying a `reason` from the set
 * `errors.ts` maps: `authorization_replayed`, `authorization_invalid`,
 * `transaction_reverted`. Anything else is treated as the chain being unreachable and
 * surfaces as `chain_unavailable`, never as a 500, because a dead RPC is a retry.
 */
export type ChainClient = {
  readonly chainId: number;

  /** The latest block number. */
  head(): MaybePromise<number>;

  getTransaction(hash: string): MaybePromise<ChainTransactionView | null>;

  /**
   * Confirmations for a transaction, counting its own block as one. `0` for a
   * transaction the chain has never seen and for one that has been orphaned. A reorg is
   * the disappearance of a transaction, so the watcher asks for the transaction itself
   * and does not trust a cached count.
   */
  confirmations(hash: string): MaybePromise<number>;

  /** Relay an authorisation. We pay the gas; the signer pays none. */
  submitTransferWithAuthorization(args: {
    authorization: Authorization;
    signature: string;
    asset: Asset;
    tokenAddress: string;
  }): MaybePromise<ChainTransactionView>;

  /** A plain transfer. ETH top-ups in, payouts out. */
  submitTransfer(args: {
    from: string;
    to: string;
    asset: Asset;
    value: string;
  }): MaybePromise<ChainTransactionView>;

  /** Write one hour's seal: `watt:receipts:v1:HOUR:ROOT`. */
  writeSeal(args: { from: string; payload: string }): MaybePromise<ChainTransactionView>;

  /**
   * The EIP-712 payload a wallet signs for a gasless transfer.
   *
   * `domainName` is the token's own EIP-712 domain name, which is not its symbol; see
   * `TokenRegistry.domainNameFor`. It is an argument so that the one place that knows
   * which token this is also decides what to call it.
   */
  authorizationTypedData(auth: Authorization, tokenAddress: string, domainName?: string): TypedData;
};

/**
 * Recovery of an EIP-712 signature's signer.
 *
 * Verification is local `secp256k1` recovery: no chain call, no network. The production
 * implementation is `signatureVerifier()` in `eip712.ts`. The chain stub in
 * `test/harness/chain.ts` satisfies the port with deterministic digests, not ECDSA.
 *
 * Every rule that does not need recovery (the recipient, the value, the asset, the
 * chain, the validity window, the nonce, the replay guard) is verified by `eip3009.ts`
 * against the typed data itself. Recovery is the one check behind this port.
 */
export type SignatureVerifier = {
  verifySignature(address: string, typedData: TypedData, signature: string): MaybePromise<boolean>;
};

/**
 * The treasury: the account that pays the gas, receives top-ups and sends payouts.
 *
 * The key never crosses this boundary. The port exposes an address and three
 * operations; where the key lives (a KMS, an HSM, a remote signer) is the
 * implementation's concern. `treasury.ts` refuses to resolve a signer from anything
 * that looks like key material in the environment.
 */
export type TreasurySigner = {
  /** Lowercase. The `pay_to` of every challenge and the `to` of every authorisation. */
  readonly address: string;
  relayTransferWithAuthorization(args: {
    authorization: Authorization;
    signature: string;
    asset: Asset;
    tokenAddress: string;
  }): MaybePromise<ChainTransactionView>;
  sendTransfer(args: { to: string; asset: Asset; value: string }): MaybePromise<ChainTransactionView>;
  writeSeal(payload: string): MaybePromise<ChainTransactionView>;
};

/** Where a token lives on chain. Needed for the EIP-712 domain and for a challenge. */
export type TokenRegistry = {
  addressFor(asset: Asset): string;
  /**
   * The token's own EIP-712 domain name, which is not its symbol.
   *
   * A wrong name is invisible in tests. The server builds the typed data a wallet signs
   * and verifies the returned signature by recomputing the digest from the same typed
   * data, so a wrong domain name agrees with itself and the transaction reverts on
   * chain with `InvalidSignature` only when a relayer submits it.
   *
   * USDG's symbol is `USDG` and its EIP-712 domain name is `Global Dollar`, confirmed
   * by reproducing the deployed contract's own `DOMAIN_SEPARATOR()` at
   * `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` on Robinhood Chain. A real client
   * should read `name()` from the contract rather than trusting a constant.
   */
  domainNameFor(asset: Asset): string;
};

/**
 * What one whole unit of an asset is worth in micro-credits, at a moment.
 *
 * Read once, at credit time, and stored on the deposit row permanently
 * (`spec/data-model.md` §8.2: "a deposit's credit is never recomputed"). An ETH top-up
 * is priced when the transfer confirms, which is why `atIso` is an argument and the
 * oracle does not read its own clock.
 */
export type AssetRate = {
  rateUcPerWholeUnit: number;
  /** e.g. `fixed:usdg`, `oracle:chainlink`, `twap:dex`. Published in the public books. */
  rateSource: string;
  rateAt: string;
};

export type RateOracle = {
  rateFor(asset: Asset, atIso: string): MaybePromise<AssetRate>;
};

/**
 * What one transfer costs, quoted at request time.
 *
 * Separate from `RateOracle` because it has a different source: a rate is a price for
 * an asset, a fee is a gas estimate times a gas price, and only the fee changes with
 * how busy the chain is.
 *
 * It returns micro-credits. The conversion is the adapter's job, because the adapter
 * holds both the gas estimate in wei and the ETH rate to price it with.
 *
 * The quote must be a whole number of micro-credits, rounded down. The fee is
 * subtracted from what the user receives, so down favours the user, as
 * `spec/ledger.md` §3 requires. A non-integer quote is a bug in the adapter and is
 * refused, not rounded here: PostgreSQL stores `2.5` into a `bigint` column as `3` (see
 * `src/payments/money.ts`).
 *
 * This repository has no production implementation. One needs an
 * `eth_estimateGas`/`eth_feeHistory` pair against a real RPC and the ETH rate.
 */
export type FeeOracle = {
  /** The cost of sending one `asset` transfer now, in micro-credits. */
  transferFeeUc: (asset: Asset) => Promise<number>;
};
