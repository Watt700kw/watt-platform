/**
 * x402, end to end: an agent with a wallet and no account buys one output.
 *
 * The protocol, from `spec/errors.md` §6.1 and the `createOutput` description:
 *
 *   1. `POST /v1/outputs` with no credential and no `X-Payment`.
 *   2. `402 payment_required`, `WWW-Authenticate: X-Payment realm="watt", scheme="exact"`,
 *      and `details.accepts` — an array of payment requirements, each carrying the price.
 *   3. Retry the **identical** request with `X-Payment` set.
 *   4. `201` with the output.
 *
 * `createOutput` declares `security: [sessionAuth, apiKeyAuth, {}]`, and the empty
 * requirement means x402, not anonymous. OpenAPI cannot express "optional credential,
 * but then you must pay", so the contract says it in a comment at the declaration and
 * the mock enforces it: no credential and no `X-Payment` is always `402`. Reading it the
 * other way would make `POST /v1/outputs` an open generation endpoint with no account.
 * Nothing here expects a `2xx` from an unpaid, uncredentialed call.
 *
 * This module does not sign. EIP-3009 authorisation lives in `src/payments/**` and
 * `src/chain/**`, and a signer is injected. Two ship here: one that runs an external
 * command, so an agent can use the wallet it already has without a private key entering
 * this process, and one that returns a fixed value, for tests.
 *
 * This module decides whether to pay. A challenge is an instruction from a server to
 * move money, and an agent that signs whatever arrives has no spending limit. Every
 * requirement is checked against the caller's ceiling, the schemes and assets it accepts,
 * and the clock, before the signer is called. A challenge that fails any check is
 * declined, and the agent is handed back the original `402` with the price still in it.
 */

import { execFile } from 'node:child_process';
import { gatewayError, WattError } from './errors.ts';
import { formatUc } from './format.ts';

export type PaymentRequirement = {
  scheme: string;
  network: string;
  asset: string;
  asset_address: string;
  amount: string;
  amount_decimals: number;
  pay_to: string;
  resource: string;
  description?: string;
  max_timeout_seconds?: number;
  nonce: string;
  quote_uc: number;
  expires_at: string;
};

/** Produces the `X-Payment` header value for one requirement. */
export type X402Signer = {
  /** A short name for logs and errors. Never the key, never a path to it. */
  readonly name: string;
  sign(requirement: PaymentRequirement): Promise<string>;
};

export type X402Policy = {
  /** Hard ceiling on a single payment, in micro-credits. Null means no ceiling here. */
  maxPriceUc?: number | null;
  /** Payment schemes to accept. The contract declares one: `exact`. */
  schemes?: readonly string[];
  /** Assets to accept. */
  assets?: readonly string[];
  /** CAIP-2 networks to accept. Null accepts whatever the challenge names. */
  networks?: readonly string[] | null;
  /** `Date.now()`, injected so the expiry check is testable. */
  now?: () => number;
};

/**
 * The largest `X-Payment` header the payments decoder accepts. The server bounds the
 * value before decoding it, and this client applies the same bound before sending.
 */
const MAX_PAYMENT_HEADER_CHARS = 8192;

const DEFAULT_POLICY: Required<Omit<X402Policy, 'maxPriceUc' | 'networks'>> & {
  maxPriceUc: number | null;
  networks: readonly string[] | null;
} = {
  maxPriceUc: null,
  schemes: ['exact'],
  /**
   * USDG only, by default.
   *
   * `AssetSymbol` in the contract allows `USDG` and `ETH`, and neither
   * `spec/openapi.yaml` nor `spec/errors.md` §6.1 narrows it for x402. Settlement on this
   * path accepts only USDG, so WATT never issues an ETH challenge for an output, and only
   * a wrong or hostile server would ask this client to sign one. Pass `assets` explicitly
   * to widen it.
   */
  assets: ['USDG'],
  networks: null,
  now: () => Date.now(),
};

/** Why a requirement was not paid. Always reported to the agent. */
export type Declination = { requirement: PaymentRequirement | null; reason: string };

/**
 * Pull the challenge out of a `402 payment_required`.
 *
 * It reads `details.accepts`, never `details.credentials`. The two fields carry different
 * types: `accepts` is x402's name and holds payment requirement objects, while
 * `credentials` holds credential names on a `401` (`spec/errors.md` §4).
 */
