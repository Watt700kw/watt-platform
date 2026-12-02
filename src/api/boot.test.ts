/**
 * The boot refusals.
 *
 * `main()` calls `readBootConfig` before it listens, and `readBootConfig` takes `env` as
 * an argument, so each refusal is exercised here without booting a process. That
 * includes the treasury key guard, which must run at start-up to be of any use.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { readBootConfig, BootError, MIN_IP_SALT_LENGTH } from './boot.ts';
import { TreasuryKeyError, FORBIDDEN_TREASURY_VARS } from '../chain/treasury.ts';

/** An environment that boots, which each test below then breaks in one way. */
function goodEnv(overrides: Record<string, string | undefined> = {}): Record<
  string,
  string | undefined
> {
  return {
    DATABASE_URL: 'postgresql://watt:watt@localhost:5432/watt',
    IP_DIGEST_SALT: 'a'.repeat(32),
    TREASURY_ADDRESS: '0x4f00000000000000000000000000000000000c01',
    TREASURY_SIGNER: 'kms://arn:aws:kms:eu-west-1:000000000000:key/abc',
    ...overrides,
  };
}

describe('the environment a server boots on', () => {
  test('a complete environment is accepted, with its defaults', () => {
    const config = readBootConfig(goodEnv());
    assert.equal(config.databaseUrl, 'postgresql://watt:watt@localhost:5432/watt');
    assert.equal(config.port, 8787, "openapi.yaml's local development server");
    assert.equal(config.version, '0.0.0');
    assert.equal(config.treasury.signerRef, 'kms://arn:aws:kms:eu-west-1:000000000000:key/abc');
  });

  test('PORT and BUILD_VERSION are read when present', () => {
    const config = readBootConfig(goodEnv({ PORT: '9000', BUILD_VERSION: 'abc123' }));
    assert.equal(config.port, 9000);
    assert.equal(config.version, 'abc123');
  });

  test('the deployed commit is the version when no build version is set', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    assert.equal(readBootConfig(goodEnv({ RAILWAY_GIT_COMMIT_SHA: sha })).version, '0123456');
    assert.equal(
      readBootConfig(goodEnv({ RAILWAY_GIT_COMMIT_SHA: sha, BUILD_VERSION: 'v1.2.3' })).version,
      'v1.2.3',
      'an explicit build version wins',
    );
    assert.equal(readBootConfig(goodEnv({ RAILWAY_GIT_COMMIT_SHA: 'not a hash' })).version, '0.0.0');
  });

  test('a PORT that is not a port number is refused, not coerced to NaN', () => {
    for (const bad of ['eight-thousand', '99999', '-1', '80.5']) {
      assert.throws(
        () => readBootConfig(goodEnv({ PORT: bad })),
        (error: unknown) => error instanceof BootError && /not a port number/.test(error.message),
        `PORT=${bad}`,
      );
    }
  });

  test('no DATABASE_URL is refused', () => {
    for (const value of [undefined, '']) {
      assert.throws(
        () => readBootConfig(goodEnv({ DATABASE_URL: value })),
        (error: unknown) => error instanceof BootError && /DATABASE_URL is not set/.test(error.message),
      );
    }
  });
});

describe('the IP salt is refused rather than defaulted', () => {
  test('an absent salt stops the boot', () => {
    // §2.3: a predictable salt makes `sessions.ip_digest` a reverse-lookupable IP log.
    for (const value of [undefined, '']) {
      assert.throws(
        () => readBootConfig(goodEnv({ IP_DIGEST_SALT: value })),
        (error: unknown) =>
          error instanceof BootError && /IP_DIGEST_SALT is not set/.test(error.message),
      );
    }
  });

  test('a short salt stops the boot, rather than failing on the first sign-in', () => {
    // `digestIp` refuses a salt under 16 characters at use time. Checking it at boot
    // means a four-character salt cannot produce a healthy-looking server that throws
    // on the first request.
    assert.throws(
      () => readBootConfig(goodEnv({ IP_DIGEST_SALT: 'abcd' })),
      (error: unknown) => error instanceof BootError && /is reversible/.test(error.message),
    );
    // The boundary is exactly `MIN_IP_SALT_LENGTH`.
    assert.ok(readBootConfig(goodEnv({ IP_DIGEST_SALT: 'x'.repeat(MIN_IP_SALT_LENGTH) })));
    assert.throws(() =>
      readBootConfig(goodEnv({ IP_DIGEST_SALT: 'x'.repeat(MIN_IP_SALT_LENGTH - 1) })),
    );
  });
});

