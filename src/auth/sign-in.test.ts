/**
 * Wallet sign-in, end to end, against a real PostgreSQL.
 *
 * ## How the cryptography is anchored
 *
 * There is no signing code on any production path in `src/auth`, only recovery, so the
 * test needs a signer to produce vectors with. A signer that merely agreed with the
 * recovery code under test could be wrong in the same way, so each link is checked
 * against something outside this repository:
 *
 *   1. Keccak-256 is `@noble/hashes`, checked against published digests, including the
 *      empty string, the vector every Keccak-vs-SHA3 mix-up fails.
 *   2. The ECDSA arithmetic is `@noble/curves`, checked against OpenSSL here: the test
 *      signs with the library and then asks `node:crypto`, which is OpenSSL, to verify
 *      that signature against the matching public key. A wrong `prehash`, a wrong byte
 *      order in the packing, or a wrong key derivation fails.
 *   3. Recovery is checked by recovering the public key from that OpenSSL-verified
 *      signature and asserting it is the one that signed, across both parities.
 *   4. Address derivation is keccak of the public key, which step 1 fixed.
 *
 * `src/auth/crypto.ts` explains why the primitives come from a library.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addressFromPrivateKey,
  CURVE_HALF_ORDER,
  CURVE_ORDER,
  keccak256,
  parseSignature,
  privateKeyFromScalar,
  publicKeyBytesOf,
  recoverPublicKeyBytes,
  signDigest,
  SignatureError,
} from './crypto.ts';
import {
  buildStatement,
  eip191Hash,
  normalizeAddress,
  recoverSigner,
  signInDomainFrom,
  toChecksumAddress,
  verifySignature,
} from './message.ts';
import {
  authenticate,
  digest,
  ipDigest,
  issueNonce,
  requireScope,
  requireSession,
  revokeSession,
  sweepNonces,
  verifyAndSignIn,
  assertScopes,
  FORBIDDEN_SCOPES,
  type SessionCredential,
} from './sessions.ts';
import { createApiKey, setApiKeyEnabled, newApiKeySecret } from './keys.ts';
import { transaction, type Pool } from '../ledger/db.ts';
import { isWattError } from '../api/errors.ts';
import { createFixture, skipReason, type Fixture } from '../ledger/testing.ts';

const skip = skipReason();
let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  fixture = await createFixture('auth', { max: 4 });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const CONFIG = { ipSalt: 'test-salt-not-a-secret' };
const AT = '2026-11-27T14:00:00.000Z';

/* ---------------------------------------------------------------------------
 * A signer, for test vectors only. See the header.
 * ------------------------------------------------------------------------ */

type TestWallet = { privateKey: Uint8Array; address: string; publicKey: Buffer };

function testWallet(seedHex: string): TestWallet {
  const privateKey = privateKeyFromScalar(BigInt(`0x${seedHex}`) % CURVE_ORDER);
  return {
    privateKey,
    publicKey: publicKeyBytesOf(privateKey),
    address: addressFromPrivateKey(privateKey),
  };
}

/**
 * Signs a digest that is already final, returning the wallet form `r ‖ s ‖ v`.
 *
 * `signDigest` passes `prehash: false`. The library's default prehashes with SHA-256, so
 * signing a keccak digest with it would sign `sha256(keccak256(...))`, which no wallet
 * agrees with.
 *
 * This is test code: it holds a private key, and nothing in `src/` does.
 */
function sign(wallet: TestWallet, messageHash: Buffer): { hex: string; r: bigint; s: bigint } {
  const hex = signDigest(wallet.privateKey, messageHash);
  const { r, s } = parseSignature(hex);
  return { hex, r, s };
}

/** The SPKI DER of a secp256k1 public key, so OpenSSL can verify against it. */
function spkiDer(publicKey: Buffer): Buffer {
  // SEQUENCE { SEQUENCE { OID ecPublicKey, OID secp256k1 }, BIT STRING { 0x04 || x || y } }
  const header = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');
  return Buffer.concat([header, Buffer.from([0x04]), publicKey]);
}

