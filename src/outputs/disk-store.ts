/**
 * An object store on a filesystem, for a deployment with a persistent volume.
 *
 * Why not a table. `MemoryObjectStore` loses every delivered file when the process
 * restarts, which on a platform that restarts on each deploy breaks a customer's link
 * at every release. A `bytea` column is not available: `spec/data-model.md` §11.3
 * freezes the schema at 29 tables and `schema.test.ts` asserts that count.
 *
 * Why not an external object store. It is the right answer eventually, but it needs a
 * vendor, an account and credentials. The `ObjectStore` port is three methods, so
 * adding one later is a new implementation and a one-line change in `wiring.ts`.
 *
 * What it assumes. A directory that survives a restart, such as a mounted volume.
 * Without one it still works and loses everything on deploy, which is no worse than
 * memory, so `wiring.ts` logs which store it selected rather than failing to boot.
 *
 * Keys are not trusted. Every key is built by this codebase as `outputs/<ulid>`, so a
 * traversal is not reachable today. The key is validated anyway, because that safety
 * is a property of the current callers rather than of this function, and a traversal
 * would read or delete an arbitrary file with the server's privileges.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

import type { ObjectStore } from './ports.ts';

/** Letters, digits, dot, dash, underscore and `/`. No `..`, no leading slash. */
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;

export class UnsafeObjectKey extends Error {
  constructor(key: string) {
    super(`object key is not a safe relative path: ${JSON.stringify(key.slice(0, 80))}`);
    this.name = 'UnsafeObjectKey';
  }
}

/**
 * The content type is stored in a sidecar file rather than alongside the bytes.
 *
 * A single file cannot carry both without a container format that every reader of the
 * directory would need to understand. With two files, `ls` shows what is stored and
 * `file` identifies it.
 */
const TYPE_SUFFIX = '.type';

export class DiskObjectStore implements ObjectStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  /** Resolves a key under the root, or throws. Never returns a path outside it. */
  #pathFor(key: string): string {
    if (!SAFE_KEY.test(key) || key.includes('..') || key.includes('//')) {
      throw new UnsafeObjectKey(key);
    }
    const full = resolve(join(this.#root, key));
    /* Defence in depth: the regex already forbids the shapes that escape the root, and
     * this catches anything it misses, including a symlinked root. */
    if (full !== this.#root && !full.startsWith(this.#root + sep)) throw new UnsafeObjectKey(key);
    return full;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const path = this.#pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    await writeFile(path + TYPE_SUFFIX, contentType, 'utf8');
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const path = this.#pathFor(key);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch {
      /* Missing is null, not an error. `readOutputFile` turns null into the error the
       * taxonomy specifies; a store that threw would turn a swept file into a 500. */
      return null;
    }
    let contentType = 'application/octet-stream';
    try {
      contentType = await readFile(path + TYPE_SUFFIX, 'utf8');
    } catch {
      /* The sidecar is gone but the bytes are not. `readOutputFile` prefers
       * `output.contentType`, so this octet-stream fallback is rarely served. */
    }
    return { bytes, contentType };
  }

  async delete(key: string): Promise<boolean> {
    const path = this.#pathFor(key);
    const existed = (await this.get(key)) !== null;
    await rm(path, { force: true });
    await rm(path + TYPE_SUFFIX, { force: true });
    return existed;
  }
}
