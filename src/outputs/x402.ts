/**
 * The x402 seam.
 *
 * `src/outputs/create.ts` speaks to this narrow interface and never to the payments
 * module directly. That keeps outputs out of the internals of `src/payments`, and it
 * lets `open-endpoint.test.ts` stand up a server with no chain, no treasury and no RPC
 * and still prove that the gate holds: a port with two methods is easy for a test to
 * satisfy.
 *
 * ## Error translation at the boundary
 *
 * The settlement module raises `SettlementError`, which is not the API's `WattError`.
 * The API middleware maps anything that is not a `WattError` to `internal_error`
 * (`src/api/http.ts`, `toWattError`) and attaches `WWW-Authenticate` only when
 * `code === 'payment_required'`. Untranslated, the x402 challenge would reach a client
 * as a bare `500 internal_error` with no price, no `accepts` and no header.
 * `asWattError` below performs the translation, and `x402.test.ts` asserts both the
 * translation and what the untranslated error does.
 */

import { ERROR_SPECS, WattError, isWattError, type ErrorCode } from '../api/errors.ts';
import { isSettlementError } from '../payments/errors.ts';

/** What a challenge has to say, and what a retry is checked against. */
export type OutputQuote = {
  /** Integer micro-credits, from the model registry. Never the payer's figure. */
  readonly quoteUc: number;
  /** Plain language, as the receipt prints it: `picture · wide`. */
  readonly description: string;
  readonly resource: string;
};

/** What settling a presented payment produced. */
export type X402Settlement = {
  /** The `x402_payer` wallet. What gets charged, and where a refund lands. */
  readonly walletId: string;
  readonly payerAddress: string;
  readonly paymentId: string;
  readonly depositId: string;
};

export type X402Port = {
  /**
   * The challenge, as an error to throw.
   *
   * Returns rather than throws so the call site reads `throw port.challengeFor(quote)` —
   * a function whose return type is `never` is one a caller can forget to throw.
   */
  challengeFor: (quote: OutputQuote) => WattError;
  /**
   * Verify the authorisation, screen the payer, relay, credit. In that order:
   * `policy.md` §5.2 is a hard ordering and the reason is that
   * `outputs.out_failed_is_free` would otherwise compel us to return funds to a
   * sanctioned address.
   */
  settle: (args: { readonly header: unknown; readonly quote: OutputQuote }) => Promise<X402Settlement>;
};

/**
 * Translate anything the settlement module throws into the envelope the API
 * middleware serialises.
 *
 * Only codes that exist in `ERROR_SPECS` survive translation. `SETTLEMENT_ERROR_STATUS`
 * is a subset of it, and the payments `errors.test.ts` pins every entry against
 * `spec/errors.md`. A code that fails this lookup means the two tables have drifted,
 * and the error is returned untranslated so that it surfaces as `internal_error`.
 */
export function asWattError(error: unknown): unknown {
  if (isWattError(error)) return error;
  if (!isSettlementError(error)) return error;
  if (!Object.prototype.hasOwnProperty.call(ERROR_SPECS, error.code)) return error;
  return new WattError(error.code as ErrorCode, error.message, {
    details: error.details ?? null,
    retryAfterSeconds: error.retryAfterSeconds,
    cause: error,
  });
}

/** Runs `work`, translating the settlement module's error type on the way out. */
export async function throughX402<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    throw asWattError(error);
  }
}
