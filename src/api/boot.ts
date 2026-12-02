/**
 * Everything the server needs from the environment, and the refusals.
 *
 * It is separate from `index.ts` so that every refusal can be tested without booting a
 * process. `readTreasuryConfig` from `src/chain/treasury.ts` is called here so that the
 * treasury key guard runs at start-up, on the path a real deployment takes.
 *
 * Each case refuses rather than defaults, because the default is the dangerous value: a
 * predictable IP salt is a reverse-lookupable IP log, and an absent signer reference
 * means the key is somewhere nobody declared.
 */

import { readTreasuryConfig, type TreasuryConfig } from '../chain/treasury.ts';

export class BootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootError';
  }
}

export type BootConfig = {
  databaseUrl: string;
  ipSalt: string;
  version: string;
  port: number;
  treasury: TreasuryConfig;
};

/**
 * The minimum length of `IP_DIGEST_SALT`.
 *
 * `digestIp` in `src/safety/incidents.ts` refuses a shorter one at use time. Checking it
 * here as well moves the failure to boot: a four-character salt would otherwise start a
 * healthy-looking server that fails on the first sign-in.
 */
export const MIN_IP_SALT_LENGTH = 16;

/**
 * Reads and validates the environment, or throws the first problem it finds.
 *
 * Takes `env` as an argument rather than reading `process.env`, which is what makes
 * every branch below testable without spawning a process.
 */
export function readBootConfig(env: Record<string, string | undefined>): BootConfig {
  const databaseUrl = env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new BootError('DATABASE_URL is not set. See .env.example.');
  }

  const ipSalt = env['IP_DIGEST_SALT'];
  if (ipSalt === undefined || ipSalt === '') {
    // Refused rather than defaulted: a predictable salt makes `sessions.ip_digest` a
    // reverse-lookupable IP log, which is the one thing §2.3 says it must not be.
    throw new BootError('IP_DIGEST_SALT is not set. It salts sessions.ip_digest per day.');
  }
  if (ipSalt.length < MIN_IP_SALT_LENGTH) {
    throw new BootError(
      `IP_DIGEST_SALT is ${ipSalt.length} characters and must be at least ` +
        `${MIN_IP_SALT_LENGTH}: a short salt is reversible, which makes sessions.ip_digest ` +
        'the IP log §2.3 forbids.',
    );
  }

  // The treasury key guard. It refuses three ways: a forbidden variable present at all,
  // whatever it holds; a `TREASURY_SIGNER` that is not a `scheme://` reference, because
  // a value that is not a reference is a key; and any variable whose name mentions the
  // treasury and whose value is shaped like a private key or a mnemonic.
  //
  // It throws `TreasuryKeyError`, not `BootError`, so a caller can tell "the operator
  // has not finished configuring this" from "there is key material in this
  // environment". `main()` treats both as fatal.
  const treasury = readTreasuryConfig(env);

  const portRaw = env['PORT'] ?? '8787';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new BootError(`PORT is "${portRaw}", which is not a port number.`);
  }

  return {
    databaseUrl,
    ipSalt,
    /* `BUILD_VERSION` when a build sets one, else the commit the platform deployed, so
     * `GET /v1/health` reports which build is live. Seven characters, the usual length
     * of a short hash. */
    version: env['BUILD_VERSION'] ?? railwayCommit(env) ?? '0.0.0',
    port,
    treasury,
  };
}

/** The deployed commit's short hash, when the platform says what it deployed. */
function railwayCommit(env: Record<string, string | undefined>): string | null {
  const sha = (env['RAILWAY_GIT_COMMIT_SHA'] ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
}
