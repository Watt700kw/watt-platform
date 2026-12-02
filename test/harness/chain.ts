/**
 * The local chain stub.
 *
 * Enough of Robinhood Chain to test payments without an RPC endpoint, a funded key, or
 * real money: EIP-3009 authorisations, blocks, confirmation depth, reorgs, and seal
 * writes.
 *
 * Signatures here are deterministic digests, not ECDSA. The stub holds the keypairs and
 * recomputes a signature to verify it. That is sound for testing replay protection,
 * confirmation depth, reorg handling and "credits exactly once", and useless for testing
 * signature recovery, which is tested separately against a real `secp256k1` library.
 */

import { createHash } from 'node:crypto';
import { type Clock, systemClock } from './clock.ts';

export const CHAIN_ID = 4663;
export const CAIP2 = 'eip155:4663';

/** From `spec/data-model.md` §8.2. A deposit credits at this depth, not on detection. */
export const CONFIRMATION_DEPTH = 12;

export type Asset = 'USDG' | 'ETH';

export const ASSET_DECIMALS: Record<Asset, number> = { USDG: 6, ETH: 18 };

export type TypedData = {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
};

export type Authorization = {
  from: string;
  to: string;
  value: string;
  validAfter: number;
  validBefore: number;
  nonce: string;
};

export type ChainTransaction = {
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

export type Block = {
  number: number;
  hash: string;
  minedAt: string;
  transactionHashes: string[];
};

export class ChainError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'ChainError';
    this.reason = reason;
  }
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export type TestWallet = {
  address: string;
  /** Not a real private key. A label the stub uses to recompute a deterministic signature. */
  secret: string;
};

/** A deterministic test wallet. The same label always yields the same address. */
export function testWallet(label: string): TestWallet {
  const h = digest('watt-test-wallet', label);
  return { address: `0x${h.slice(0, 40)}`, secret: digest('watt-test-secret', label) };
}

/**
 * USDG's EIP-712 domain name, which is not `USDG`.
 *
 * Confirmed against the deployed contract rather than a document: its own
 * `DOMAIN_SEPARATOR()` was reproduced from `name = "Global Dollar"`, `version = "1"`,
 * `chainId = 4663` and the token address below, and a real `TransferWithAuthorization`
 * signed over that typehash failed on balance alone — the same revert an empty account
 * gets from a plain transfer — where a bogus signature returns `InvalidSignature`.
 */
export const USDG_DOMAIN_NAME = 'Global Dollar';

export class ChainStub {
  readonly chainId = CHAIN_ID;
  private readonly clock: Clock;
  private readonly blocks: Block[] = [];
  private readonly transactions = new Map<string, ChainTransaction>();
  /** `from:nonce` for every authorisation the chain has seen. The replay guard. */
  private readonly usedAuthorizations = new Set<string>();
  private readonly balances = new Map<string, bigint>();
  private readonly wallets = new Map<string, TestWallet>();
  private sequence = 0;

  constructor(options: { clock?: Clock; startBlock?: number } = {}) {
    this.clock = options.clock ?? systemClock;
    const start = options.startBlock ?? 1_842_900;
    this.blocks.push({
      number: start,
      hash: `0x${digest('genesis', String(start))}`,
      minedAt: this.clock.nowIso(),
      transactionHashes: [],
    });
    // One block on top of genesis, so the first transaction lands somewhere a reorg can
    // reach. A chain whose earliest transaction is unreorgable cannot test the case.
    this.mine(1);
  }

  /* ---------------------------------------------------------------- wallets */

  register(wallet: TestWallet): TestWallet {
    this.wallets.set(wallet.address.toLowerCase(), wallet);
    return wallet;
  }

  fund(address: string, asset: Asset, baseUnits: string): void {
    const key = `${address.toLowerCase()}:${asset}`;
    this.balances.set(key, (this.balances.get(key) ?? 0n) + BigInt(baseUnits));
  }

  balanceOf(address: string, asset: Asset): string {
    return (this.balances.get(`${address.toLowerCase()}:${asset}`) ?? 0n).toString();
  }

  /* ------------------------------------------------------------- signatures */

  /**
   * A deterministic 65-byte value derived from the wallet's label and the typed data.
   * Not ECDSA. See the module header: this exercises replay, depth and reorg logic, not
   * signature recovery.
   */
  sign(wallet: TestWallet, typedData: TypedData): string {
    const body = stableStringify(typedData);
    const a = digest(wallet.secret, body);
    const b = digest(body, wallet.secret);
    return `0x${a}${b}1b`;
  }

