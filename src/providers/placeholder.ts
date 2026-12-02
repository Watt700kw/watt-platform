/**
 * A model provider that generates an image locally, clearly labelled as a placeholder.
 *
 * It lets the whole output path (pay, generate, screen, store, deliver, receipt) run end
 * to end on a deployment with no model vendor, with no network and no cost.
 *
 * Its output must not be mistaken for a model result, and three things prevent that:
 *
 *   1. The image says so in its own pixels: `PLACEHOLDER` across the top, `NOT A MODEL
 *      OUTPUT` under it, and the prompt below that, so it is clear which request it
 *      answered. A label in the pixels travels with the file.
 *   2. The PNG carries the same statement in `tEXt` metadata.
 *   3. It draws a geometric field, not a photograph.
 *
 * It reports `providerCostUc: 0`, because nothing was bought, so margin figures are not
 * distorted by an invented cost.
 *
 * It is not a model. Replacing it with a real one means replacing this file and one line
 * in `wiring.ts`. It generates images only. For a clip or a voice model it fails rather
 * than delivering a file of the wrong kind.
 *
 * Output is deterministic: the same output id, prompt and model always produce
 * byte-identical pixels, so a delivered file can be reproduced from its receipt.
 */

import { createHash } from 'node:crypto';

import { encodePng } from './png.ts';
import { GLYPH_HEIGHT, GLYPH_WIDTH, glyphFor } from './font.ts';
import type { Marker } from './marker.ts';
import type {
  GenerationRequest,
  GenerationResult,
  ModelProvider,
} from '../outputs/ports.ts';

export const PLACEHOLDER_SLUG = 'placeholder';

/** The two lines that must appear on every image this produces. */
export const LABEL_TOP = 'PLACEHOLDER';
export const LABEL_UNDER = 'NOT A MODEL OUTPUT';

/** Used when a model's `whatYouGet` names no size. */
const FALLBACK_SIZE = { width: 1024, height: 1024 } as const;

/** An upper bound, so a mis-seeded catalog row cannot ask for a gigabyte of pixels. */
const MAX_EDGE = 2048;

/**
 * The pixel size, read from the catalog's plain-language description.
 *
 * `whatYouGet` is the string the price table shows, such as "one image, 1344 x 768", and
 * it is the only place the catalog states a size. A separate map from slug to size here
 * could disagree with the catalog.
 */
export function sizeFor(whatYouGet: string): { width: number; height: number } {
  const match = /(\d{2,5})\s*[x×]\s*(\d{2,5})/i.exec(whatYouGet);
  if (match === null) return FALLBACK_SIZE;
  const width = Number.parseInt(match[1]!, 10);
  const height = Number.parseInt(match[2]!, 10);
  if (width <= 0 || height <= 0 || width > MAX_EDGE || height > MAX_EDGE) return FALLBACK_SIZE;
  return { width, height };
}

/** 32 deterministic bytes from everything that identifies this generation. */
function seedOf(request: GenerationRequest): Buffer {
  return createHash('sha256')
    .update(
      JSON.stringify([
        request.outputId,
        request.model.slug,
        request.prompt,
        request.unitCount,
        /* Sorted, so two orderings of the same params produce the same image. */
        Object.entries(request.params)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => [key, JSON.stringify(value) ?? 'null']),
      ]),
    )
    .digest();
}

type Rgb = readonly [number, number, number];

/**
 * Rounds a colour channel or a pixel coordinate to a whole number.
 *
 * Every rounding in this file goes through here. The money guard bans `Math.round`
 * across the repository (`spec/ledger.md` §3: money floors to charge, ceils to credit
 * and never rounds), so the one use that is not money is confined to this function. The
 * only values passed are channels in `[0, 255]` and pixel offsets, and
 * `placeholder.test.ts` asserts that the module computes no money.
 */
const px = (value: number): number => Math.round(value); // money-guard:allow a colour channel and a pixel offset are not money, see above