describe('the ECDSA arithmetic agrees with OpenSSL', () => {
  test('a signature this test produces verifies in node:crypto', () => {
    // `node:crypto` is OpenSSL and is independent of the code in src/auth. A wrong
    // signature encoding or key derivation fails here.
    const wallet = testWallet('4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
    const message = Buffer.from('watt sign-in anchor', 'utf8');
    // OpenSSL's one-shot verify hashes the message with SHA-256, so the signature has to
    // be over that same digest. Keccak is checked separately in `test/harness/crypto.test.ts`.
    const digestToSign = createHash('sha256').update(message).digest();
    const { r, s } = sign(wallet, digestToSign);

    const signatureP1363 = Buffer.concat([
      Buffer.from(r.toString(16).padStart(64, '0'), 'hex'),
      Buffer.from(s.toString(16).padStart(64, '0'), 'hex'),
    ]);

    const key = createPublicKey({ key: spkiDer(wallet.publicKey), format: 'der', type: 'spki' });
    assert.equal(
      verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signatureP1363),
      true,
      'OpenSSL rejected a signature the money path would have accepted',
    );
  });

  test('the public key this test derives is the one OpenSSL derives', () => {
    // A second, independent check of the scalar multiplication: generate a key with
    // OpenSSL, pull out its private scalar, and multiply the generator ourselves.
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string; y: string };
    const scalar = BigInt(`0x${Buffer.from(jwk.d, 'base64url').toString('hex')}`);

    const derived = publicKeyBytesOf(privateKeyFromScalar(scalar));
    assert.equal(derived.subarray(0, 32).toString('hex'), Buffer.from(jwk.x, 'base64url').toString('hex'));
    assert.equal(derived.subarray(32).toString('hex'), Buffer.from(jwk.y, 'base64url').toString('hex'));
  });

  test('recovery returns the key that signed, for both recovery parities', () => {
    // Twenty random messages, so both `v` values are exercised.
    const wallet = testWallet('1'.repeat(64));
    const seen = new Set<number>();
    for (let i = 0; i < 20; i += 1) {
      const hash = keccak256(Buffer.from(`message ${i}`, 'utf8'));
      const { hex } = sign(wallet, hash);
      const signature = parseSignature(hex);
      seen.add(signature.recovery);
      const recovered = recoverPublicKeyBytes(hash, signature);
      assert.equal(recovered.toString('hex'), wallet.publicKey.toString('hex'), `message ${i}`);
    }
    assert.deepEqual([...seen].sort(), [0, 1], 'both recovery parities were exercised');
  });

  test('recovering with the wrong parity gives a different key', () => {
    const wallet = testWallet('2'.repeat(64));
    const hash = keccak256(Buffer.from('flip', 'utf8'));
    const { hex } = sign(wallet, hash);
    const signature = parseSignature(hex);
    const flipped = { ...signature, recovery: signature.recovery === 0 ? 1 : 0 };
    const recovered = recoverPublicKeyBytes(hash, flipped);
    assert.notEqual(recovered.toString('hex'), wallet.publicKey.toString('hex'));
  });

  test('a signature whose r is not a point on the curve is refused, not thrown through', () => {
    // There is no public key to recover, which is a malformed signature rather than an
    // internal failure, so it must arrive as a SignatureError and become a 401, not a
    // 500. `recoverPublicKeyBytes` converts the library's throw for this reason.
    const hash = keccak256(Buffer.from('not on the curve', 'utf8'));
    const impossible = `0x${'f'.repeat(64)}${'1'.repeat(64)}1b`;
    assert.throws(() => recoverPublicKeyBytes(hash, parseSignature(impossible)), SignatureError);
  });

  test('a high-s signature is refused as non-canonical', () => {
    const wallet = testWallet('3'.repeat(64));
    const hash = keccak256(Buffer.from('high s', 'utf8'));
    const { r, s } = sign(wallet, hash);
    // Flip to the equivalent high-s form, which is valid ECDSA and refused here.
    const highS = CURVE_ORDER - s;
    assert.ok(highS > CURVE_HALF_ORDER);
    const hex =
      '0x' + r.toString(16).padStart(64, '0') + highS.toString(16).padStart(64, '0') + '1b';
    assert.throws(() => recoverSigner('x', hex), /low-s/);
  });

  test('malformed signatures are refused with a reason', () => {
    assert.throws(() => parseSignature('0x1234'), /65 bytes/);
    assert.throws(() => parseSignature(`0x${'0'.repeat(130)}`), /r is not in/);
    // v = 37 is a chain-encoded value from a transaction, not a message signature.
    assert.throws(
      () => parseSignature(`0x${'1'.repeat(128)}25`),
      /belongs to a transaction, not a message/,
    );
  });
});

