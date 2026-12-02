/**
 * A byte body arrives byte for byte, and a text body is still UTF-8.
 *
 * Both halves run over a real socket. `handle()` returns the string the route produced,
 * so it cannot show an encoding fault; `response.end` is where a string is encoded, and
 * only a socket reaches it.
 *
 * `response.end(string)` encodes UTF-8, so bytes carried in a string would leave with
 * every byte above 0x7F doubled. `Reply.bytes` carries a byte body instead.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createWattServer, type WattServer } from './http.ts';

/** Every byte value once, so a single assertion covers the whole range. */
const ALL_BYTES = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) ALL_BYTES[i] = i;

const PNG_STUB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xc0, 0x80, 0x01]);

describe('bodies over a real socket', () => {
  let server: WattServer;
  let base: string;

  before(async () => {
    server = createWattServer({
      log: () => undefined,
      routes: [
        {
          method: 'GET',
          pattern: '/png',
          handler: () => ({
            status: 200,
            bytes: PNG_STUB,
            headers: { 'content-type': 'image/png' },
          }),
        },
        {
          method: 'GET',
          pattern: '/every-byte',
          handler: () => ({
            status: 200,
            bytes: ALL_BYTES,
            headers: { 'content-type': 'application/octet-stream' },
          }),
        },
        {
          method: 'GET',
          /* `picture · square` is a real catalog name. U+00B7 is why text bodies must be
           * written as UTF-8 and not latin1. */
          pattern: '/json',
          handler: () => ({ status: 200, body: { what: 'picture · square', price: '€0,003' } }),
        },
        { method: 'GET', pattern: '/empty', handler: () => ({ status: 204 }) },
      ],
    });
    const port = await server.listen(0);
    base = `http://127.0.0.1:${String(port)}`;
  });

  after(async () => {
    await server.close();
  });

  test('a PNG header survives the socket unchanged', async () => {
    const response = await fetch(`${base}/png`);
    const got = new Uint8Array(await response.arrayBuffer());
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(got.byteLength, PNG_STUB.byteLength, 'the length changed, so bytes were re-encoded');
    assert.deepEqual([...got], [...PNG_STUB]);
  });

  test('every one of the 256 byte values round-trips', async () => {
    const got = new Uint8Array(await (await fetch(`${base}/every-byte`)).arrayBuffer());
    assert.equal(got.byteLength, 256);
    const wrong = [...got].map((value, index) => (value === index ? null : index)).filter((i) => i !== null);
    assert.deepEqual(wrong, [], 'these byte values did not survive');
  });

  test('content-length is the byte count, not the character count', async () => {
    const response = await fetch(`${base}/png`);
    await response.arrayBuffer();
    assert.equal(response.headers.get('content-length'), String(PNG_STUB.byteLength));
  });

  test('a JSON body with non-ASCII is still UTF-8', async () => {
    const response = await fetch(`${base}/json`);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await response.json(), { what: 'picture · square', price: '€0,003' });
  });

  test('an empty body is still empty, with no content type', async () => {
    const response = await fetch(`${base}/empty`);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('content-type'), null);
    assert.equal((await response.text()).length, 0);
  });
});