/** Reads a hue from the seed and returns two colours far enough apart to read as a field. */
function palette(seed: Buffer): { from: Rgb; to: Rgb; ink: Rgb } {
  const hue = (seed[0]! / 255) * 360;
  const spin = (degrees: number): Rgb => {
    const h = ((hue + degrees) % 360) / 60;
    const sector = Math.floor(h) % 6;
    const f = h - Math.floor(h);
    const q = px(255 * (1 - f));
    const t = px(255 * f);
    const table: readonly Rgb[] = [
      [255, t, 0],
      [q, 255, 0],
      [0, 255, t],
      [0, q, 255],
      [t, 0, 255],
      [255, 0, q],
    ];
    return table[sector]!;
  };
  const mix = (colour: Rgb, towards: Rgb, amount: number): Rgb => [
    px(colour[0] + (towards[0] - colour[0]) * amount),
    px(colour[1] + (towards[1] - colour[1]) * amount),
    px(colour[2] + (towards[2] - colour[2]) * amount),
  ];
  const dark: Rgb = [11, 12, 14];
  return {
    from: mix(spin(0), dark, 0.72),
    to: mix(spin(55), dark, 0.88),
    ink: [233, 235, 238],
  };
}

/** Draws `text` with its top-left at (x, y), each font pixel scaled to `scale` square. */
function drawText(
  rgb: Uint8Array,
  width: number,
  height: number,
  text: string,
  x: number,
  y: number,
  scale: number,
  ink: Rgb,
): void {
  let penX = x;
  for (const character of text) {
    const glyph = glyphFor(character);
    for (let gy = 0; gy < GLYPH_HEIGHT; gy += 1) {
      const bits = glyph[gy]!;
      for (let gx = 0; gx < GLYPH_WIDTH; gx += 1) {
        if ((bits & (1 << gx)) === 0) continue;
        for (let sy = 0; sy < scale; sy += 1) {
          const py = y + gy * scale + sy;
          if (py < 0 || py >= height) continue;
          for (let sx = 0; sx < scale; sx += 1) {
            const px = penX + gx * scale + sx;
            if (px < 0 || px >= width) continue;
            const at = (py * width + px) * 3;
            rgb[at] = ink[0];
            rgb[at + 1] = ink[1];
            rgb[at + 2] = ink[2];
          }
        }
      }
    }
    penX += (GLYPH_WIDTH + 1) * scale;
  }
}

function textWidth(text: string, scale: number): number {
  return text.length * (GLYPH_WIDTH + 1) * scale - scale;
}

/**
 * The pixels, before they are encoded.
 *
 * Separate from `renderPlaceholder` so that a test can assert the label is drawn into
 * the image, not only declared in metadata, without needing a PNG decoder.
 */
export function renderPixels(request: GenerationRequest): {
  rgb: Uint8Array;
  width: number;
  height: number;
} {
  const { width, height } = sizeFor(request.model.whatYouGet);
  const seed = seedOf(request);
  const { from, to, ink } = palette(seed);
  const rgb = new Uint8Array(width * height * 3);

  /* A diagonal gradient with a low-frequency ripple whose period comes from the seed. It
   * carries no information. It makes the file look deliberately synthetic. */
  const period = 6 + (seed[1]! % 11);
  const tilt = (seed[2]! % 7) - 3;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const along = (x / width + y / height) / 2;
      const ripple = Math.sin((x / width) * period * Math.PI + (y / height) * tilt) * 0.06;
      const amount = Math.min(1, Math.max(0, along + ripple));
      const at = (y * width + x) * 3;
      rgb[at] = px(from[0] + (to[0] - from[0]) * amount);
      rgb[at + 1] = px(from[1] + (to[1] - from[1]) * amount);
      rgb[at + 2] = px(from[2] + (to[2] - from[2]) * amount);
    }
  }

  /* The label block, centred. The scales are derived from the width, so the text reads
   * the same at 768 pixels and at 1344. */
  const unit = Math.max(2, Math.floor(width / 150));
  const lines: ReadonlyArray<{ text: string; scale: number }> = [
    { text: LABEL_TOP, scale: unit * 2 },
    { text: LABEL_UNDER, scale: unit },
    { text: '', scale: unit },
    { text: promptLine(request.prompt, Math.floor(width / ((GLYPH_WIDTH + 1) * unit))), scale: unit },
    { text: request.model.slug.toUpperCase(), scale: Math.max(1, Math.floor(unit / 2)) },
    { text: request.outputId.toUpperCase(), scale: Math.max(1, Math.floor(unit / 2)) },
  ];
  /* The gap belongs between lines, not after the last one. Counting a trailing gap would
   * push the block above centre by half a gap. */
  const gapAfter = (scale: number): number => scale * 3;
  const blockHeight = lines.reduce(
    (total, line, index) =>
      total + GLYPH_HEIGHT * line.scale + (index === lines.length - 1 ? 0 : gapAfter(line.scale)),
    0,
  );
  let cursorY = px((height - blockHeight) / 2);
  for (const line of lines) {
    if (line.text !== '') {
      drawText(
        rgb,
        width,
        height,
        line.text,
        px((width - textWidth(line.text, line.scale)) / 2),
        cursorY,
        line.scale,
        ink,
      );
    }
    cursorY += GLYPH_HEIGHT * line.scale + gapAfter(line.scale);
  }

  return { rgb, width, height };
}