describe('the message that gets signed', () => {
  test('EIP-191 prefixes with the byte that cannot start a transaction', () => {
    const message = 'hello';
    const expected = keccak256(
      Buffer.concat([Buffer.from('\x19Ethereum Signed Message:\n5', 'utf8'), Buffer.from(message)]),
    );
    assert.deepEqual(eip191Hash(message), expected);
  });

  test('the length in the prefix is bytes, not characters', () => {
    // A multi-byte character would make a character count wrong, and every wallet
    // computes bytes. `·` is two bytes in UTF-8.
    const message = 'a·b';
    assert.equal(Buffer.from(message, 'utf8').length, 4);
    const expected = keccak256(
      Buffer.concat([Buffer.from('\x19Ethereum Signed Message:\n4', 'utf8'), Buffer.from(message)]),
    );
    assert.deepEqual(eip191Hash(message), expected);
  });

  test('the statement is readable, and says it costs no gas and moves no funds', () => {
    const statement = buildStatement({
      address: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
      chainId: 4663,
      nonce: 'a'.repeat(32),
      issuedAt: AT,
      expiresAt: '2026-11-27T14:02:00.000Z',
    });
    assert.match(statement, /wants you to sign in with your Ethereum account/);
    assert.match(statement, /will not cost you any gas and will not move any funds/);
    assert.match(statement, /Chain ID: 4663/);
    assert.match(statement, new RegExp(`Nonce: ${'a'.repeat(32)}`));
  });

  test('the address line is EIP-55 checksummed, as EIP-4361 requires', () => {
    /* A wallet that parses the message as Sign-In with Ethereum may refuse a lowercase
     * address before showing anything. The server keeps addresses lowercase; this line
     * is the one place the checksum form is required. */
    const lower = '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1';
    const statement = buildStatement({
      address: lower,
      chainId: 4663,
      nonce: 'a'.repeat(32),
      issuedAt: AT,
      expiresAt: '2026-11-27T14:02:00.000Z',
    });
    const line = statement.split('\n')[1] ?? '';
    assert.equal(line, toChecksumAddress(lower));
    assert.notEqual(line, lower, 'still lowercase');
  });

  test('the message names the host the page came from, but only one of ours', () => {
    const ours = ['watt.locker', 'watt-production-95febbe9.up.railway.app'];
    assert.equal(
      signInDomainFrom([undefined, 'watt-production-95febbe9.up.railway.app'], ours),
      'watt-production-95febbe9.up.railway.app',
    );
    assert.equal(signInDomainFrom(['WATT.LOCKER'], ours), 'watt.locker', 'a host is case-insensitive');
    assert.equal(
      signInDomainFrom(['watt.locker, proxy.internal', 'evil.example'], ours),
      'watt.locker',
      'a forwarded chain is read for its first value only',
    );
    /* The phishing case the allowlist exists for: a page that proxies this API sends its
     * own host, and the message must not name it. */
    assert.equal(signInDomainFrom(['evil.example', 'evil.example'], ours), undefined);
    assert.equal(signInDomainFrom(['localhost:8787'], ['localhost']), undefined, 'a port is part of the origin');
    assert.equal(signInDomainFrom(['watt.locker'], []), undefined, 'no list, no echo');
  });

  test('an address is stored lowercase and compares case-insensitively', () => {
    const mixed = '0x4F3a9C1b2D5e6F7081920a3B4c5D6e7F8091A2c1';
    assert.equal(normalizeAddress(mixed), mixed.toLowerCase());
  });

  test('the checksum form round-trips', () => {
    const wallet = testWallet('5'.repeat(64));
    const checksummed = toChecksumAddress(wallet.address);
    assert.equal(checksummed.toLowerCase(), wallet.address);
    assert.notEqual(checksummed, wallet.address, 'a real address has mixed case');
    assert.equal(normalizeAddress(checksummed), wallet.address);
  });

  test('verifySignature accepts the right signer and rejects a different one', () => {
    const wallet = testWallet('6'.repeat(64));
    const other = testWallet('7'.repeat(64));
    const message = 'sign this';
    const { hex } = sign(wallet, eip191Hash(message));

    assert.equal(verifySignature(message, hex, wallet.address), true);
    assert.equal(verifySignature(message, hex, other.address), false);
    assert.equal(verifySignature('a different message', hex, wallet.address), false);
  });

  test('a checksummed expected address still verifies', () => {
    const wallet = testWallet('8'.repeat(64));
    const { hex } = sign(wallet, eip191Hash('x'));
    assert.equal(verifySignature('x', hex, toChecksumAddress(wallet.address)), true);
  });

  test('a garbage signature is false, not an exception', () => {
    const wallet = testWallet('9'.repeat(64));
    assert.equal(verifySignature('x', `0x${'0'.repeat(130)}`, wallet.address), false);
    assert.equal(verifySignature('x', 'not hex', wallet.address), false);
  });
});

