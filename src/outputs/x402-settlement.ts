/**
 * `X402Port` over the payments settlement module.
 *
 * This is the only file in `src/outputs` that imports `src/payments`, and it uses only
 * that module's public surface. `create.ts` can therefore be tested with no chain, no
 * treasury and no RPC.
 *
 * The settlement module owns three things that this file does not re-derive:
 *
 *   - the challenge, including the nonce, the expiry and the `pay_to` address;
 *   - the order: verify the authorisation, screen the payer, then relay and credit.
 *     `policy.md` §5.2 makes this a hard ordering, and `screenThenSettle` owns the
 *     settlement call it guards;
 *   - the quote check: the retry is verified against a freshly computed quote, which
 *     is the quote this port is handed.
 *
 * This file adds only the error translation described in `x402.ts`.
 */

import { paymentRequired, settleX402Payment } from '../payments/x402.ts';
import type { SettlementContext } from '../payments/context.ts';
import { asWattError, type OutputQuote, type X402Port, type X402Settlement } from './x402.ts';
import { WattError } from '../api/errors.ts';
import { internalError } from '../api/errors.ts';

export function settlementX402Port(ctx: SettlementContext): X402Port {
  return {
    challengeFor(quote: OutputQuote): WattError {
      const translated = asWattError(
        paymentRequired(ctx, {
          quoteUc: quote.quoteUc,
          // USDG and only USDG on this path. `spec/errors.md` §6.1: "a challenge only
          // ever names this one, and the settlement path refuses anything else".
          asset: 'USDG',
          description: quote.description,
          resource: quote.resource,
        }),
      );
      /* If the translation did not produce a `WattError`, the settlement and API error
       * tables have drifted (see `asWattError`). Raise an explicit internal error
       * rather than return a value the middleware would serialise as an unexplained
       * 500. */
      return translated instanceof WattError ? translated : internalError(translated);
    },

    async settle(args: {
      header: unknown;
      quote: OutputQuote;
    }): Promise<X402Settlement> {
      const result = await settleX402Payment(ctx, {
        header: args.header,
        quote: {
          quoteUc: args.quote.quoteUc,
          asset: 'USDG',
          description: args.quote.description,
          resource: args.quote.resource,
        },
      });
      return {
        walletId: result.wallet.id,
        payerAddress: result.payment.payerAddress,
        paymentId: result.payment.id,
        depositId: result.deposit.id,
      };
    },
  };
}