/** The image as an encoded PNG, with the same statement repeated in its metadata. */
export function renderPlaceholder(request: GenerationRequest): {
  bytes: Uint8Array;
  width: number;
  height: number;
} {
  const { rgb, width, height } = renderPixels(request);
  const bytes = encodePng({
    width,
    height,
    rgb,
    text: {
      /* `Comment` and `Software` are the two keywords every exif reader shows. The
       * statement is first so a truncated view still carries it. */
      Comment: `${LABEL_TOP}: ${LABEL_UNDER}. Generated locally by WATT with no model and no provider cost.`,
      Software: 'WATT placeholder provider',
      Description: `prompt: ${request.prompt}`,
      Source: `output ${request.outputId}, model ${request.model.slug}`,
    },
  });
  return { bytes, width, height };
}

/** The prompt, folded to the font and cut to what fits on one line. */
function promptLine(prompt: string, columns: number): string {
  const folded = prompt.replace(/\s+/g, ' ').trim().toUpperCase();
  const room = Math.max(8, columns - 2);
  const shown = folded.length <= room ? folded : `${folded.slice(0, room - 3)}...`;
  return shown === '' ? '(NO PROMPT)' : shown;
}

/**
 * The provider.
 *
 * It never throws `ProviderUnreachable`, since nothing is remote. A model kind it cannot
 * produce resolves as `failed`, which is a 502 and a full refund.
 */
export function placeholderProvider(options: { readonly marker?: Marker } = {}): ModelProvider {
  return {
    slug: PLACEHOLDER_SLUG,
    generate: async (request: GenerationRequest): Promise<GenerationResult> => {
      if (request.model.kind !== 'image') {
        return {
          kind: 'failed',
          reason:
            `the placeholder provider generates images only, and ${request.model.slug} is a ` +
            `${request.model.kind}. A clip or a voice file needs a real provider; delivering a ` +
            `PNG under an MP4 content type would be a worse answer than this one.`,
          providerRequestId: null,
          providerCostUc: 0,
        };
      }

      const rendered = renderPlaceholder(request);
      /* Signed so the result gate can tell these bytes from a model's. The gate refuses
       * anything unmarked, so a real provider cannot deliver without a real screening
       * vendor. See `marker.ts`. */
      const bytes = options.marker === undefined ? rendered.bytes : options.marker.sign(rendered.bytes);
      return {
        kind: 'ready',
        artefact: {
          bytes,
          /* The model's declared type. If a catalog row declared something other than
           * image/png for an image, the catalog's own validation should catch it. */
          contentType: request.model.outputContentType,
          width: rendered.width,
          height: rendered.height,
          durationMs: null,
          sampledFrames: null,
        },
        /* Deterministic, and recognisably not a vendor's id. */
        providerRequestId: `placeholder:${request.outputId}`,
        providerCostUc: 0,
      };
    },
  };
}
