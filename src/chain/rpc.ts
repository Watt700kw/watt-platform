/**
 * Robinhood Chain through its public JSON-RPC endpoint, for reads only.
 *
 * `ChainClient` covers reads for the watcher and three writes that need a treasury
 * signer: relaying an EIP-3009 authorisation, sending a payout, and writing an hourly
 * seal. This client implements the reads and refuses each write by name. That is enough
 * for the one money path that needs no signer: a customer sends USDG from their own
 * wallet, paying their own gas, and the server reads the result.
 *
 * ## What a "transaction" is here
 *
 * The watcher thinks in transfers, and a transaction receipt can carry several. This
 * reads the receipt and returns the first USDG `Transfer` log whose recipient is the
 * treasury, the only log a deposit can be about, with its sender, value and log index.
 * A receipt with no such log comes back with an empty `to`, so every check that compares
 * the recipient with the treasury fails. It never returns a view describing some other
 * transfer in the same transaction.
 *
 * The log is read, not the transaction's own `from`/`to`, because a USDG transfer is a
 * call to the token contract: the transaction's `to` is the token and its `value` is
 * zero. The money is in the log.
 *
 * ## Failures
 *
 * Per `ports.ts`, anything thrown without a mapped `reason` is treated as the chain
 * being unreachable and surfaces as `chain_unavailable`, never as a 500, because a dead
 * RPC is a retry. So a timeout, a bad status and a JSON-RPC error all throw plain
 * errors, and the caller's mapping does the rest.
 */

import { CHAIN_ID } from './constants.ts';
import type { ChainClient, ChainTransactionView } from './ports.ts';

/** `keccak256("Transfer(address,address,uint256)")`. */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** USDG on Robinhood Chain. Six decimals, so one base unit is one micro-credit. */
export const USDG_ADDRESS = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';

/** The public endpoint, for a deployment that does not name its own. */
export const DEFAULT_RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';

export type RpcChainOptions = {
  readonly url: string;
  /** Where deposits are paid. Compared lowercase. */
  readonly treasuryAddress: string;
  readonly usdgAddress?: string;
  readonly fetch?: typeof fetch;
  /** Per call. A public RPC that hangs must not hold the job loop. */
  readonly timeoutMs?: number;
};

type RpcLog = {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly logIndex: string;
};

type RpcReceipt = {
  readonly status: string;
  readonly blockNumber: string;
  readonly from: string;
  readonly to: string | null;
  readonly logs: readonly RpcLog[];
};

/** One USDG `Transfer` log, as the deposit scanner reads it. */
export type TransferLog = {
  readonly hash: string;
  readonly logIndex: number;
  readonly blockNumber: number;
  readonly from: string;
  readonly to: string;
  /** Base units, decimal. */
  readonly value: string;
};

/** What the scanner for unsubmitted deposits needs beyond `ChainClient`. */
export type TransferLogReader = {
  head(): Promise<number> | number;
  /** USDG transfers from `from` to `to` since `fromBlock`, oldest first. */
  transfersTo(args: { readonly from: string; readonly to: string; readonly fromBlock: number }): Promise<readonly TransferLog[]>;
  /** A block's timestamp, in seconds. */
  blockTimestamp(blockNumber: number): Promise<number>;
};

