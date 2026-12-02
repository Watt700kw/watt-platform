/**
 * The treasury signer, and the rule that keeps its key out of this repository.
 *
 * The treasury key is never in the repository and never in an environment variable in
 * plaintext. The usual way such a rule is broken is a key pasted into a `.env` to
 * unblock a deploy, so it is enforced by a check that runs at start-up and refuses.
 *
 * What is allowed is a reference to a signer that holds the key somewhere else:
 *
 *     TREASURY_SIGNER=kms://arn:aws:kms:eu-west-1:…:key/…
 *     TREASURY_SIGNER=gcpkms://projects/…/cryptoKeys/…
 *     TREASURY_SIGNER=vault://transit/keys/watt-treasury
 *     TREASURY_SIGNER=remote://signer.internal/watt-treasury
 *
 * A reference is not a secret: it names where to ask, and asking requires the process's
 * own workload identity. Leaking it leaks nothing.
 *
 * `TREASURY_ADDRESS` is public — it is the `pay_to` of every x402 challenge and the
 * recipient of every authorisation — so it stays an ordinary variable.
 */

import { normalizeAddress } from './constants.ts';
import type { Asset } from './constants.ts';
import type { ChainClient, ChainTransactionView, TreasurySigner } from './ports.ts';

/** The schemes a signer reference may use. A bare value is not one of them. */
export const TREASURY_SIGNER_SCHEMES = ['kms', 'gcpkms', 'azurekv', 'vault', 'remote'] as const;

/**
 * Variable names that must never hold key material, checked whatever their value.
 *
 * Checked by name as well as by shape, because the likely mistake is a well-meant
 * `TREASURY_PRIVATE_KEY`.
 */
export const FORBIDDEN_TREASURY_VARS = [
  'TREASURY_PRIVATE_KEY',
  'TREASURY_KEY',
  'TREASURY_MNEMONIC',
  'TREASURY_SEED',
  'PRIVATE_KEY',
  'MNEMONIC',
] as const;

/** A 32-byte hex secret, with or without the prefix. The shape of an EVM private key. */
const RAW_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
/** Twelve or more lowercase words. The shape of a BIP-39 mnemonic. */
const MNEMONIC = /^(?:[a-z]+\s+){11,23}[a-z]+$/;

export class TreasuryKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TreasuryKeyError';
  }
}

export type TreasuryConfig = {
  address: string;
  signerRef: string;
};

/**
 * Read the treasury configuration out of an environment, refusing key material.
 *
 * Takes the environment as an argument rather than reading `process.env`, so the refusal
 * is testable without mutating the process.
 *
 * It refuses in three ways:
 *
 *   1. a forbidden variable present at all, whatever it holds;
 *   2. `TREASURY_SIGNER` that is not a `scheme://…` reference;
 *   3. any variable whose name mentions the treasury and whose value looks like a
 *      private key or a mnemonic, including a name nobody thought to forbid.
 *
 * No message ever includes the offending value. An error message is a log line, and a
 * secret that reaches a log is a leaked secret.
 */
export function readTreasuryConfig(env: Record<string, string | undefined>): TreasuryConfig {
  for (const name of FORBIDDEN_TREASURY_VARS) {
    if (env[name] !== undefined) {
      throw new TreasuryKeyError(
        `${name} is set. The treasury key never lives in an environment variable. ` +
          `Set TREASURY_SIGNER to a signer reference instead and remove ${name}.`,
      );
    }
  }

  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue;
    if (!/treasury|signer|wallet/i.test(name)) continue;
    if (RAW_KEY.test(value.trim()) || MNEMONIC.test(value.trim())) {
      throw new TreasuryKeyError(
        `${name} holds something shaped like a private key or a mnemonic. ` +
          `Treat it as compromised, rotate it, and use a TREASURY_SIGNER reference.`,
      );
    }
  }

  const addressRaw = env['TREASURY_ADDRESS'];
  if (addressRaw === undefined || addressRaw === '') {
    throw new TreasuryKeyError('TREASURY_ADDRESS is not set. It is public; the key is not.');
  }
  const address = normalizeAddress(addressRaw, 'TREASURY_ADDRESS');

  const signerRef = env['TREASURY_SIGNER'];
  if (signerRef === undefined || signerRef === '') {
    throw new TreasuryKeyError(
      `TREASURY_SIGNER is not set. It names where the key lives — one of ` +
        `${TREASURY_SIGNER_SCHEMES.map((s) => `${s}://`).join(', ')} — and never the key.`,
    );
  }
  const scheme = /^([a-z0-9]+):\/\//.exec(signerRef)?.[1];
  if (scheme === undefined || !(TREASURY_SIGNER_SCHEMES as readonly string[]).includes(scheme)) {
    throw new TreasuryKeyError(
      `TREASURY_SIGNER must be a signer reference, one of ` +
        `${TREASURY_SIGNER_SCHEMES.map((s) => `${s}://`).join(', ')}. ` +
        `A value that is not a reference is a key, and a key does not go here.`,
    );
  }

  return { address, signerRef };
}

/**
 * A signer that submits through a `ChainClient`.
 *
 * The key belongs to the `ChainClient`: in production an RPC client bound to a remote
 * signer, in tests the chain stub, which signs as the treasury by construction. Every
 * write in `src/payments` and `src/receipts` goes through this one object with one
 * address, so no caller has to remember which address pays.
 */
export function treasurySigner(chain: ChainClient, address: string): TreasurySigner {
  const from = normalizeAddress(address, 'treasury_address');
  return {
    address: from,
    relayTransferWithAuthorization(args): Promise<ChainTransactionView> | ChainTransactionView {
      return chain.submitTransferWithAuthorization(args);
    },
    sendTransfer(args: { to: string; asset: Asset; value: string }) {
      return chain.submitTransfer({ from, to: args.to, asset: args.asset, value: args.value });
    },
    writeSeal(payload: string) {
      return chain.writeSeal({ from, payload });
    },
  };
}
