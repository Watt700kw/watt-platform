#!/usr/bin/env node
/**
 * The operator's hand on the community-hosts market (`docs/marketplace.md` D-5, D-20,
 * D-21, §12.4). Every payout to a host is decided by a person, and this is where they
 * decide it; every invitation and every GPU model sold is written here too.
 *
 *     DATABASE_URL=... node scripts/host-ops.ts requests
 *     DATABASE_URL=... node scripts/host-ops.ts approve hpr_… --operator <who>
 *     DATABASE_URL=... node scripts/host-ops.ts record hpr_… 0x<tx hash> --operator <who>
 *     DATABASE_URL=... node scripts/host-ops.ts withdraw hpr_… --operator <who> --reason <why>
 *     DATABASE_URL=... node scripts/host-ops.ts reject hpr_… --operator <who> --note <why>
 *     DATABASE_URL=... node scripts/host-ops.ts invite host|customer 0x… --operator <who>
 *     DATABASE_URL=... node scripts/host-ops.ts uninvite host|customer 0x…
 *     DATABASE_URL=... node scripts/host-ops.ts gpu-model "<driver model name>" <class slug> <min memory bytes> <bench max ms>
 *     DATABASE_URL=... node scripts/host-ops.ts market on|off
 *
 * **It sends no money.** `approve` releases what is owed onto the host's balance and
 * debits it as a payout to the host wallet's own address, then prints what to send; the
 * operator sends it from the treasury by hand; `record` writes it as paid only once the
 * chain shows that transfer at depth. `approve` screens the wallet live against the
 * deployment's sanctions list first, and `record` and `withdraw` read the chain, so those
 * three need what the API needs for deposits: `TREASURY_ADDRESS`, and the list and the
 * RPC it loads.
 */

import type { TransferLogReader } from '../src/chain/rpc.ts';
import { Pool } from '../src/ledger/db.ts';
import { newId } from '../src/ledger/ids.ts';
import { str, timestamp, uc } from '../src/ledger/rows.ts';
import { marketplaceContext, type MarketplaceContext } from '../src/marketplace/context.ts';
import {
  approveHostPayout,
  recordHostPayoutTransfer,
  rejectHostPayout,
  withdrawHostPayout,
} from '../src/marketplace/payouts.ts';
import { settlementScreener } from '../src/payments/pg/context.ts';
import { pgSafetyIncidentStore } from '../src/api/settlement.ts';
import type { SanctionsProvider } from '../src/safety/sanctions/types.ts';

export type HostOpsDeps = {
  readonly pool: Pool;
  readonly now: () => Date;
  readonly print: (line: string) => void;
  /** The deployment's sanctions list, loaded only for `approve`. */
  readonly sanctions?: () => Promise<SanctionsProvider>;
  /** The settlement chain and the treasury that pays from it, for `approve`, `record` and `withdraw`. */
  readonly chain?: () => Promise<{ readonly reader: TransferLogReader; readonly treasury: string }>;
};

const USAGE = `usage: node scripts/host-ops.ts <command>
  requests                                            open payout requests
  approve <hpr_…> --operator <who>                    release and debit; prints what to send
  record <hpr_…> <tx hash> --operator <who>           the transfer the chain shows, at depth
  withdraw <hpr_…> --operator <who> --reason <why>    take back an approval no transfer exists for
  reject <hpr_…> --operator <who> --note <why>        decline a request
  invite host|customer <address> --operator <who>     invite-only admission (D-20, D-21)
  uninvite host|customer <address>
  gpu-model "<model name>" <class slug> <min memory bytes> <bench max ms>
  market on|off                                       the community provider itself (D-21)`;

function flag(args: readonly string[], name: string): string | null {
  const at = args.indexOf(`--${name}`);
  const value = at === -1 ? undefined : args[at + 1];
  return value === undefined || value.startsWith('--') ? null : value;
}

function positional(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg.startsWith('--')) i += 1;
    else out.push(arg);
  }
  return out;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const REQUEST_ID = /^hpr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Runs one command. Returns the exit code; prints what the operator needs to read. */