  verifySignature(address: string, typedData: TypedData, signature: string): boolean {
    const wallet = this.wallets.get(address.toLowerCase());
    if (!wallet) return false;
    return this.sign(wallet, typedData) === signature;
  }

  /**
   * The EIP-712 payload an `/v1/topups/intents` response hands the wallet to sign.
   *
   * The domain name is the token's own, not its symbol: USDG's EIP-712 domain name is
   * `Global Dollar`. It is a parameter taken from the registry rather than a constant,
   * because a wrong name is invisible in tests. The server builds this object, the
   * wallet signs it, and the server verifies by recomputing the digest from the same
   * object, so a wrong name agrees with itself and the transaction only reverts with
   * `InvalidSignature` when a relayer submits it on chain. A real client reads `name()`
   * from the contract.
   */
  authorizationTypedData(auth: Authorization, tokenAddress: string, domainName = USDG_DOMAIN_NAME): TypedData {
    return {
      domain: { name: domainName, version: '1', chainId: this.chainId, verifyingContract: tokenAddress },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'TransferWithAuthorization',
      message: { ...auth },
    };
  }

  /* --------------------------------------------------------------- transfers */

  /**
   * Relay an EIP-3009 authorisation. We pay the gas; the user signs and pays none.
   *
   * Throws `authorization_replayed` for an authorisation already used, which is the
   * mechanism behind "a double-spent authorisation credits exactly once". The second
   * guard is a unique index in the schema; both are required, because the chain can
   * only report authorisations it has seen.
   */
  submitTransferWithAuthorization(args: {
    authorization: Authorization;
    signature: string;
    asset: Asset;
    tokenAddress: string;
  }): ChainTransaction {
    const { authorization: auth, asset } = args;
    const key = `${auth.from.toLowerCase()}:${auth.nonce}`;
    if (this.usedAuthorizations.has(key)) {
      throw new ChainError('authorization_replayed', 'this authorisation has already been used');
    }
    if (!this.verifySignature(auth.from, this.authorizationTypedData(auth, args.tokenAddress), args.signature)) {
      throw new ChainError('authorization_invalid', 'signature does not match the authorizer');
    }
    const nowSeconds = Math.floor(this.clock.nowMs() / 1000);
    if (nowSeconds < auth.validAfter || nowSeconds >= auth.validBefore) {
      throw new ChainError('authorization_invalid', 'authorisation is outside its validity window');
    }
    const from = auth.from.toLowerCase();
    const have = this.balances.get(`${from}:${asset}`) ?? 0n;
    if (have < BigInt(auth.value)) {
      throw new ChainError('transaction_reverted', 'insufficient token balance');
    }
    this.usedAuthorizations.add(key);
    this.balances.set(`${from}:${asset}`, have - BigInt(auth.value));
    const to = auth.to.toLowerCase();
    this.balances.set(`${to}:${asset}`, (this.balances.get(`${to}:${asset}`) ?? 0n) + BigInt(auth.value));
    return this.emit({
      from,
      to,
      asset,
      value: auth.value,
      kind: 'transfer_with_authorization',
      payload: null,
    });
  }

  /** A plain transfer, for ETH top-ups and payouts. */
  submitTransfer(args: { from: string; to: string; asset: Asset; value: string }): ChainTransaction {
    const from = args.from.toLowerCase();
    const have = this.balances.get(`${from}:${args.asset}`) ?? 0n;
    if (have < BigInt(args.value)) {
      throw new ChainError('transaction_reverted', 'insufficient balance');
    }
    this.balances.set(`${from}:${args.asset}`, have - BigInt(args.value));
    const to = args.to.toLowerCase();
    this.balances.set(`${to}:${args.asset}`, (this.balances.get(`${to}:${args.asset}`) ?? 0n) + BigInt(args.value));
    return this.emit({ from, to, asset: args.asset, value: args.value, kind: 'transfer', payload: null });
  }

  /** Write an hourly seal: `watt:receipts:v1:HOUR:ROOT`. */
  writeSeal(args: { from: string; payload: string }): ChainTransaction {
    if (!args.payload.startsWith('watt:receipts:v1:')) {
      throw new ChainError('transaction_reverted', 'not a WATT seal payload');
    }
    return this.emit({
      from: args.from.toLowerCase(),
      to: args.from.toLowerCase(),
      asset: 'ETH',
      value: '0',
      kind: 'seal',
      payload: args.payload,
    });
  }

