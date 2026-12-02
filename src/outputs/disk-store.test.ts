/**
 * The disk store keeps bytes, returns exactly what it was given, and refuses to touch
 * a file outside its own directory.
 *
 * Every key this store receives is built by this codebase as `outputs/<ulid>`, so none
 * can escape today. That is a property of the current callers, not of this class, and
 * a traversal would read or delete an arbitrary file with the server's privileges, so
 * the traversal cases are tested directly.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DiskObjectStore, UnsafeObjectKey } from './disk-store.ts';

describe('DiskObjectStore', () => {
  let root: string;
  let outside: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'watt-store-'));
    outside = mkdtempSync(join(tmpdir(), 'watt-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'the treasury key, obviously not');
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test('round-trips bytes and content type unchanged', async () => {
    const store = new DiskObjectStore(root);
    /* Every byte value, so that a layer that re-encodes bytes above 0x7F is caught. */
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) bytes[i] = i;

    await store.put('outputs/out_01ABC', bytes, 'image/png');
    const got = await store.get('outputs/out_01ABC');

    assert.ok(got !== null);
    assert.equal(got.contentType, 'image/png');
    assert.deepEqual([...got.bytes], [...bytes]);
  });

  test('a key that was never written reads as null, not as an error', async () => {
    assert.equal(await new DiskObjectStore(root).get('outputs/never'), null);
  });

  test('delete reports whether anything was there, and deleting twice is not an error', async () => {
    const store = new DiskObjectStore(root);
    await store.put('outputs/out_gone', new Uint8Array([1, 2, 3]), 'image/png');
    assert.equal(await store.delete('outputs/out_gone'), true);
    assert.equal(await store.delete('outputs/out_gone'), false);
    assert.equal(await store.get('outputs/out_gone'), null);
  });

  test('delete leaves no sidecar behind', async () => {
    const store = new DiskObjectStore(root);
    await store.put('outputs/out_tidy', new Uint8Array([7]), 'image/png');
    await store.delete('outputs/out_tidy');
    const left = readdirSync(join(root, 'outputs')).filter((name) => name.startsWith('out_tidy'));
    assert.deepEqual(left, [], 'the content-type sidecar outlived the object');
  });

  test('a new store over the same directory sees what the previous one wrote', async () => {
    // The bytes outlive the process that wrote them.
    await new DiskObjectStore(root).put('outputs/out_survives', new Uint8Array([9, 9]), 'image/png');
    const next = await new DiskObjectStore(root).get('outputs/out_survives');
    assert.deepEqual([...(next?.bytes ?? [])], [9, 9]);
  });

  describe('refuses a key that would leave the directory', () => {
    const escapes = [
      '../secret.txt',
      'outputs/../../secret.txt',
      '/etc/passwd',
      'outputs//../../etc/passwd',
      '..',
      './../x',
      'outputs/\u0000evil',
      '',
    ];

    for (const key of escapes) {
      test(JSON.stringify(key), async () => {
        const store = new DiskObjectStore(root);
        await assert.rejects(() => store.get(key), UnsafeObjectKey);
        await assert.rejects(() => store.put(key, new Uint8Array([1]), 'text/plain'), UnsafeObjectKey);
        await assert.rejects(() => store.delete(key), UnsafeObjectKey);
      });
    }

    test('the file outside the directory is left in place', () => {
      assert.ok(existsSync(join(outside, 'secret.txt')), 'a traversal reached outside the root');
    });
  });
});
