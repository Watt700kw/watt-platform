/**
 * What an asset is worth in micro-credits, and when that question gets asked.
 *
 * Two rules, both from `spec/data-model.md` §8.2:
 *
 *   1. USDG is fixed at one credit per whole unit, source `fixed:usdg`. An oracle-priced
 *      stablecoin credits the wrong amount during an oracle outage.
 *   2. An ETH top-up is priced when the transfer confirms, not when the intent is made.
 *      That is why `topup_intents.requested_uc` is null for ETH and why the row that
 *      records a rate is the deposit, not the intent.
 *
 * From the same section: the rate is stored on the deposit row permanently and a
 * deposit's credit is never recomputed. If ETH halves tomorrow, yesterday's deposit
 * keeps yesterday's credit, because the user has already spent it.
 */

import { settlementError } from '../payments/errors.ts';
import {
  USDG_RATE_SOURCE,
  USDG_UC_PER_WHOLE_UNIT,
  type Asset,
} from './constants.ts';
import type { AssetRate, RateOracle } from './ports.ts';

export function usdgRate(atIso: string): AssetRate {
  return {
    rateUcPerWholeUnit: USDG_UC_PER_WHOLE_UNIT,
    rateSource: USDG_RATE_SOURCE,
    rateAt: atIso,
  };
}

/**
 * A rate oracle that answers for USDG itself and delegates ETH.
 *
 * `ethOracle` is optional so that a deployment which only accepts USDG does not have to
 * configure a price feed it never reads. Asking for an ETH rate without one is
 * `dependency_unavailable`, a retry, never a credit at a guessed rate: a guessed rate
 * silently gives a user the wrong amount of money.
 */
export function rateOracle(options: { ethOracle?: RateOracle } = {}): RateOracle {
  return {
    async rateFor(asset: Asset, atIso: string): Promise<AssetRate> {
      if (asset === 'USDG') return usdgRate(atIso);
      const oracle = options.ethOracle;
      if (oracle === undefined) {
        throw settlementError(
          'dependency_unavailable',
          'We cannot price an ETH top-up right now. Try again in a moment, or top up with USDG.',
          { retry_after_seconds: 10 },
          10,
        );
      }
      const rate = await oracle.rateFor(asset, atIso);
      assertUsableRate(rate);
      return rate;
    },
  };
}

/**
 * A rate has to be a positive integer, because `deposits.rate_uc_per_whole_unit` is a
 * `bigint` with `CHECK (rate_uc_per_whole_unit > 0)`, and because a float multiplied by
 * an 18-decimal amount produces a credit that is wrong by a cent with no way to trace
 * why.
 */
export function assertUsableRate(rate: AssetRate): AssetRate {
  if (!Number.isInteger(rate.rateUcPerWholeUnit) || rate.rateUcPerWholeUnit <= 0) {
    throw settlementError(
      'dependency_unavailable',
      'We cannot price that top-up right now. Try again in a moment.',
      { retry_after_seconds: 10 },
      10,
    );
  }
  if (rate.rateSource === '' || rate.rateSource.length > 32) {
    // `deposits.rate_source` is varchar(32) and the public books publish it.
    throw new Error('rate_source must be a non-empty label of at most 32 characters');
  }
  return rate;
}

/**
 * The base units a payout of `amountUc` buys, as a decimal string.
 *
 * This truncates down. `spec/ledger.md` §3 fixes the rounding direction for
 * micro-credits, and §2.3 says asset amounts share no unit with them, so neither rule
 * reaches this conversion. The deciding constraint is invariant I6: no value is created
 * and none is destroyed. The payout debits exactly `amountUc`; rounding the asset amount
 * up would send out more value than was debited on every payout.
 *
 * For USDG nothing is lost: 6 decimals against `1_000_000` uc per unit is exactly one
 * base unit per micro-credit. For ETH the remainder is sub-wei.
 *
 * A conversion that floors to zero is refused rather than sent: a transfer of nothing
 * would confirm, settle, and leave the user debited.
 */
export function payoutBaseUnits(amountUc: number, assetDecimals: number, rate: AssetRate): string {
  if (!Number.isInteger(amountUc) || amountUc <= 0) {
    throw new Error('a payout is a positive integer number of micro-credits');
  }
  if (!Number.isInteger(assetDecimals) || assetDecimals < 0 || assetDecimals > 36) {
    throw new Error('asset_decimals must be between 0 and 36');
  }
  assertUsableRate(rate);
  // BigInt, because 1e18 base units times any amount exceeds what a double holds exactly.
  const scale = 10n ** BigInt(assetDecimals);
  const baseUnits = (BigInt(amountUc) * scale) / BigInt(rate.rateUcPerWholeUnit);
  if (baseUnits <= 0n) {
    throw settlementError(
      'validation_failed',
      'That amount is too small to send on chain. Take out a little more.',
      {
        fields: [
          {
            path: 'amount_uc',
            code: 'below_minimum',
            message: 'That amount rounds to nothing in this asset.',
            requested_uc: amountUc,
          },
        ],
      },
    );
  }
  return baseUnits.toString();
}

/**
 * A payout, net of the cost of sending it. `spec/errors.md` §9.1.
 *
 * The amount that leaves is the amount requested less the gas cost of the transfer, and
 * a payout that nets to zero or less is refused.
 *
 * `amount_uc` keeps `minimum: 1` in the schema, one micro-credit. The treasury pays the
 * gas, a wallet costs nothing to create, and `payout_already_in_flight` is per wallet,
 * so without netting a caller could force the treasury to pay for an on-chain transfer
 * of a fraction of a cent, repeatedly and in parallel. A fixed minimum would close that
 * but would strand small balances, and users are promised they can take back what they
 * do not spend. Netting keeps that promise and makes the requester bear the cost of the
 * transfer.
 *
 * The caller refuses on a non-positive `netUc`. This function does the arithmetic and
 * returns all three figures so the error can report them.
 */
export function netOfNetworkFee(
  amountUc: number,
  networkFeeUc: number,
): { requestedUc: number; networkFeeUc: number; netUc: number } {
  if (!Number.isInteger(amountUc) || amountUc < 1) {
    throw new Error(`a payout amount must be a positive whole number of uc: ${amountUc}`);
  }
  if (!Number.isInteger(networkFeeUc) || networkFeeUc < 0) {
    // The adapter's contract, enforced rather than trusted. A fractional fee reaching a
    // `bigint` column would be silently rounded by PostgreSQL. See `FeeOracle`.
    throw new Error(`a network fee must be a whole number of uc, zero or more: ${networkFeeUc}`);
  }
  return { requestedUc: amountUc, networkFeeUc, netUc: amountUc - networkFeeUc };
}