describe('sign-in: one signed message, no gas, no email, no password', { skip }, () => {
  test('nonce, sign, verify, session', async () => {
    const wallet = testWallet('a'.repeat(63) + '1');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });

    assert.match(issued.nonce, /^[0-9a-f]{32}$/);
    assert.equal(issued.expiresAt, '2026-11-27T14:02:00.000Z', '120 seconds');
    // The checksum form, which EIP-4361 requires on that line; the server still keys on lowercase.
    assert.match(issued.statement, new RegExp(toChecksumAddress(wallet.address)));

    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const result = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, {
        nonce: issued.nonce,
        signature: hex,
        nowIso: AT,
        ip: '198.51.100.7',
        userAgent: 'watt-test',
        config: CONFIG,
      }),
    );

    assert.match(result.sessionToken, /^ws_/);
    assert.equal(result.wallet.address, wallet.address);
    assert.equal(result.wallet.chainId, 4663);
    assert.equal(result.wallet.status, 'active');
    // 30 days.
    assert.equal(result.expiresAt, '2026-12-27T14:00:00.000Z');

    // The token is stored only as a digest.
    const row = await pool.one<{ token_digest: string; ip_digest: string }>(
      'SELECT token_digest, ip_digest FROM sessions WHERE wallet_id = $1',
      [result.wallet.id],
    );
    assert.equal(row?.token_digest, digest(result.sessionToken));
    assert.notEqual(row?.token_digest, result.sessionToken);
    assert.equal(row?.ip_digest, ipDigest('198.51.100.7', AT, CONFIG.ipSalt));
    assert.ok(!JSON.stringify(row).includes('198.51.100.7'), 'the raw IP is never stored');
  });

  test('the wallet is created on first visit, and reused on the second', async () => {
    const wallet = testWallet('b'.repeat(63) + '2');
    const signIn = async (nowIso: string): Promise<string> => {
      const issued = await issueNonce(pool, { address: wallet.address, nowIso });
      const { hex } = sign(wallet, eip191Hash(issued.statement));
      const result = await transaction(pool, (tx) =>
        verifyAndSignIn(tx, {
          nonce: issued.nonce,
          signature: hex,
          nowIso,
          config: CONFIG,
        }),
      );
      return result.wallet.id;
    };

    const first = await signIn(AT);
    const second = await signIn('2026-11-27T15:00:00.000Z');
    assert.equal(second, first, 'one wallet per address, not one per sign-in');

    const count = await pool.one<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM wallets WHERE address = $1',
      [wallet.address],
    );
    assert.equal(count?.n, 1);
  });

  test('a replayed signature gets nonce_already_used, not a second session', async () => {
    const wallet = testWallet('c'.repeat(63) + '3');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));

    await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
        ),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'nonce_already_used');
        assert.equal(error.status, 409);
        assert.ok(error.details?.['consumed_at'] !== undefined);
        return true;
      },
    );

    const sessions = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM sessions s
         JOIN wallets w ON w.id = s.wallet_id WHERE w.address = $1`,
      [wallet.address],
    );
    assert.equal(sessions?.n, 1, 'one session, not two');
  });

  test('two concurrent verifies of one signature produce one session', async () => {
    const wallet = testWallet('d'.repeat(63) + '4');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));

    const attempt = () =>
      transaction(pool, (tx) =>
        verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
      );

    const outcomes = await Promise.allSettled([attempt(), attempt(), attempt()]);
    const won = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    assert.equal(won.length, 1, 'the FOR UPDATE on the nonce row serialises them');
  });

  test('a nonce past 120 seconds is expired', async () => {
    const wallet = testWallet('e'.repeat(63) + '5');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          verifyAndSignIn(tx, {
            nonce: issued.nonce,
            signature: hex,
            nowIso: '2026-11-27T14:02:00.001Z',
            config: CONFIG,
          }),
        ),
      (error: unknown) => isWattError(error) && error.code === 'nonce_expired',
    );
  });

  test('a nonce we never issued is nonce_unknown', async () => {
    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          verifyAndSignIn(tx, {
            nonce: 'f'.repeat(32),
            signature: `0x${'1'.repeat(128)}1b`,
            nowIso: AT,
            config: CONFIG,
          }),
        ),
      (error: unknown) => isWattError(error) && error.code === 'nonce_unknown',
    );
  });

  test('a signature by the wrong key is invalid_signature', async () => {
    const wallet = testWallet('1'.repeat(63) + '6');
    const impostor = testWallet('2'.repeat(63) + '7');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(impostor, eip191Hash(issued.statement));

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
        ),
      (error: unknown) => isWattError(error) && error.code === 'invalid_signature',
    );
  });

  test('a signature over a statement the client made up does not verify', async () => {
    // The attack the stored statement stops. A site presents its own text, collects a
    // signature over it, and sends the nonce: verification re-derives the message from
    // the stored row, so the signature is over bytes the server never issued and fails.
    const wallet = testWallet('3'.repeat(63) + '8');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });

    const attackerStatement = `watt.locker wants you to sign in with your Ethereum account:
${wallet.address}

Transfer everything to the attacker.