export function challengeFrom(error: WattError): PaymentRequirement[] {
  if (error.code !== 'payment_required') {
    throw gatewayError(
      'internal_error',
      `Only a payment_required carries an x402 challenge; this was ${error.code}.`,
    );
  }
  const accepts = error.details?.['accepts'];
  if (!Array.isArray(accepts) || accepts.length === 0) {
    throw gatewayError(
      'payment_invalid',
      'The server asked for payment but sent no payment requirements to satisfy.',
      { reason: 'empty_accepts' },
    );
  }
  return accepts as PaymentRequirement[];
}

function wellFormed(requirement: unknown): requirement is PaymentRequirement {
  if (requirement === null || typeof requirement !== 'object') return false;
  const r = requirement as Record<string, unknown>;
  return (
    typeof r['scheme'] === 'string' &&
    typeof r['network'] === 'string' &&
    typeof r['asset'] === 'string' &&
    typeof r['amount'] === 'string' &&
    typeof r['pay_to'] === 'string' &&
    typeof r['nonce'] === 'string' &&
    typeof r['expires_at'] === 'string' &&
    typeof r['quote_uc'] === 'number' &&
    Number.isInteger(r['quote_uc'])
  );
}

/**
 * Choose a requirement to pay, or say why none was chosen.
 *
 * Every rejection is recorded, so a declined challenge tells an agent which rule it
 * broke.
 */
export function selectRequirement(
  accepts: readonly unknown[],
  policy: X402Policy = {},
): { chosen: PaymentRequirement } | { declined: Declination[] } {
  const settings = { ...DEFAULT_POLICY, ...policy };
  const declined: Declination[] = [];
  const nowMs = settings.now();

  for (const candidate of accepts) {
    if (!wellFormed(candidate)) {
      declined.push({ requirement: null, reason: 'not a well-formed payment requirement' });
      continue;
    }
    if (!settings.schemes.includes(candidate.scheme)) {
      declined.push({ requirement: candidate, reason: `scheme "${candidate.scheme}" is not accepted` });
      continue;
    }
    if (!settings.assets.includes(candidate.asset)) {
      declined.push({ requirement: candidate, reason: `asset "${candidate.asset}" is not accepted` });
      continue;
    }
    if (settings.networks !== null && !settings.networks.includes(candidate.network)) {
      declined.push({ requirement: candidate, reason: `network "${candidate.network}" is not accepted` });
      continue;
    }
    if (candidate.quote_uc < 0) {
      declined.push({ requirement: candidate, reason: 'the quote is negative' });
      continue;
    }
    if (settings.maxPriceUc !== null && candidate.quote_uc > settings.maxPriceUc) {
      declined.push({
        requirement: candidate,
        reason: `the quote is ${formatUc(candidate.quote_uc)} and the ceiling is ${formatUc(settings.maxPriceUc)}`,
      });
      continue;
    }
    const expiresAtMs = new Date(candidate.expires_at).getTime();
    if (Number.isNaN(expiresAtMs)) {
      declined.push({ requirement: candidate, reason: 'expires_at is not a timestamp' });
      continue;
    }
    if (expiresAtMs <= nowMs) {
      declined.push({ requirement: candidate, reason: `the challenge expired at ${candidate.expires_at}` });
      continue;
    }
    return { chosen: candidate };
  }

  return { declined };
}

/**
 * The error an agent gets when the gateway will not pay a challenge.
 *
 * It keeps the code `payment_required` and the server's `accepts` intact, so the agent
 * still has the price, and it adds the reason the gateway declined.
 */
export function declinedToPay(original: WattError, declined: readonly Declination[]): WattError {
  const reasons = declined.map((d) => d.reason);
  return new WattError({
    code: 'payment_required',
    message:
      reasons.length === 0
        ? 'This needs payment and no payment method was configured.'
        : `This needs payment and it was not paid: ${reasons[0]}.`,
    status: 402,
    details: {
      ...(original.details ?? {}),
      x402: {
        paid: false,
        declined_reasons: reasons,
      },
    },
    requestId: original.requestId,
    docs: original.docs,
    origin: 'gateway',
  });
}

/* ------------------------------------------------------------------------- signers */

/**
 * Check a signer's output before it is sent.
 *
 * The contract defines the header as base64 of the signed authorisation, so it must be
 * non-empty, within the header length limit, and decode to a JSON object. The shape
 * inside that object belongs to the payments decoder and is not checked here: a copy of
 * that check would refuse payloads the server accepts as soon as the server loosened it.
 *
 * Checking locally replaces a generic `payment_invalid` from the server with an error
 * that names the signer.
 */
