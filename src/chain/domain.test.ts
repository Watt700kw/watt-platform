/**
 * The EIP-712 domain name a wallet signs over is the token's name, not its symbol.
 *
 * No test catches this mistake by accident. The server builds the typed data, the
 * wallet signs it, and the server verifies the signature by recomputing the digest from
 * the same object, so a wrong domain name agrees with itself at every step here and
 * reverts with `InvalidSignature` only when a relayer puts it on chain.
 *
 * USDG's symbol is `USDG`; its EIP-712 domain name is `Global Dollar`. That was
 * established against the deployed contract at
 * `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` on Robinhood Chain (chain id 4663,
 * `eth_chainId` → `0x1237`) by reproducing its own `DOMAIN_SEPARATOR()`.
 *
 * These assertions concern a fact outside this repository. They cannot prove it; they
 * pin it, so that changing it has to be deliberate.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ChainStub, testWallet, USDG_DOMAIN_NAME } from '#harness/chain';
import { CHAIN_ID } from './constants.ts';

const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';

const AUTH = {
  from: `0x${'11'.repeat(20)}`,
  to: `0x${'22'.repeat(20)}`,
  value: '1000000',
  validAfter: 0,
  validBefore: 2_000_000_000,
  nonce: `0x${'33'.repeat(32)}`,
};

describe('the USDG EIP-712 domain', () => {
  test('is the token name, and is not the symbol', () => {
    assert.equal(USDG_DOMAIN_NAME, 'Global Dollar');
    assert.notEqual(
      USDG_DOMAIN_NAME,
      'USDG',
      'the symbol was used as the domain name, which reverts on chain and passes every test',
    );
  });

  test('is what the authorization a wallet is handed carries', () => {
    const chain = new ChainStub();
    const typed = chain.authorizationTypedData(AUTH, TOKEN, USDG_DOMAIN_NAME);
    assert.equal(typed.domain['name'], 'Global Dollar');
    assert.equal(typed.domain['version'], '1');
    assert.equal(typed.domain['verifyingContract'], TOKEN);
    assert.equal(typed.domain['chainId'], CHAIN_ID);
  });

  test('changing it changes the digest, which is why it cannot be guessed', () => {
    /* Two domain names produce two different signatures over the same authorization,
     * and the contract accepts only one of them. */
    const chain = new ChainStub();
    const wallet = chain.register(testWallet('domain'));
    const right = chain.sign(wallet, chain.authorizationTypedData(AUTH, TOKEN, 'Global Dollar'));
    const wrong = chain.sign(wallet, chain.authorizationTypedData(AUTH, TOKEN, 'USDG'));
    assert.notEqual(right, wrong);
  });

  test('the default is the correct one, so a caller that forgets is still right', () => {
    const chain = new ChainStub();
    assert.equal(chain.authorizationTypedData(AUTH, TOKEN).domain['name'], 'Global Dollar');
  });
});