  private emit(partial: Omit<ChainTransaction, 'hash' | 'blockNumber' | 'logIndex' | 'reverted'>): ChainTransaction {
    this.sequence += 1;
    const head = this.blocks[this.blocks.length - 1]!;
    const tx: ChainTransaction = {
      ...partial,
      hash: `0x${digest('tx', String(this.sequence), partial.kind, partial.value)}`,
      blockNumber: head.number,
      logIndex: head.transactionHashes.length,
      reverted: false,
    };
    this.transactions.set(tx.hash, tx);
    head.transactionHashes.push(tx.hash);
    return tx;
  }

  /* ------------------------------------------------------------------ blocks */

  mine(count = 1): number {
    for (let i = 0; i < count; i += 1) {
      const head = this.blocks[this.blocks.length - 1]!;
      this.blocks.push({
        number: head.number + 1,
        hash: `0x${digest('block', String(head.number + 1))}`,
        minedAt: this.clock.nowIso(),
        transactionHashes: [],
      });
    }
    return this.head();
  }

  /** Mine to confirmation depth, so a deposit becomes creditable. */
  confirm(): number {
    return this.mine(CONFIRMATION_DEPTH);
  }

  head(): number {
    return this.blocks[this.blocks.length - 1]!.number;
  }

  getTransaction(hash: string): ChainTransaction | null {
    return this.transactions.get(hash) ?? null;
  }

  confirmations(hash: string): number {
    const tx = this.transactions.get(hash);
    if (!tx) return 0;
    return Math.max(0, this.head() - tx.blockNumber + 1);
  }

  isConfirmed(hash: string): boolean {
    return this.confirmations(hash) >= CONFIRMATION_DEPTH;
  }

  getSeals(): Array<{ hash: string; payload: string; blockNumber: number }> {
    const out: Array<{ hash: string; payload: string; blockNumber: number }> = [];
    for (const tx of this.transactions.values()) {
      if (tx.kind === 'seal' && tx.payload !== null && !tx.reverted) {
        out.push({ hash: tx.hash, payload: tx.payload, blockNumber: tx.blockNumber });
      }
    }
    return out.sort((a, b) => a.blockNumber - b.blockNumber);
  }

  /* ------------------------------------------------------------------ reorgs */

  /**
   * Drop every block from `fromBlock` and orphan its transactions.
   *
   * A dropped authorisation becomes reusable, because on the new chain it never
   * happened, which is the situation the schema's unique index has to survive. An
   * orphaned deposit must be reversed in the ledger, and `spec/events.md` §3.4 says what
   * happens when the balance has already been spent: the reversal fails, the deposit is
   * marked reorged, and a human is told. The ledger never goes negative to resolve a
   * reorg.
   */
  reorg(fromBlock: number): { droppedTransactions: ChainTransaction[]; newHead: number } {
    if (fromBlock <= this.blocks[0]!.number) {
      throw new ChainError('bad_request', 'cannot reorg past the stub genesis block');
    }
    const dropped: ChainTransaction[] = [];
    while (this.blocks.length > 0 && this.blocks[this.blocks.length - 1]!.number >= fromBlock) {
      const block = this.blocks.pop()!;
      for (const hash of block.transactionHashes) {
        const tx = this.transactions.get(hash);
        if (!tx) continue;
        dropped.push(tx);
        this.transactions.delete(hash);
        if (tx.kind === 'transfer_with_authorization') {
          // On the canonical chain this authorisation was never used.
          for (const key of this.usedAuthorizations) {
            if (key.startsWith(`${tx.from}:`)) this.usedAuthorizations.delete(key);
          }
        }
        if (tx.value !== '0') {
          const fromKey = `${tx.from}:${tx.asset}`;
          const toKey = `${tx.to}:${tx.asset}`;
          this.balances.set(fromKey, (this.balances.get(fromKey) ?? 0n) + BigInt(tx.value));
          this.balances.set(toKey, (this.balances.get(toKey) ?? 0n) - BigInt(tx.value));
        }
      }
    }
    if (this.blocks.length === 0) {
      throw new ChainError('bad_request', 'reorg removed every block');
    }
    return { droppedTransactions: dropped, newHead: this.head() };
  }
}
