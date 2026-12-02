/**
 * A minimal PNG encoder: 8-bit RGB, no interlacing, optional `tEXt` metadata.
 *
 * Written rather than installed because only the placeholder provider produces an image,
 * and a dependency on the delivery path has to be trusted, pinned and audited. Deflate
 * comes from `node:zlib`.
 *
 * The `tEXt` chunks carry the same statement the image shows in its pixels, so a file
 * separated from the page it was downloaded from still says what it is.
 *
 * Scope: RGB only, 8 bits per channel, filter type 0 on every scanline. No palette, no
 * alpha, no gamma, no interlace.
 */

import { deflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The standard CRC-32 table, built once rather than written out. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = -1;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** One PNG chunk: length, type, data, CRC over type and data. */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.byteLength, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([head, typed, crc]);
}

/**
 * A `tEXt` chunk: keyword, a NUL, then the text, both Latin-1 by the specification.
 *
 * Characters outside Latin-1 are dropped rather than mangled. A prompt can hold
 * anything, and a chunk whose bytes do not match its declared encoding is a corrupt
 * file.
 */
function textChunk(keyword: string, text: string): Buffer {
  const latin1 = (value: string): Buffer =>
    Buffer.from(
      [...value].filter((character) => character.codePointAt(0)! <= 0xff).join(''),
      'latin1',
    );
  return chunk('tEXt', Buffer.concat([latin1(keyword.slice(0, 79)), Buffer.from([0]), latin1(text)]));
}

export type PngImage = {
  readonly width: number;
  readonly height: number;
  /** `width * height * 3` bytes, red, green, blue, row by row from the top. */
  readonly rgb: Uint8Array;
  /** `tEXt` chunks, written in iteration order before the pixels. */
  readonly text?: Readonly<Record<string, string>>;
};

export function encodePng(image: PngImage): Uint8Array {
  const { width, height, rgb } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`png: ${String(width)} by ${String(height)} is not a size`);
  }
  const expected = width * height * 3;
  if (rgb.byteLength !== expected) {
    throw new Error(`png: expected ${String(expected)} bytes of pixels, got ${String(rgb.byteLength)}`);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type 2: truecolour RGB
  header[10] = 0; // deflate, the only defined compression
  header[11] = 0; // adaptive filtering, the only defined method
  header[12] = 0; // no interlace

  /* Each scanline is prefixed with its filter type. Type 0 stores the bytes unfiltered,
   * which costs some compression and keeps the encoder simple. The images are smooth
   * gradients, which deflate handles well regardless. */
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const parts = [SIGNATURE, chunk('IHDR', header)];
  for (const [keyword, text] of Object.entries(image.text ?? {})) {
    parts.push(textChunk(keyword, text));
  }
  parts.push(chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/* ------------------------------------------------------------------ reading chunks */

export type PngChunk = { readonly type: string; readonly data: Buffer };

/**
 * Walks a PNG's chunks, and refuses anything that is not a PNG.
 *
 * It exists so that the provenance marker can be removed and the remainder re-hashed,
 * which is how a signature stored inside the file is verified. Nothing here decodes
 * pixels: the marker covers the compressed stream.
 */
export function readChunks(png: Uint8Array): readonly PngChunk[] {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.byteLength < SIGNATURE.byteLength || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('png: not a PNG');
  }
  const chunks: PngChunk[] = [];
  let at = SIGNATURE.byteLength;
  while (at + 12 <= bytes.byteLength) {
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > bytes.byteLength) throw new Error('png: chunk runs past the end of the file');
    const type = bytes.subarray(at + 4, at + 8).toString('latin1');
    chunks.push({ type, data: bytes.subarray(at + 8, at + 8 + length) });
    at = end;
    if (type === 'IEND') break;
  }
  if (at !== bytes.byteLength) throw new Error('png: trailing bytes after IEND');
  return chunks;
}

/** Rebuilds a file from chunks, recomputing every CRC. The inverse of `readChunks`. */
export function writeChunks(chunks: readonly PngChunk[]): Uint8Array {
  return Buffer.concat([SIGNATURE, ...chunks.map((part) => chunk(part.type, part.data))]);
}

/** A `tEXt` chunk's keyword and text, or null when the chunk is not one. */
export function readText(part: PngChunk): { keyword: string; text: string } | null {
  if (part.type !== 'tEXt') return null;
  const split = part.data.indexOf(0);
  if (split < 0) return null;
  return {
    keyword: part.data.subarray(0, split).toString('latin1'),
    text: part.data.subarray(split + 1).toString('latin1'),
  };
}

/** A `tEXt` chunk as bytes, for inserting into a file that is already encoded. */
export function makeText(keyword: string, text: string): PngChunk {
  return { type: 'tEXt', data: Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')]) };
}
