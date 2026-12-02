/**
 * A provenance marker: proof that a file came out of this process's own renderer.
 *
 * The result gate refuses everything unless a screening vendor allows it, and
 * `src/safety/GATES.md` G-3 depends on that refusal: a deployment with no vendor
 * configured cannot deliver a generated image, clip or voice clip. The placeholder
 * provider does not weaken the gate. It runs no model: it draws a gradient and prints
 * fixed text, so the file contains no third-party content to screen. The marker lets
 * the result gate verify that about a specific set of bytes.
 *
 * A key is generated per process and never stored. The renderer HMACs the finished PNG
 * and appends the digest as a `tEXt` chunk. The gate strips that chunk, recomputes the
 * HMAC over the remainder, and compares in constant time. The hash covers the compressed
 * pixel stream, so the pixels cannot be swapped and the marker cannot be copied onto
 * another image.
 *
 * The marker does not screen anything. A real model provider's output has no valid
 * marker and is refused, so wiring a real provider still requires wiring a real vendor.
 * The key is process-local and ephemeral, so a marker cannot outlive the process that
 * made it or be reused as a credential.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { makeText, readChunks, readText, writeChunks } from './png.ts';

/** The `tEXt` keyword the digest lives under. 79 characters is the PNG keyword limit. */
export const MARKER_KEYWORD = 'watt-self-generated';

export type Marker = {
  /** Returns the PNG with its marker appended. */
  sign: (png: Uint8Array) => Uint8Array;
  /** True only for a file this same marker signed, pixels unchanged. */
  verify: (png: Uint8Array) => boolean;
};

export function createMarker(): Marker {
  const key = randomBytes(32);

  const digestOf = (chunks: ReturnType<typeof readChunks>): Buffer =>
    createHmac('sha256', key).update(Buffer.from(writeChunks(chunks))).digest();

  return {
    sign(png) {
      const chunks = readChunks(png).filter((part) => readText(part)?.keyword !== MARKER_KEYWORD);
      const digest = digestOf(chunks);
      /* Before IEND, which must stay last. A chunk after it is a malformed file. */
      const end = chunks[chunks.length - 1];
      if (end === undefined || end.type !== 'IEND') throw new Error('marker: the file does not end with IEND');
      return writeChunks([
        ...chunks.slice(0, -1),
        makeText(MARKER_KEYWORD, digest.toString('hex')),
        end,
      ]);
    },

    verify(png) {
      let chunks;
      try {
        chunks = readChunks(png);
      } catch {
        /* Not a PNG, or a damaged one. A parse failure is treated as a refusal rather
         * than escaping as a 500. */
        return false;
      }
      const marked = chunks.filter((part) => readText(part)?.keyword === MARKER_KEYWORD);
      if (marked.length !== 1) return false;
      const claimed = Buffer.from(readText(marked[0]!)!.text, 'hex');
      if (claimed.byteLength !== 32) return false;
      const expected = digestOf(chunks.filter((part) => readText(part)?.keyword !== MARKER_KEYWORD));
      return timingSafeEqual(claimed, expected);
    },
  };
}