export function rpcChainClient(options: RpcChainOptions): ChainClient & TransferLogReader {
  const doFetch = options.fetch ?? fetch;
  const treasury = options.treasuryAddress.toLowerCase();
  const usdg = (options.usdgAddress ?? USDG_ADDRESS).toLowerCase();
  const timeoutMs = options.timeoutMs ?? 10_000;
  let nextId = 0;

  const call = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      nextId += 1;
      const response = await doFetch(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`robinhood chain rpc ${method}: HTTP ${String(response.status)}`);
      const body = (await response.json()) as { result?: unknown; error?: { message?: unknown } };
      if (body.error !== undefined && body.error !== null) {
        throw new Error(`robinhood chain rpc ${method}: ${String(body.error.message ?? 'error')}`);
      }
      return body.result ?? null;
    } finally {
      clearTimeout(timer);
    }
  };

  const head = async (): Promise<number> => quantity(await call('eth_blockNumber', []), 'block number');

  const receiptOf = async (hash: string): Promise<RpcReceipt | null> => {
    const raw = await call('eth_getTransactionReceipt', [hash]);
    if (raw === null) return null;
    return readReceipt(raw);
  };

  const viewOf = (hash: string, receipt: RpcReceipt): ChainTransactionView => {
    const blockNumber = quantity(receipt.blockNumber, 'receipt block number');
    const reverted = receipt.status.toLowerCase() !== '0x1';
    const log = receipt.logs.find(
      (entry) =>
        entry.address.toLowerCase() === usdg &&
        entry.topics.length === 3 &&
        (entry.topics[0] ?? '').toLowerCase() === TRANSFER_TOPIC &&
        topicAddress(entry.topics[2]) === treasury,
    );
    if (log === undefined) {
      return {
        hash,
        blockNumber,
        logIndex: 0,
        from: receipt.from.toLowerCase(),
        to: '',
        asset: 'USDG',
        value: '0',
        kind: 'transfer',
        payload: null,
        reverted,
      };
    }
    return {
      hash,
      blockNumber,
      logIndex: quantity(log.logIndex, 'log index'),
      from: topicAddress(log.topics[1]),
      to: topicAddress(log.topics[2]),
      asset: 'USDG',
      value: BigInt(log.data === '0x' ? '0x0' : log.data).toString(10),
      kind: 'transfer',
      payload: null,
      reverted,
    };
  };

  const readsOnly = (what: string): never => {
    throw new Error(
      `${what} needs the treasury signer, and this client reads only. Deposits by plain ` +
        `transfer need no signer; relaying, payouts and seals wait for one.`,
    );
  };

  const topicOf = (address: string): string => `0x${'0'.repeat(24)}${address.toLowerCase().replace(/^0x/, '')}`;

  return {
    chainId: CHAIN_ID,
    head,
    transfersTo: async ({ from, to, fromBlock }) => {
      /* Both ends are indexed, so the node answers from its log index rather than by
       * scanning: about 40 ms over a million blocks on the public endpoint. */
      const raw = await call('eth_getLogs', [
        {
          address: usdg,
          topics: [TRANSFER_TOPIC, topicOf(from), topicOf(to)],
          fromBlock: `0x${Math.max(0, fromBlock).toString(16)}`,
          toBlock: 'latest',
        },
      ]);
      if (!Array.isArray(raw)) throw new Error('robinhood chain rpc: eth_getLogs returned no list');
      return raw
        .filter((l): l is Record<string, unknown> => typeof l === 'object' && l !== null)
        .filter((l) => l['removed'] !== true)
        .map((l) => {
          const topics = Array.isArray(l['topics']) ? (l['topics'] as string[]) : [];
          return {
            hash: String(l['transactionHash']).toLowerCase(),
            logIndex: quantity(l['logIndex'], 'log index'),
            blockNumber: quantity(l['blockNumber'], 'block number'),
            from: topicAddress(topics[1]),
            to: topicAddress(topics[2]),
            value: BigInt(typeof l['data'] === 'string' && l['data'] !== '0x' ? l['data'] : '0x0').toString(10),
          };
        })
        .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    },
    blockTimestamp: async (blockNumber: number) => {
      const block = await call('eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]);
      if (typeof block !== 'object' || block === null) throw new Error('robinhood chain rpc: no such block');
      return quantity((block as Record<string, unknown>)['timestamp'], 'block timestamp');
    },
    getTransaction: async (hash: string): Promise<ChainTransactionView | null> => {
      const receipt = await receiptOf(hash);
      return receipt === null ? null : viewOf(hash, receipt);
    },
    confirmations: async (hash: string): Promise<number> => {
      const receipt = await receiptOf(hash);
      if (receipt === null) return 0;
      const included = quantity(receipt.blockNumber, 'receipt block number');
      const latest = await head();
      return Math.max(0, latest - included + 1);
    },
    submitTransferWithAuthorization: () => readsOnly('relaying an authorisation'),
    submitTransfer: () => readsOnly('sending a transfer'),
    writeSeal: () => readsOnly('writing a seal'),
    authorizationTypedData: () => readsOnly('a gasless top-up'),
  };
}

/** A hex quantity as a safe integer, or a throw naming what it was meant to be. */
function quantity(value: unknown, what: string): number {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error(`robinhood chain rpc: ${what} is not a hex quantity`);
  }
  const parsed = Number.parseInt(value, 16);
  if (!Number.isSafeInteger(parsed)) throw new Error(`robinhood chain rpc: ${what} is out of range`);
  return parsed;
}

/** The address in an indexed `address` topic: the last 20 of its 32 bytes. */
function topicAddress(topic: string | undefined): string {
  if (topic === undefined || !/^0x[0-9a-f]{64}$/i.test(topic)) return '';
  return `0x${topic.slice(26).toLowerCase()}`;
}

function readReceipt(raw: unknown): RpcReceipt {
  if (typeof raw !== 'object' || raw === null) throw new Error('robinhood chain rpc: receipt is not an object');
  const r = raw as Record<string, unknown>;
  const logs = Array.isArray(r['logs']) ? r['logs'] : [];
  return {
    status: typeof r['status'] === 'string' ? r['status'] : '0x0',
    blockNumber: typeof r['blockNumber'] === 'string' ? r['blockNumber'] : '',
    from: typeof r['from'] === 'string' ? r['from'] : '',
    to: typeof r['to'] === 'string' ? r['to'] : null,
    logs: logs
      .filter((l): l is Record<string, unknown> => typeof l === 'object' && l !== null)
      .map((l) => ({
        address: typeof l['address'] === 'string' ? l['address'] : '',
        topics: Array.isArray(l['topics']) ? l['topics'].filter((t): t is string => typeof t === 'string') : [],
        data: typeof l['data'] === 'string' ? l['data'] : '0x',
        logIndex: typeof l['logIndex'] === 'string' ? l['logIndex'] : '0x0',
      })),
  };
}