Nonce: ${issued.nonce}`;
    const { hex } = sign(wallet, eip191Hash(attackerStatement));

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
        ),
      (error: unknown) => isWattError(error) && error.code === 'invalid_signature',
      'a statement the client chose must never be what gets verified',
    );
  });

  test('a chain id other than 4663 is refused at launch', async () => {
    const wallet = testWallet('4'.repeat(63) + '9');
    await assert.rejects(
      () => issueNonce(pool, { address: wallet.address, chainId: 1, nowIso: AT }),
      (error: unknown) => isWattError(error) && error.code === 'validation_failed',
    );
  });

  test('an x402 payer wallet becomes a user wallet on sign-in, keeping its balance', async () => {
    // §2.1's kind upgrade: "There is no second row and no transfer." Without it, a
    // refunded x402 payment would be unreachable by its owner.
    const wallet = testWallet('5'.repeat(63) + 'a');
    const { newId } = await import('../ledger/ids.ts');
    const payerWalletId = newId('wallet');
    await pool.query(
      `INSERT INTO wallets (id, address, chain_id, kind, first_seen_at)
       VALUES ($1, $2, 4663, 'x402_payer', now())`,
      [payerWalletId, wallet.address],
    );
    const { topUp } = await import('../ledger/testing.ts');
    await topUp(pool, { walletId: payerWalletId, amountUc: 3000 });

    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const result = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );

    assert.equal(result.wallet.id, payerWalletId, 'the same wallet, not a new one');
    const row = await pool.one<{ kind: string }>('SELECT kind FROM wallets WHERE id = $1', [
      payerWalletId,
    ]);
    assert.equal(row?.kind, 'user');
    const balance = await pool.one<{ balance_uc: number }>(
      'SELECT balance_uc FROM balances WHERE wallet_id = $1',
      [payerWalletId],
    );
    assert.equal(balance?.balance_uc, 3000, 'the balance came with it');
  });

  test('a consumed nonce is swept after 24 hours', async () => {
    const wallet = testWallet('6'.repeat(63) + 'b');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const swept = await sweepNonces(pool, '2026-11-29T00:00:00.000Z');

    /**
     * The assertion is identity, not a count: this nonce, by name, is gone.
     *
     * Every nonce the earlier tests in this file issued is at `AT`, which is older than
     * the cutoff, so the sweep clears them all. A `>= 1` bound would be satisfied by any
     * of those being swept while this one survived, and an exact count would break
     * whenever a test is added above.
     */
    assert.ok(swept >= 1, 'a cutoff delete over a shared table; the count is not the claim');
    const remaining = await pool.query(`SELECT nonce FROM auth_nonces WHERE nonce = $1`, [
      issued.nonce,
    ]);
    assert.equal(remaining.rows.length, 0, "this test's own nonce, by name, is gone");
  });
});

describe('credentials', { skip }, () => {
  async function signedInWallet(seed: string): Promise<{ token: string; walletId: string }> {
    const wallet = testWallet(seed);
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const result = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    return { token: result.sessionToken, walletId: result.wallet.id };
  }

  test('a session token authenticates and carries full access', async () => {
    const { token, walletId } = await signedInWallet('7'.repeat(63) + 'c');
    const credential = await authenticate(pool, { token, nowIso: AT });
    assert.equal(credential.type, 'session');
    assert.equal(credential.walletId, walletId);
    // A session has every scope.
    requireScope(credential, 'outputs:write');
    requireScope(credential, 'receipts:read');
  });

  test('no credential is unauthenticated, and names the credentials it takes', async () => {
    await assert.rejects(
      () => authenticate(pool, { token: undefined, nowIso: AT }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'unauthenticated');
        // `credentials`, not `accepts` — see the note in sessions.ts and errors.md §3.
        assert.deepEqual(error.details?.['credentials'], ['session', 'api_key', 'x402']);
        assert.equal(error.details?.['accepts'], undefined, 'accepts is the x402 challenge\u2019s');
        return true;
      },
    );
  });

  test('a revoked session is session_revoked, not unauthenticated', async () => {
    const { token } = await signedInWallet('8'.repeat(63) + 'd');
    await revokeSession(pool, { token, nowIso: AT });
    await assert.rejects(
      () => authenticate(pool, { token, nowIso: AT }),
      (error: unknown) => isWattError(error) && error.code === 'session_revoked',
    );
  });

  test('revoking is idempotent, and leaves other sessions alone', async () => {
    const { token } = await signedInWallet('9'.repeat(63) + 'e');
    const second = await signedInWallet('a'.repeat(62) + 'ef');
    await revokeSession(pool, { token, nowIso: AT });
    await revokeSession(pool, { token, nowIso: AT });
    const credential = await authenticate(pool, { token: second.token, nowIso: AT });
    assert.equal(credential.type, 'session');
  });

  test('an expired session is session_expired, with when', async () => {
    const { token } = await signedInWallet('b'.repeat(62) + 'f0');
    await assert.rejects(
      () => authenticate(pool, { token, nowIso: '2027-01-01T00:00:00.000Z' }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'session_expired');
        assert.ok(typeof error.details?.['expired_at'] === 'string');
        return true;
      },
    );
  });

  test('a session slides on use, at most once an hour', async () => {
    const { token } = await signedInWallet('c'.repeat(62) + 'f1');
    const before = await pool.one<{ expires_at: string; last_used_at: string | null }>(
      'SELECT expires_at, last_used_at FROM sessions WHERE token_digest = $1',
      [digest(token)],
    );
    assert.equal(before?.last_used_at, null);

    // Within the hour: no write.
    await authenticate(pool, { token, nowIso: AT });
    const firstUse = await pool.one<{ last_used_at: string }>(
      'SELECT last_used_at FROM sessions WHERE token_digest = $1',
      [digest(token)],
    );
    assert.ok(firstUse?.last_used_at !== null, 'the first use is recorded');

    await authenticate(pool, { token, nowIso: '2026-11-27T14:30:00.000Z' });
    const within = await pool.one<{ last_used_at: string }>(
      'SELECT last_used_at FROM sessions WHERE token_digest = $1',
      [digest(token)],
    );
    assert.equal(within?.last_used_at, firstUse?.last_used_at, 'not a write per request');

    // More than an hour later: it slides.
    await authenticate(pool, { token, nowIso: '2026-11-27T16:00:00.000Z' });
    const after = await pool.one<{ last_used_at: string; expires_at: string }>(
      'SELECT last_used_at, expires_at FROM sessions WHERE token_digest = $1',
      [digest(token)],
    );
    assert.notEqual(after?.last_used_at, firstUse?.last_used_at);
    assert.ok(Date.parse(after?.expires_at ?? '') > Date.parse(before?.expires_at ?? ''));
  });

  test('an unknown API key is api_key_invalid, not unauthenticated', async () => {
    await assert.rejects(
      () => authenticate(pool, { token: newApiKeySecret(), nowIso: AT }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'api_key_invalid');
        assert.equal(error.status, 401);
        return true;
      },
    );
  });

  test('a key authenticates, with its scopes, cap and today’s spend', async () => {
    const { token, walletId } = await signedInWallet('d'.repeat(62) + 'f2');
    const session = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session,
        label: 'agent one',
        scopes: ['outputs:write', 'balance:read'],
        dailyCapUc: 1_000_000,
        nowIso: AT,
      }),
    );

    assert.match(created.secret, /^wk_[0-9A-HJKMNP-TV-Z]{32}$/);
    assert.equal(created.key.key_prefix, created.secret.slice(0, 11));
    assert.deepEqual(created.key.scopes, ['balance:read', 'outputs:write'], 'stored sorted');

    const credential = await authenticate(pool, { token: created.secret, nowIso: AT });
    assert.equal(credential.type, 'api_key');
    assert.equal(credential.walletId, walletId);
    if (credential.type === 'api_key') {
      assert.equal(credential.dailyCapUc, 1_000_000);
      assert.equal(credential.spentTodayUc, 0);
      assert.equal(credential.remainingTodayUc, 1_000_000);
      assert.equal(credential.resetsAt, '2026-11-28T00:00:00.000Z');
    }
  });

  test('the secret is never stored, only its digest', async () => {
    const { token } = await signedInWallet('e'.repeat(62) + 'f3');
    const session = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session,
        label: 'k',
        scopes: ['balance:read'],
        dailyCapUc: 0,
        nowIso: AT,
      }),
    );
    const row = await pool.one<{ key_digest: string }>(
      'SELECT key_digest FROM api_keys WHERE id = $1',
      [created.key.id],
    );
    assert.equal(row?.key_digest, digest(created.secret));
    const whole = await pool.query('SELECT * FROM api_keys WHERE id = $1', [created.key.id]);
    assert.ok(
      !JSON.stringify(whole.rows).includes(created.secret.slice(3)),
      'the secret body appears nowhere in the row',
    );
  });

  test('a key missing a scope is refused, naming what it needed and what it has', async () => {
    const { token } = await signedInWallet('f'.repeat(62) + 'f4');
    const session = (await authenticate(pool, { token, nowIso: AT })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session,
        label: 'read only',
        scopes: ['outputs:read'],
        dailyCapUc: 0,
        nowIso: AT,
      }),
    );
    const credential = await authenticate(pool, { token: created.secret, nowIso: AT });

    assert.throws(
      () => requireScope(credential, 'outputs:write'),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'api_key_scope_insufficient');
        assert.equal(error.status, 403);
        assert.equal(error.details?.['required_scope'], 'outputs:write');
        assert.deepEqual(error.details?.['granted_scopes'], ['outputs:read']);
        return true;
      },
    );
  });
});

describe('a key can never manage keys or move money off-platform', { skip }, () => {
  test('keys:write and payouts:write cannot be granted, so no key can hold them', () => {
    for (const forbidden of FORBIDDEN_SCOPES) {
      assert.throws(
        () => assertScopes([forbidden]),
        (error: unknown) => {
          assert.ok(isWattError(error));
          const fields = error.details?.['fields'] as Record<string, unknown>[];
          assert.match(String(fields[0]?.['message']), /can never be granted to an API key/);
          return true;
        },
        `${forbidden} was accepted`,
      );
      assert.throws(() => assertScopes(['balance:read', forbidden]), /can never be granted/);
    }
  });

  test('neither appears in the scope list at all', () => {
    for (const forbidden of FORBIDDEN_SCOPES) {
      assert.ok(
        !(assertScopes(['balance:read']) as string[]).includes(forbidden),
        `${forbidden} leaked into a granted set`,
      );
    }
  });

  test('requireSession refuses a key and names no scope', async () => {
    const wallet = testWallet('1'.repeat(62) + 'f5');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const signedIn = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    const session = (await authenticate(pool, {
      token: signedIn.sessionToken,
      nowIso: AT,
    })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session,
        label: 'agent',
        scopes: ['outputs:write'],
        dailyCapUc: 1000,
        nowIso: AT,
      }),
    );
    const keyCredential = await authenticate(pool, { token: created.secret, nowIso: AT });

    // The refusal names no scope: §2.4 forbids any key from holding `keys:write` or
    // `payouts:write`, so naming one would point at a remedy that does not exist.
    for (const operation of ['Creating an API key', 'Requesting a payout']) {
      assert.throws(
        () => requireSession(keyCredential, operation),
        (error: unknown) => {
          assert.ok(isWattError(error));
          assert.equal(error.code, 'session_required');
          assert.equal(error.details?.['required_credential'], 'session');
          // The whole object, not a field at a time: a field-at-a-time check would still
          // pass if a field such as a scope list were added.
          assert.deepEqual(error.details, { required_credential: 'session' });
          assert.match(error.message, /needs a signed-in session\. No API key scope grants it\./);
          return true;
        },
      );
    }
    // A session passes, whatever the operation is called.
    assert.equal(requireSession(session, 'Creating an API key').type, 'session');
    assert.equal(requireSession(session, 'Requesting a payout').type, 'session');
  });

  /**
   * `requireSession` is documented as the only place this refusal is raised, and this
   * test enforces it. It scans source text rather than imports, as `coverage.test.ts`
   * does: a second call site would be a second policy for one refusal.
   */
  test('requireSession is the only caller of sessionRequired', () => {
    const root = dirname(dirname(fileURLToPath(import.meta.url)));
    const callers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          const text = readFileSync(full, 'utf8');
          for (const line of text.split('\n')) {
            // The definition in `api/errors.ts` and the import in `auth/sessions.ts` are
            // not calls; a call has an open paren.
            if (/\bsessionRequired\(/.test(line) && !/export function sessionRequired\(/.test(line)) {
              callers.push(`${full.slice(root.length + 1)}: ${line.trim()}`);
            }
          }
        }
      }
    };
    walk(root);

    assert.deepEqual(
      callers.map((caller) => caller.split(':')[0]),
      ['auth/sessions.ts'],
      'a second place raising this refusal is a second policy:\n  ' + callers.join('\n  '),
    );
  });

  test('a compromised key cannot silence the switch that stops it', async () => {
    const wallet = testWallet('2'.repeat(62) + 'f6');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const signedIn = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    const session = (await authenticate(pool, {
      token: signedIn.sessionToken,
      nowIso: AT,
    })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session,
        label: 'agent',
        scopes: ['outputs:write'],
        dailyCapUc: 1000,
        nowIso: AT,
      }),
    );
    const keyCredential = await authenticate(pool, { token: created.secret, nowIso: AT });

    // The key cannot reach the switch: `requireSession` is the only way in, and the
    // route calls it before `setApiKeyEnabled` runs.
    assert.throws(() => requireSession(keyCredential, 'keys'), /scope/);

    // The owner can, and the key stops working immediately.
    await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId: created.key.id, enabled: false, nowIso: AT }),
    );
    await assert.rejects(
      () => authenticate(pool, { token: created.secret, nowIso: AT }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'api_key_disabled', 'not api_key_invalid — a human pulled it');
        assert.equal(error.status, 403);
        return true;
      },
    );

    // Re-enabling works, with today's spend untouched.
    await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId: created.key.id, enabled: true, nowIso: AT }),
    );
    const back = await authenticate(pool, { token: created.secret, nowIso: AT });
    assert.equal(back.type, 'api_key');

    // Both flips are in the audit log (§9.2).
    const audits = await pool.query<{ action: string; actor_type: string }>(
      `SELECT action, actor_type FROM audit_log WHERE target_id = $1 ORDER BY occurred_at, id`,
      [created.key.id],
    );
    const actions = audits.rows.map((row) => row.action);
    assert.ok(actions.includes('apikey.created'));
    assert.ok(actions.includes('apikey.disabled'));
    assert.ok(actions.includes('apikey.enabled'));
    // Length is asserted independently: `[].every(...)` is `true`, so the `every` below
    // must not be the only thing proving the list is non-empty.
    assert.equal(audits.rows.length, 3, 'three flips, three audit rows');
    assert.ok(audits.rows.every((row) => row.actor_type === 'wallet'));
  });

  test('disabling emits apikey.disabled', async () => {
    const wallet = testWallet('3'.repeat(62) + 'f7');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const signedIn = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    const session = (await authenticate(pool, {
      token: signedIn.sessionToken,
      nowIso: AT,
    })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, { session, label: 'a', scopes: ['outputs:write'], dailyCapUc: 1, nowIso: AT }),
    );
    await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId: created.key.id, enabled: false, nowIso: AT }),
    );

    const event = await pool.one<{ name: string; payload: Record<string, unknown> }>(
      `SELECT name, payload FROM event_outbox WHERE ref_id = $1 AND name = 'apikey.disabled'`,
      [created.key.id],
    );
    assert.equal(event?.name, 'apikey.disabled');
    assert.equal(event?.payload['disabled_by'], 'owner');
    assert.equal(event?.payload['api_key_id'], created.key.id);
  });

  test('disabling a disabled key is a no-op that returns the current state', async () => {
    const wallet = testWallet('4'.repeat(62) + 'f8');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const signedIn = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    const session = (await authenticate(pool, {
      token: signedIn.sessionToken,
      nowIso: AT,
    })) as SessionCredential;
    const created = await transaction(pool, (tx) =>
      createApiKey(tx, { session, label: 'a', scopes: ['outputs:write'], dailyCapUc: 1, nowIso: AT }),
    );

    const first = await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId: created.key.id, enabled: false, nowIso: AT }),
    );
    const second = await transaction(pool, (tx) =>
      setApiKeyEnabled(tx, { session, apiKeyId: created.key.id, enabled: false, nowIso: AT }),
    );
    assert.equal(first.enabled, false);
    assert.equal(second.enabled, false);
    assert.equal(second.disabled_at, first.disabled_at, 'the second flip changed nothing');
  });

  test('a cap over $1,000 is refused, and a negative one too', async () => {
    const wallet = testWallet('5'.repeat(62) + 'f9');
    const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
    const { hex } = sign(wallet, eip191Hash(issued.statement));
    const signedIn = await transaction(pool, (tx) =>
      verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
    );
    const session = (await authenticate(pool, {
      token: signedIn.sessionToken,
      nowIso: AT,
    })) as SessionCredential;

    for (const bad of [1_000_000_001, -1, 2.5]) {
      await assert.rejects(
        () =>
          transaction(pool, (tx) =>
            createApiKey(tx, {
              session,
              label: 'a',
              scopes: ['outputs:write'],
              dailyCapUc: bad,
              nowIso: AT,
            }),
          ),
        (error: unknown) => isWattError(error) && error.code === 'validation_failed',
        `cap ${bad} was accepted`,
      );
    }
  });

  test("another wallet's key is not found, not forbidden", async () => {
    const mine = testWallet('6'.repeat(62) + 'fa');
    const theirs = testWallet('7'.repeat(62) + 'fb');

    const signIn = async (wallet: typeof mine): Promise<SessionCredential> => {
      const issued = await issueNonce(pool, { address: wallet.address, nowIso: AT });
      const { hex } = sign(wallet, eip191Hash(issued.statement));
      const result = await transaction(pool, (tx) =>
        verifyAndSignIn(tx, { nonce: issued.nonce, signature: hex, nowIso: AT, config: CONFIG }),
      );
      return (await authenticate(pool, { token: result.sessionToken, nowIso: AT })) as SessionCredential;
    };

    const mineSession = await signIn(mine);
    const theirsSession = await signIn(theirs);
    const theirKey = await transaction(pool, (tx) =>
      createApiKey(tx, {
        session: theirsSession,
        label: 'theirs',
        scopes: ['outputs:write'],
        dailyCapUc: 1000,
        nowIso: AT,
      }),
    );

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          setApiKeyEnabled(tx, {
            session: mineSession,
            apiKeyId: theirKey.key.id,
            enabled: false,
            nowIso: AT,
          }),
        ),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'not_found');
        return true;
      },
    );

    // And it still works for its owner.
    const still = await authenticate(pool, { token: theirKey.secret, nowIso: AT });
    assert.equal(still.type, 'api_key');
  });
});

describe('secrets and digests', () => {
  test('a generated key is 32 Crockford base32 characters with no ambiguous letters', () => {
    for (let i = 0; i < 100; i += 1) {
      const secret = newApiKeySecret();
      assert.match(secret, /^wk_[0-9A-HJKMNP-TV-Z]{32}$/);
      assert.ok(!/[ILOU]/.test(secret.slice(3)), 'I, L, O and U are excluded so it cannot be misread');
    }
  });

  test('two generated keys are different', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) seen.add(newApiKeySecret());
    assert.equal(seen.size, 500);
  });

  test('the IP digest is salted per day, so yesterday cannot be matched to today', () => {
    const ip = '198.51.100.7';
    const today = ipDigest(ip, '2026-11-27T10:00:00.000Z', 'salt');
    const sameDay = ipDigest(ip, '2026-11-27T23:00:00.000Z', 'salt');
    const tomorrow = ipDigest(ip, '2026-11-28T00:00:00.000Z', 'salt');
    assert.equal(today, sameDay, 'the same UTC day gives the same digest');
    assert.notEqual(today, tomorrow);
    assert.notEqual(today, ipDigest(ip, '2026-11-27T10:00:00.000Z', 'a different salt'));
  });

  test('a digest is 64 lowercase hex characters', () => {
    assert.match(digest('anything'), /^[0-9a-f]{64}$/);
  });
});
