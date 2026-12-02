/**
 * The chain layer: the frozen figures, the authorisation rules, and the treasury key.
 *
 * Three of these tests exist to fail when a document and this code disagree:
 *
 *   - the constants here and in `test/harness/chain.ts` are the same numbers;
 *   - the error statuses here and in `spec/errors.md` are the same statuses;
 *   - the treasury key cannot be put in an environment variable.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CAIP2 as HARNESS_CAIP2,
  CHAIN_ID as HARNESS_CHAIN_ID,
  CONFIRMATION_DEPTH as HARNESS_DEPTH,
  ASSET_DECIMALS as HARNESS_DECIMALS,
  ChainStub,
  testWallet,
} from '../../test/harness/chain.ts';
import { testClock } from '../../test/harness/clock.ts';
import { SETTLEMENT_ERROR_STATUS } from '../payments/errors.ts';
import {
  ASSET_DECIMALS,
  CAIP2_NETWORK,
  CHAIN_ID,
  CONFIRMATION_DEPTH,
  MAX_TOPUP_UC,
  MIN_TOPUP_UC,
  isAsset,
  isBaseUnits,
  isEvmAddress,
  isHex32,
  normalizeAddress,
} from './constants.ts';
import { authorizationInvalid, buildAuthorization, newAuthorizationNonce, verifyAuthorization } from './eip3009.ts';
import { chainUnavailable, fromChainError } from './errors.ts';
import { assertUsableRate, payoutBaseUnits, rateOracle, usdgRate } from './rates.ts';
import {
  FORBIDDEN_TREASURY_VARS,
  TREASURY_SIGNER_SCHEMES,
  TreasuryKeyError,
  readTreasuryConfig,
  treasurySigner,
} from './treasury.ts';
import { REORG_WATCH_DEPTH } from './watcher.ts';

const TOKEN = '0x0000000000000000000000000000000000000001';

describe('the frozen figures', () => {
  test('agree with test/harness/chain.ts, so a change in one place fails CI', () => {
    assert.equal(CHAIN_ID, HARNESS_CHAIN_ID);
    assert.equal(CAIP2_NETWORK, HARNESS_CAIP2);
    assert.equal(CONFIRMATION_DEPTH, HARNESS_DEPTH);
    assert.deepEqual(ASSET_DECIMALS, HARNESS_DECIMALS);
  });

  test('are the ones the spec names', () => {
    assert.equal(CHAIN_ID, 4663, 'Robinhood Chain');
    assert.equal(CONFIRMATION_DEPTH, 12, 'spec/data-model.md §8.2');
    assert.equal(MIN_TOPUP_UC, 5_000_000, '$5');
    assert.equal(MAX_TOPUP_UC, 1_000_000_000, '$1,000');
    // The settlement asset is USDG, not USDC.
    assert.ok(isAsset('USDG'));
    assert.ok(isAsset('ETH'));
    assert.ok(!isAsset('USDC'));
  });

  test('every settlement error status matches spec/errors.md', () => {
    // The document's `| \`code\` | 401 | …` rows, read out of the file itself. A code
    // whose status drifts from the contract fails here rather than in a client.
    const errorsMd = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec', 'errors.md'),
      'utf8',
    );
    const documented = new Map<string, number>();
    const row = /^\|\s*`([a-z][a-z0-9_]{2,63})`\s*\|\s*(\d{3})\s*\|/gm;
    let match: RegExpExecArray | null;
    while ((match = row.exec(errorsMd)) !== null) documented.set(match[1]!, Number(match[2]));

    assert.ok(documented.size > 40, 'the status table was found');
    for (const [code, status] of Object.entries(SETTLEMENT_ERROR_STATUS)) {
      assert.equal(documented.get(code), status, `${code} must be ${documented.get(code)}`);
    }
  });
});

describe('formats', () => {
  test('an address is lowercased, because the replay guard is an index on it', () => {
    const checksummed = '0x4F3A9C1B2D5E6F7081920A3B4C5D6E7F8091A2C1';
    assert.equal(normalizeAddress(checksummed), checksummed.toLowerCase());
    assert.ok(isEvmAddress(checksummed));
    assert.ok(!isEvmAddress('0x4f3a'));
    assert.throws(() => normalizeAddress('not an address', 'from'), /from must be/);
  });

  test('a 32-byte value is lowercase hex, and a base-unit amount is digits only', () => {
    assert.ok(isHex32(`0x${'ab'.repeat(32)}`));
    assert.ok(!isHex32(`0x${'AB'.repeat(32)}`), 'stored lowercase');
    assert.ok(isBaseUnits('3000'));
    assert.ok(isBaseUnits('1000000000000000000'));
    // An on-chain amount is never a float and never negative.
    assert.ok(!isBaseUnits('3000.5'));
    assert.ok(!isBaseUnits('-3000'));
    assert.ok(!isBaseUnits('3e3'));
  });
});

describe('an EIP-3009 authorisation', () => {
  function stub() {
    const clock = testClock();
    const chain = new ChainStub({ clock });
    const wallet = chain.register(testWallet('signer'));
    const treasury = chain.register(testWallet('treasury'));
    return { clock, chain, wallet, treasury };
  }

  test('is built in unix seconds, and floors both ends of its window', () => {
    const auth = buildAuthorization({
      from: '0x4F3A9C1B2D5E6F7081920A3B4C5D6E7F8091A2C1',
      to: '0x0000000000000000000000000000000000000002',
      value: '3000',
      validAfterMs: 1_764_252_131_004,
      validBeforeMs: 1_764_253_031_999,
    });
    assert.equal(auth.from, '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1');
    assert.equal(auth.validAfter, 1_764_252_131);
    // Floored, not rounded: a window a second longer than the intent is a second in
    // which an expired intent is still spendable.
    assert.equal(auth.validBefore, 1_764_253_031);
    assert.match(auth.nonce, /^0x[0-9a-f]{64}$/);
  });

  test('refuses to be built with a window that has already closed', () => {
    assert.throws(
      () =>
        buildAuthorization({
          from: '0x0000000000000000000000000000000000000003',
          to: '0x0000000000000000000000000000000000000002',
          value: '3000',
          validAfterMs: 2000,
          validBeforeMs: 1000,
        }),
      /already closed/,
    );
  });

  test('a nonce is unpredictable, not sequential', () => {
    const nonces = new Set(Array.from({ length: 200 }, () => newAuthorizationNonce()));
    assert.equal(nonces.size, 200);
    for (const nonce of nonces) assert.ok(isHex32(nonce));
  });

  test('verifies against our own expectation, not against the request', async () => {
    const { clock, chain, wallet, treasury } = stub();
    const nonce = newAuthorizationNonce();
    const authorization = buildAuthorization({
      from: wallet.address,
      to: treasury.address,
      value: '3000',
      validAfterMs: clock.nowMs() - 1000,
      validBeforeMs: clock.nowMs() + 60_000,
      nonce,
    });
    const signature = chain.sign(wallet, chain.authorizationTypedData(authorization, TOKEN));
    const expected = {
      from: wallet.address,
      to: treasury.address,
      value: '3000',
      nonce,
      asset: 'USDG' as const,
      tokenAddress: TOKEN,
    };
    const base = {
      signature,
      nowMs: clock.nowMs(),
      verifier: chain,
      typedData: (a: Parameters<typeof chain.authorizationTypedData>[0], t: string) =>
        chain.authorizationTypedData(a, t),
    };

    const verified = await verifyAuthorization({ ...base, authorization, expected });
    assert.equal(verified.from, wallet.address.toLowerCase());

    // Each field, changed one at a time, with its own reason.
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ to: '0x0000000000000000000000000000000000000009' }, 'wrong_recipient'],
      [{ value: '1' }, 'amount_mismatch'],
      [{ from: '0x0000000000000000000000000000000000000008' }, 'wrong_authorizer'],
      [{ nonce: newAuthorizationNonce() }, 'nonce_mismatch'],
    ];
    for (const [patch, reason] of cases) {
      await assert.rejects(
        verifyAuthorization({ ...base, authorization: { ...authorization, ...patch }, expected }),
        (error: { code: string; details: Record<string, unknown> }) => {
          assert.equal(error.code, 'authorization_invalid');
          assert.equal(error.details['reason'], reason, `changing ${Object.keys(patch)[0]}`);
          return true;
        },
      );
    }
  });

  test('an uppercase nonce is the same 32 bytes, so it cannot be presented as a second one', async () => {
    const { clock, chain, wallet, treasury } = stub();
    const nonce = newAuthorizationNonce();
    const authorization = buildAuthorization({
      from: wallet.address,
      to: treasury.address,
      value: '3000',
      validAfterMs: clock.nowMs() - 1000,
      validBeforeMs: clock.nowMs() + 60_000,
      nonce,
    });
    const signature = chain.sign(wallet, chain.authorizationTypedData(authorization, TOKEN));

    const verified = await verifyAuthorization({
      authorization: { ...authorization, nonce: nonce.toUpperCase().replace('0X', '0x') },
      signature,
      expected: {
        from: wallet.address,
        to: treasury.address,
        value: '3000',
        nonce,
        asset: 'USDG',
        tokenAddress: TOKEN,
      },
      nowMs: clock.nowMs(),
      verifier: chain,
      typedData: (a, t) => chain.authorizationTypedData(a, t),
    });
    assert.equal(verified.nonce, nonce, 'normalised to the stored spelling');
  });

  test('a leading-zero amount is the same amount', async () => {
    const { clock, chain, wallet, treasury } = stub();
    const nonce = newAuthorizationNonce();
    const authorization = buildAuthorization({
      from: wallet.address,
      to: treasury.address,
      value: '0003000',
      validAfterMs: clock.nowMs() - 1000,
      validBeforeMs: clock.nowMs() + 60_000,
      nonce,
    });
    const signature = chain.sign(wallet, chain.authorizationTypedData(authorization, TOKEN));

    const verified = await verifyAuthorization({
      authorization,
      signature,
      expected: {
        from: wallet.address,
        to: treasury.address,
        value: '3000',
        nonce,
        asset: 'USDG',
        tokenAddress: TOKEN,
      },
      nowMs: clock.nowMs(),
      verifier: chain,
      typedData: (a, t) => chain.authorizationTypedData(a, t),
    });
    assert.equal(verified.value, '0003000');
  });

  test('an x402 payment may come from any payer, a top-up may not', async () => {
    const { clock, chain, wallet, treasury } = stub();
    const nonce = newAuthorizationNonce();
    const authorization = buildAuthorization({
      from: wallet.address,
      to: treasury.address,
      value: '3000',
      validAfterMs: clock.nowMs() - 1000,
      validBeforeMs: clock.nowMs() + 60_000,
      nonce,
    });
    const signature = chain.sign(wallet, chain.authorizationTypedData(authorization, TOKEN));

    // No `from` in `expected`: anybody may pay for an output.
    const verified = await verifyAuthorization({
      authorization,
      signature,
      expected: { to: treasury.address, value: '3000', nonce, asset: 'USDG', tokenAddress: TOKEN },
      nowMs: clock.nowMs(),
      verifier: chain,
      typedData: (a, t) => chain.authorizationTypedData(a, t),
    });
    assert.equal(verified.from, wallet.address.toLowerCase());
  });

  test('a malformed authorisation never reaches the verifier', async () => {
    const { chain } = stub();
    let verifierCalls = 0;
    const counting = {
      verifySignature(...args: Parameters<typeof chain.verifySignature>) {
        verifierCalls += 1;
        return chain.verifySignature(...args);
      },
    };

    for (const authorization of [null, {}, { from: 'x' }, 'nope']) {
      await assert.rejects(
        verifyAuthorization({
          authorization,
          signature: `0x${'ab'.repeat(65)}`,
          expected: {
            to: '0x0000000000000000000000000000000000000002',
            value: '3000',
            nonce: `0x${'0'.repeat(64)}`,
            asset: 'USDG',
            tokenAddress: TOKEN,
          },
          nowMs: 1_764_252_131_004,
          verifier: counting,
          typedData: (a, t) => chain.authorizationTypedData(a, t),
        }),
        (error: { code: string; details: Record<string, unknown> }) => {
          assert.equal(error.code, 'authorization_invalid');
          assert.equal(error.details['reason'], 'malformed');
          return true;
        },
      );
    }
    assert.equal(verifierCalls, 0, 'the cheap checks run first');
  });

  test('its invalid reasons are carried, not invented', () => {
    const error = authorizationInvalid('expired');
    assert.equal(error.code, 'authorization_invalid');
    assert.equal(error.status, 422);
    assert.deepEqual(error.details, { reason: 'expired' });
  });
});

describe('what the chain says, translated', () => {
  test('an unreachable chain is a retry, not a 500', () => {
    const error = chainUnavailable();
    assert.equal(error.code, 'chain_unavailable');
    assert.equal(error.status, 503);
    assert.equal(error.retryAfterSeconds, 15);
  });

  test('the three reasons the document names are translated and nothing else is', () => {
    assert.equal(fromChainError({ reason: 'authorization_replayed' }).code, 'authorization_replayed');
    assert.equal(fromChainError({ reason: 'authorization_invalid' }).code, 'authorization_invalid');
    assert.equal(fromChainError({ reason: 'transaction_reverted' }).code, 'transaction_reverted');
    // Anything unrecognised is the chain being unreachable, which is a retry. Guessing a
    // business error from an unknown RPC failure would tell a caller to fix a request
    // that was fine.
    for (const unknown of [new Error('ECONNRESET'), { reason: 'something_new' }, null, 'nope']) {
      assert.equal(fromChainError(unknown).code, 'chain_unavailable');
    }
  });
});

describe('rates and the payout conversion', () => {
  test('USDG is fixed at one credit per unit, from a named source', () => {
    const rate = usdgRate('2026-11-27T14:00:00.000Z');
    assert.equal(rate.rateUcPerWholeUnit, 1_000_000);
    assert.equal(rate.rateSource, 'fixed:usdg');
  });

  test('an ETH rate with no oracle is a retry, not a guess', async () => {
    const oracle = rateOracle();
    assert.equal((await oracle.rateFor('USDG', 'x')).rateUcPerWholeUnit, 1_000_000);
    await assert.rejects(
      async () => oracle.rateFor('ETH', '2026-11-27T14:00:00.000Z'),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'dependency_unavailable');
        assert.equal(error.status, 503);
        return true;
      },
    );
  });

  test('a fractional or zero rate is refused', () => {
    // A float multiplied by an 18-decimal amount produces a credit that is wrong by a
    // cent with no way to trace why.
    for (const bad of [0, -1, 1.5]) { // money-guard:allow the fraction is the thing under test
      assert.throws(
        () => assertUsableRate({ rateUcPerWholeUnit: bad, rateSource: 'oracle:x', rateAt: 'now' }),
        (error: { code: string }) => error.code === 'dependency_unavailable',
      );
    }
    assert.throws(
      () => assertUsableRate({ rateUcPerWholeUnit: 1, rateSource: '', rateAt: 'now' }),
      /rate_source/,
    );
  });

  test('a USDG payout is exact, and an ETH payout floors', () => {
    const usdg = usdgRate('now');
    assert.equal(payoutBaseUnits(10_000_000, 6, usdg), '10000000');
    assert.equal(payoutBaseUnits(1, 6, usdg), '1');

    // $3,000 an ETH. $1.00 is 1/3000 ETH = 333333333333333.33… wei, floored.
    const eth = { rateUcPerWholeUnit: 3_000_000_000, rateSource: 'oracle:x', rateAt: 'now' };
    assert.equal(payoutBaseUnits(1_000_000, 18, eth), '333333333333333');
    // Floored rather than ceiled, so a payout can never send out more value than it
    // debited. Invariant I6: no value is created.
    assert.ok(BigInt('333333333333333') * 3_000_000_000n <= 1_000_000n * 10n ** 18n);
  });

  test('an amount that rounds to nothing on chain is refused, not sent', () => {
    // A transfer of zero would confirm, settle, and leave the user debited.
    const absurd = { rateUcPerWholeUnit: 1_000_000_000_000, rateSource: 'oracle:x', rateAt: 'now' };
    assert.throws(
      () => payoutBaseUnits(1, 0, absurd),
      (error: { code: string; details: { fields: Array<{ code: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.details.fields[0]?.code, 'below_minimum');
        return true;
      },
    );
  });
});

describe('the treasury key', () => {
  const good = {
    TREASURY_ADDRESS: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    TREASURY_SIGNER: 'kms://arn:aws:kms:eu-west-1:111122223333:key/abc',
  };

  test('a reference is accepted; every scheme in the list works', () => {
    for (const scheme of TREASURY_SIGNER_SCHEMES) {
      const config = readTreasuryConfig({ ...good, TREASURY_SIGNER: `${scheme}://somewhere/watt` });
      assert.equal(config.address, good.TREASURY_ADDRESS);
      assert.equal(config.signerRef, `${scheme}://somewhere/watt`);
    }
  });

  test('a forbidden variable being set at all is refused', () => {
    for (const name of FORBIDDEN_TREASURY_VARS) {
      assert.throws(
        () => readTreasuryConfig({ ...good, [name]: 'anything' }),
        (error: Error) => {
          assert.ok(error instanceof TreasuryKeyError);
          assert.match(error.message, new RegExp(name));
          assert.ok(!error.message.includes('anything'), 'the refusal does not log the value');
          return true;
        },
      );
    }
  });

  test('a value shaped like a private key is refused under any name', () => {
    // The likely mistake is a well-meant variable under a name nobody forbade, so the
    // check is on the shape of the value as well as the name.
    const key = `0x${'a1'.repeat(32)}`;
    for (const name of ['WATT_TREASURY_SIGNING_MATERIAL', 'MY_SIGNER_THING', 'WALLET_BACKUP']) {
      assert.throws(
        () => readTreasuryConfig({ ...good, [name]: key }),
        (error: Error) => {
          assert.ok(error instanceof TreasuryKeyError);
          assert.ok(!error.message.includes(key), 'and it does not echo the key it found');
          assert.match(error.message, /rotate/);
          return true;
        },
      );
    }
    // Without the prefix, too.
    assert.throws(
      () => readTreasuryConfig({ ...good, TREASURY_SIGNER_BACKUP: 'a1'.repeat(32) }),
      TreasuryKeyError,
    );
  });

  test('a mnemonic is refused', () => {
    assert.throws(
      () =>
        readTreasuryConfig({
          ...good,
          TREASURY_SIGNER_WORDS:
            'cabin broccoli silent giraffe anchor puzzle velvet marble candle thunder oyster ribbon',
        }),
      TreasuryKeyError,
    );
  });

  test('a TREASURY_SIGNER that is not a reference is treated as a key', () => {
    for (const value of ['a1'.repeat(32), 'http://signer.internal', 'somewhere', '/var/run/key']) {
      assert.throws(() => readTreasuryConfig({ ...good, TREASURY_SIGNER: value }), TreasuryKeyError);
    }
  });

  test('the address is required, public and lowercased', () => {
    assert.throws(() => readTreasuryConfig({ TREASURY_SIGNER: good.TREASURY_SIGNER }), /TREASURY_ADDRESS/);
    const config = readTreasuryConfig({
      ...good,
      TREASURY_ADDRESS: '0x4F3A9C1B2D5E6F7081920A3B4C5D6E7F8091A2C1',
    });
    assert.equal(config.address, good.TREASURY_ADDRESS);
  });

  test('the signer exposes an address and three operations, and no key', () => {
    const clock = testClock();
    const chain = new ChainStub({ clock });
    const treasury = chain.register(testWallet('treasury'));
    const signer = treasurySigner(chain, treasury.address.toUpperCase().replace('0X', '0x'));

    assert.equal(signer.address, treasury.address.toLowerCase());
    assert.deepEqual(
      Object.keys(signer).sort(),
      ['address', 'relayTransferWithAuthorization', 'sendTransfer', 'writeSeal'],
      'nothing on this object is key material',
    );
  });
});

describe('the reorg watch depth', () => {
  test('is deeper than the credit depth', () => {
    // A watch window at or below the credit depth would miss the only reorg that can
    // still hurt: everything shallower is caught before the credit lands, so a deposit
    // reversed out after it was credited is by definition deeper than twelve.
    assert.ok(
      REORG_WATCH_DEPTH > CONFIRMATION_DEPTH,
      'a watch no deeper than the credit depth watches for nothing',
    );
    // The exact figure is chosen in `watcher.ts`, not frozen by the spec, so it is noted
    // and not asserted.
    if (REORG_WATCH_DEPTH !== 64) {
      console.log(
        `note: REORG_WATCH_DEPTH is ${REORG_WATCH_DEPTH}, was 64 when src/chain/README.md was written`,
      );
    }
  });
});