export function checkPaymentHeader(value: string, signerName: string): void {
  if (value === '') {
    throw gatewayError('payment_invalid', `The x402 signer "${signerName}" printed nothing.`, {
      reason: 'signer_empty',
    });
  }
  if (value.length > MAX_PAYMENT_HEADER_CHARS) {
    throw gatewayError(
      'payment_invalid',
      `The x402 signer "${signerName}" printed ${value.length} characters; an X-Payment header may be at most ${MAX_PAYMENT_HEADER_CHARS}.`,
      { reason: 'payload_too_large', max_chars: MAX_PAYMENT_HEADER_CHARS },
    );
  }
  if (/[^A-Za-z0-9+/=_-]/.test(value)) {
    throw gatewayError(
      'payment_invalid',
      `The x402 signer "${signerName}" printed something that is not base64. The header is base64 of a JSON payload — check for a trailing newline or a log line on stdout.`,
      { reason: 'malformed_payload' },
    );
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw gatewayError(
      'payment_invalid',
      `The x402 signer "${signerName}" printed base64 that does not decode to JSON.`,
      { reason: 'malformed_payload' },
    );
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw gatewayError(
      'payment_invalid',
      `The x402 signer "${signerName}" printed JSON that is not an object.`,
      { reason: 'malformed_payload' },
    );
  }
}

/** A signer that returns a fixed `X-Payment` value. For tests and for a canned payload. */
export function staticSigner(value: string, name = 'static'): X402Signer {
  return { name, sign: () => Promise.resolve(value) };
}

/**
 * A signer that shells out.
 *
 * The requirement is written to the command's stdin as JSON and the command prints the
 * `X-Payment` header value on stdout. An agent can therefore use the wallet it already
 * has (a hardware key, a remote signer, a `cast wallet` invocation) without a private key
 * entering this process. The command is configuration, not input: it comes from
 * `WATT_X402_SIGN_COMMAND` and is run with `execFile` and a fixed argument vector, never
 * through a shell, so nothing in a challenge can become a command.
 */
export function commandSigner(command: string, args: readonly string[] = []): X402Signer {
  return {
    name: 'command',
    sign(requirement: PaymentRequirement): Promise<string> {
      return new Promise((resolve, reject) => {
        const child = execFile(
          command,
          [...args],
          { timeout: 30_000, maxBuffer: 1 << 20, encoding: 'utf8' },
          (error, stdout, stderr) => {
            if (error !== null) {
              reject(
                gatewayError(
                  'payment_invalid',
                  'The configured x402 signing command failed, so nothing was paid and nothing was charged.',
                  { reason: 'signer_failed', stderr: String(stderr).slice(0, 200) },
                ),
              );
              return;
            }
            try {
              const value = stdout.trim();
              checkPaymentHeader(value, 'command');
              resolve(value);
            } catch (invalid: unknown) {
              reject(invalid);
            }
          },
        );
        child.stdin?.end(JSON.stringify(requirement));
      });
    },
  };
}

/* ------------------------------------------------------------------- the handshake */

export type PayAndRetryOptions = {
  /** Sends the request. Called twice at most: once unpaid, once with `X-Payment`. */
  attempt: (payment: string | null) => Promise<{ status: number; body: unknown }>;
  signer: X402Signer | null;
  policy?: X402Policy;
};

export type PayAndRetryResult = {
  status: number;
  body: unknown;
  /** The requirement that was paid, when one was. */
  paid: PaymentRequirement | null;
};

/**
 * Run the challenge-pay-retry handshake.
 *
 * The first attempt is made with no payment, because the price is only on the challenge.
 * If the first attempt succeeds because the caller had a credential, nothing is paid.
 */
export async function payAndRetry(options: PayAndRetryOptions): Promise<PayAndRetryResult> {
  let first: { status: number; body: unknown };
  try {
    first = await options.attempt(null);
    return { ...first, paid: null };
  } catch (error: unknown) {
    if (!(error instanceof WattError) || error.code !== 'payment_required') throw error;

    const accepts = challengeFrom(error);
    if (options.signer === null) {
      throw declinedToPay(error, [
        { requirement: null, reason: 'no x402 signer is configured on this gateway' },
      ]);
    }

    const selection = selectRequirement(accepts, options.policy ?? {});
    if ('declined' in selection) throw declinedToPay(error, selection.declined);

    const payment = await options.signer.sign(selection.chosen);
    checkPaymentHeader(payment, options.signer.name);
    const second = await options.attempt(payment);
    return { ...second, paid: selection.chosen };
  }
}