export async function hostOps(args: readonly string[], deps: HostOpsDeps): Promise<number> {
  const [command, ...rest] = positional(args);
  const operator = flag(args, 'operator');
  const nowIso = deps.now().toISOString();
  const context = (screener: MarketplaceContext['screener'] = null): MarketplaceContext => ({
    ...marketplaceContext({ pool: deps.pool, now: deps.now }),
    screener,
  });
  const needOperator = (): string | null => {
    if (operator === null || operator.trim() === '') deps.print('--operator <who> is required: every decision names who made it.');
    return operator;
  };
  const requestId = (): string | null => {
    const id = rest[0] ?? '';
    if (!REQUEST_ID.test(id)) {
      deps.print(`${id === '' ? 'a payout request id' : id} is not a payout request id (hpr_…).`);
      return null;
    }
    return id;
  };

  switch (command) {
    case 'requests': {
      const rows = await deps.pool.query(
        `SELECT r.id, r.state, r.amount_uc, r.requested_at, r.payout_id, w.address
           FROM host_payout_requests r JOIN hosts h ON h.id = r.host_id JOIN wallets w ON w.id = h.wallet_id
          WHERE r.state IN ('requested', 'approved') ORDER BY r.requested_at, r.id`,
      );
      if (rows.rows.length === 0) deps.print('no open payout requests');
      for (const row of rows.rows) {
        deps.print(
          `${str(row, 'id')}  ${str(row, 'state').padEnd(9)}  ${String(uc(row, 'amount_uc')).padStart(12)} uc  ` +
            `${str(row, 'address')}  requested ${timestamp(row, 'requested_at')}`,
        );
      }
      return 0;
    }

    case 'approve': {
      const id = requestId();
      const who = needOperator();
      if (id === null || who === null) return 2;
      if (deps.sanctions === undefined || deps.chain === undefined) {
        deps.print('approve needs the sanctions list and the chain; neither is configured.');
        return 1;
      }
      const screener = settlementScreener({
        pool: deps.pool,
        provider: await deps.sanctions(),
        incidents: pgSafetyIncidentStore(deps.pool),
        clock: { nowMs: () => deps.now().getTime() },
      });
      const chain = await deps.chain();
      const approval = await approveHostPayout(context(screener), {
        requestId: id,
        operator: who,
        chainHead: await chain.reader.head(),
        nowIso,
      });
      const payout = await deps.pool.one('SELECT asset_amount, destination_address FROM payouts WHERE id = $1', [
        approval.payoutId,
      ]);
      deps.print(`${approval.replay ? 'already approved' : 'approved'}: payout ${approval.payoutId}`);
      if (payout !== null) {
        deps.print(
          `send ${str(payout, 'asset_amount')} base units of USDG from ${chain.treasury} to ${str(payout, 'destination_address')}, ` +
            `then: record ${id} <tx hash> --operator ${who}`,
        );
      }
      return 0;
    }

    case 'record': {
      const id = requestId();
      const who = needOperator();
      const txHash = rest[1] ?? '';
      if (id === null || who === null) return 2;
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        deps.print('record needs the transfer’s transaction hash, 0x and 64 hex.');
        return 2;
      }
      if (deps.chain === undefined) {
        deps.print('record needs the chain; it is not configured.');
        return 1;
      }
      const chain = await deps.chain();
      const recorded = await recordHostPayoutTransfer(context(), {
        requestId: id,
        txHash,
        operator: who,
        chain: chain.reader,
        treasuryAddress: chain.treasury,
        nowIso,
      });
      deps.print(
        recorded.reposted
          ? `paid, re-posted after its withdrawal as ${recorded.request.id}; an incident is open for a person to read`
          : `paid: ${recorded.request.id}, payout ${recorded.payoutId}`,
      );
      return 0;
    }

    case 'withdraw': {
      const id = requestId();
      const who = needOperator();
      const reason = flag(args, 'reason');
      if (id === null || who === null) return 2;
      if (reason === null) {
        deps.print('--reason <why> is required.');
        return 2;
      }
      if (deps.chain === undefined) {
        deps.print('withdraw needs the chain, to refuse while a transfer exists; it is not configured.');
        return 1;
      }
      const chain = await deps.chain();
      const withdrawn = await withdrawHostPayout(context(), {
        requestId: id,
        operator: who,
        reason,
        chain: chain.reader,
        treasuryAddress: chain.treasury,
        nowIso,
      });
      deps.print(`${withdrawn.id}: ${withdrawn.state}; the amount is payable again`);
      return 0;
    }

    case 'reject': {
      const id = requestId();
      const who = needOperator();
      if (id === null || who === null) return 2;
      const rejected = await rejectHostPayout(context(), { requestId: id, operator: who, note: flag(args, 'note') ?? '', nowIso });
      deps.print(`${rejected.id}: ${rejected.state}`);
      return 0;
    }

    case 'invite':
    case 'uninvite': {
      const [role, address] = rest;
      if ((role !== 'host' && role !== 'customer') || address === undefined || !ADDRESS.test(address)) {
        deps.print(`${command} host|customer <address>`);
        return 2;
      }
      if (command === 'uninvite') {
        const removed = await deps.pool.query(
          `UPDATE community_allowlist SET removed_at = $3 WHERE role = $1 AND address = $2 AND removed_at IS NULL RETURNING id`,
          [role, address.toLowerCase(), nowIso],
        );
        deps.print(removed.rows.length === 0 ? `${address} was not invited as a ${role}` : `${address} is no longer invited as a ${role}`);
        return 0;
      }
      const who = needOperator();
      if (who === null) return 2;
      const added = await deps.pool.query(
        `INSERT INTO community_allowlist (id, role, address, note, added_by, added_at)
         SELECT $1, $2, $3, $4, $5, $6
          WHERE NOT EXISTS (SELECT 1 FROM community_allowlist WHERE role = $2 AND address = $3 AND removed_at IS NULL)
         RETURNING id`,
        [newId('communityAllowlist'), role, address.toLowerCase(), flag(args, 'note'), who, nowIso],
      );
      deps.print(added.rows.length === 0 ? `${address} is already invited as a ${role}` : `${address} is invited as a ${role}`);
      return 0;
    }

    case 'gpu-model': {
      const [modelName, slug, memoryRaw, benchRaw] = rest;
      if (modelName === undefined || slug === undefined || !/^\d{1,15}$/.test(memoryRaw ?? '') || !/^\d{1,9}$/.test(benchRaw ?? '')) {
        deps.print('gpu-model "<model name>" <class slug> <min memory bytes> <bench max ms>');
        return 2;
      }
      const cls = await deps.pool.one(`SELECT id FROM machine_classes WHERE slug = $1 AND state = 'listed'`, [slug]);
      if (cls === null) {
        deps.print(`no listed class ${slug}`);
        return 1;
      }
      await deps.pool.query(
        `INSERT INTO host_gpu_models (id, model_name, machine_class_id, min_memory_bytes, bench_max_ms)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (model_name) DO UPDATE
           SET machine_class_id = EXCLUDED.machine_class_id, min_memory_bytes = EXCLUDED.min_memory_bytes,
               bench_max_ms = EXCLUDED.bench_max_ms, enabled = true, updated_at = now()`,
        [newId('hostGpuModel'), modelName, str(cls, 'id'), Number.parseInt(memoryRaw ?? '0', 10), Number.parseInt(benchRaw ?? '0', 10)],
      );
      deps.print(`a GPU reporting "${modelName}" is sold as ${slug}`);
      return 0;
    }

    case 'market': {
      const [state] = rest;
      if (state !== 'on' && state !== 'off') {
        deps.print('market on|off');
        return 2;
      }
      const updated = await deps.pool.query(
        `UPDATE providers SET enabled = $1, updated_at = now() WHERE slug = 'community' RETURNING id`,
        [state === 'on'],
      );
      deps.print(updated.rows.length === 0 ? 'no community provider row yet: start the API once' : `the community market is ${state}`);
      return 0;
    }

    default:
      deps.print(USAGE);
      return command === undefined || command === 'help' ? 0 : 2;
  }
}

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    console.error('host-ops: DATABASE_URL is not set.');
    return 1;
  }
  const pool = Pool.fromUrl(url, { max: 2 });
  /* The deposit path's own reads of the world: the same list, the same RPC and the same
   * treasury the API uses, so a payout is screened and matched exactly as the API would. */
  const deposits = async () => {
    const { readDepositsFromEnv } = await import('../src/api/index.ts');
    const treasury = (process.env['TREASURY_ADDRESS'] ?? '').trim();
    const read = await readDepositsFromEnv(process.env, treasury);
    if ('off' in read) throw new Error(`host-ops: the chain and the sanctions list are off: ${read.off}`);
    return read.on;
  };
  try {
    return await hostOps(process.argv.slice(2), {
      pool,
      now: () => new Date(),
      print: (line) => console.log(line),
      sanctions: async () => (await deposits()).sanctions,
      chain: async () => {
        const on = await deposits();
        if (on.logs === undefined) throw new Error('host-ops: the chain reader is not configured');
        return { reader: on.logs, treasury: on.treasuryAddress.toLowerCase() };
      },
    });
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code;
    console.error(`host-ops: ${typeof code === 'string' ? `${code}: ` : ''}${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('host-ops.ts')) {
  process.exitCode = await main();
}
