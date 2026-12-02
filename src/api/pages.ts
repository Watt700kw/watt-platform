/**
 * The browser console, read from disk once at startup.
 *
 * The API answers every request with JSON, so a person opening the deployed URL would
 * otherwise see an error envelope. `web/index.html` drives the same endpoints from a
 * browser: the wallet is generated client-side, the signature is verified by
 * `POST /v1/auth/verify` like any other caller's, and the charge it makes is a real one.
 * The page holds no credential and no secret.
 *
 * The signing libraries are served from this repository's own `node_modules` rather than
 * from a CDN. A page that signs with a private key should not load that code from a third
 * party, and serving it here means the browser runs the same bytes the server does.
 *
 * They are found by scanning the two package directories, not by listing the files or
 * parsing imports: `secp256k1.js` alone reaches twenty-five files, and a directory scan
 * cannot miss one. A file served but never imported costs nothing on the wire, because
 * the browser fetches only what it asks for.
 *
 * Everything is read eagerly: a missing file is known at boot rather than on a request,
 * and no request ever reaches the filesystem.
 */

import { readFileSync, readdirSync } from 'node:fs';
import type { StaticPage } from './http.ts';

const NODE_MODULES = new URL('../../node_modules/', import.meta.url);

/**
 * The packages the page imports, served under `/vendor/` with their specifiers intact so
 * that one import-map prefix, `"@noble/": "/vendor/@noble/"`, resolves all of them and
 * nothing here rewrites a dependency's source.
 *
 * Both are pure JavaScript with no runtime dependency outside themselves, which is what
 * makes serving a whole directory reasonable. `pages.test.ts` walks the real import graph
 * and fails if it ever leaves these two packages.
 */
const VENDORED = ['@noble/curves', '@noble/hashes'] as const;

export type ConsoleAssets = {
  readonly pages: readonly StaticPage[];
  /** What could not be read. Non-empty means nothing is served. */
  readonly missing: readonly string[];
};

/**
 * The console, or nothing at all.
 *
 * A page served without the library it signs with fails in the browser with a blank
 * screen, which is worse than the JSON `404` it replaces. So either the page and its
 * libraries are all present, or none of it is served, and the caller logs which happened.
 */
export function consoleAssets(): ConsoleAssets {
  const pages: StaticPage[] = [];
  const missing: string[] = [];

  try {
    pages.push({
      path: '/',
      contentType: 'text/html; charset=utf-8',
      body: readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8'),
    });
  } catch {
    missing.push('web/index.html');
  }

  /* The public numbers page. It signs nothing and loads nothing from `/vendor/`; it is
   * here so that it is served from the origin whose API it reads. */
  try {
    pages.push({
      path: '/live',
      contentType: 'text/html; charset=utf-8',
      body: readFileSync(new URL('../../web/live.html', import.meta.url), 'utf8'),
    });
  } catch {
    missing.push('web/live.html');
  }

  for (const pkg of VENDORED) {
    const root = new URL(`${pkg}/`, NODE_MODULES);
    let found = 0;
    try {
      /* `src/` is skipped: it holds the TypeScript the dist files were built from, and
       * the page never imports it. */
      for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        const relative = `${entry.parentPath.slice(root.pathname.length - 1)}/${entry.name}`
          .replace(/^\/+/, '')
          .replace(/\/+/g, '/');
        if (relative.startsWith('src/')) continue;
        pages.push({
          path: `/vendor/${pkg}/${relative}`,
          contentType: 'text/javascript; charset=utf-8',
          body: readFileSync(new URL(relative, root), 'utf8'),
        });
        found += 1;
      }
    } catch {
      /* Falls through to the count check: an unreadable directory and an empty one are
       * the same failure from the page's point of view. */
    }
    if (found === 0) missing.push(`node_modules/${pkg}`);
  }

  return missing.length === 0 ? { pages, missing } : { pages: [], missing };
}