describe('the treasury-key guard runs at start-up', () => {
  test('TREASURY_PRIVATE_KEY in the environment stops the boot', () => {
    // The case the guard exists for: a key pasted into a `.env` to unblock a deploy.
    assert.throws(
      () =>
        readBootConfig(
          goodEnv({
            TREASURY_PRIVATE_KEY: `0x${'ab'.repeat(32)}`,
          }),
        ),
      (error: unknown) =>
        error instanceof TreasuryKeyError && /TREASURY_PRIVATE_KEY is set/.test(error.message),
    );
  });

  test('every forbidden variable stops the boot, whatever it holds', () => {
    // Presence alone is refused, whatever the value: a variable by one of these names
    // has no legitimate value.
    for (const name of FORBIDDEN_TREASURY_VARS) {
      assert.throws(
        () => readBootConfig(goodEnv({ [name]: 'anything-at-all' })),
        (error: unknown) => error instanceof TreasuryKeyError,
        `${name} must stop the boot`,
      );
    }
  });

  test('a key-shaped value under a name nobody forbade stops the boot', () => {
    // The value is checked for any variable whose name mentions the treasury, a signer
    // or a wallet, which catches what a deny-list of names cannot.
    assert.throws(
      () => readBootConfig(goodEnv({ TREASURY_BACKUP_THING: `0x${'cd'.repeat(32)}` })),
      (error: unknown) =>
        error instanceof TreasuryKeyError && /shaped like a private key/.test(error.message),
    );
    assert.throws(
      () =>
        readBootConfig(
          goodEnv({
            WALLET_RECOVERY:
              'legal winner thank year wave sausage worth useful legal winner thank yellow',
          }),
        ),
      (error: unknown) => error instanceof TreasuryKeyError,
    );
  });

  test('a TREASURY_SIGNER that is not a reference stops the boot', () => {
    // "A value that is not a reference is a key, and a key does not go here."
    for (const bad of [`0x${'ef'.repeat(32)}`, '/etc/watt/treasury.key', 'kms:missing-slashes']) {
      assert.throws(
        () => readBootConfig(goodEnv({ TREASURY_SIGNER: bad })),
        (error: unknown) => error instanceof TreasuryKeyError,
        `TREASURY_SIGNER=${bad}`,
      );
    }
  });

  test('an absent signer reference stops the boot, so the key is never undeclared', () => {
    for (const value of [undefined, '']) {
      assert.throws(
        () => readBootConfig(goodEnv({ TREASURY_SIGNER: value })),
        (error: unknown) =>
          error instanceof TreasuryKeyError && /TREASURY_SIGNER is not set/.test(error.message),
      );
    }
  });

  test('every accepted signer scheme boots', () => {
    for (const ref of [
      'kms://arn:aws:kms:eu-west-1:000000000000:key/abc',
      'gcpkms://projects/p/locations/l/keyRings/r/cryptoKeys/k',
      'azurekv://vault-name/keys/watt-treasury',
      'vault://secret/watt/treasury',
      'remote://signer.internal/watt',
    ]) {
      // The same five that `.env.example` documents.
      assert.equal(readBootConfig(goodEnv({ TREASURY_SIGNER: ref })).treasury.signerRef, ref);
    }
  });
});
