/**
 * A 5 by 7 bitmap font, so a generated image can state in its own pixels what it is.
 *
 * The placeholder provider's output must not be mistakable for a model result. A label
 * on the page can be cropped out of a screenshot; a label drawn into the image cannot.
 * A built-in font puts text into the pixels with no dependency and no network.
 *
 * Uppercase only, and unknown characters become a space. The text drawn is a fixed
 * label plus a customer's prompt, which is arbitrary input, so the renderer must not
 * fail on it. A missing glyph leaves a gap.
 *
 * Each glyph is seven rows of five columns, written as `#` and `.` on one line so that a
 * letter can be checked by reading it. The spaces between rows are for readability and
 * are stripped on load.
 */

const GLYPHS: Readonly<Record<string, string>> = {
  A: '.###. #...# #...# ##### #...# #...# #...#',
  B: '####. #...# #...# ####. #...# #...# ####.',
  C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '####. #...# #...# #...# #...# #...# ####.',
  E: '##### #.... #.... ####. #.... #.... #####',
  F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .###.',
  H: '#...# #...# #...# ##### #...# #...# #...#',
  I: '..#.. ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  J: '...## ....# ....# ....# #...# #...# .###.',
  K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#',
  L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #...# #...# #...# #...#',
  N: '#...# ##..# #.#.# #..## #...# #...# #...#',
  O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....',
  Q: '.###. #...# #...# #...# #.#.# #..#. .##.#',
  R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.###. #...# #.... .###. ....# #...# .###.',
  T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..',
  W: '#...# #...# #...# #...# #.#.# ##.## #...#',
  X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..',
  Z: '##### ....# ...#. ..#.. .#... #.... #####',
  '0': '.###. #...# #..## #.#.# ##..# #...# .###.',
  '1': '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '2': '.###. #...# ....# ...#. ..#.. .#... #####',
  '3': '##### ...#. ..#.. ...#. ....# #...# .###.',
  '4': '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '5': '##### #.... ####. ....# ....# #...# .###.',
  '6': '..##. .#... #.... ####. #...# #...# .###.',
  '7': '##### ....# ...#. ..#.. .#... .#... .#...',
  '8': '.###. #...# #...# .###. #...# #...# .###.',
  '9': '.###. #...# #...# .#### ....# ...#. .##..',
  ' ': '..... ..... ..... ..... ..... ..... .....',
  '.': '..... ..... ..... ..... ..... .##.. .##..',
  ',': '..... ..... ..... ..... .##.. .##.. .#...',
  ':': '..... .##.. .##.. ..... .##.. .##.. .....',
  '-': '..... ..... ..... ##### ..... ..... .....',
  '_': '..... ..... ..... ..... ..... ..... #####',
  '/': '....# ...#. ...#. ..#.. .#... .#... #....',
  '(': '..##. .#... #.... #.... #.... .#... ..##.',
  ')': '.##.. ...#. ....# ....# ....# ...#. .##..',
  "'": '..#.. ..#.. ..#.. ..... ..... ..... .....',
  '!': '..#.. ..#.. ..#.. ..#.. ..#.. ..... ..#..',
  '?': '.###. #...# ....# ...#. ..#.. ..... ..#..',
  '·': '..... ..... ..... .##.. .##.. ..... .....',
  '×': '..... #...# .#.#. ..#.. .#.#. #...# .....',
  '+': '..... ..#.. ..#.. ##### ..#.. ..#.. .....',
  $: '..#.. .#### #.#.. .###. ..#.# ####. ..#..',
};

export const GLYPH_WIDTH = 5;
export const GLYPH_HEIGHT = 7;

/** Column-major bit masks, built once: `rows[y] & (1 << x)`. */
const COMPILED = new Map<string, readonly number[]>();
for (const [character, art] of Object.entries(GLYPHS)) {
  const flat = art.replace(/ /g, '');
  if (flat.length !== GLYPH_WIDTH * GLYPH_HEIGHT) {
    // A typo in the table above is a programming error. Refusing at load is better than
    // drawing a glyph one column short.
    throw new Error(
      `font: glyph "${character}" has ${String(flat.length)} cells, expected ${String(GLYPH_WIDTH * GLYPH_HEIGHT)}`,
    );
  }
  const rows: number[] = [];
  for (let y = 0; y < GLYPH_HEIGHT; y += 1) {
    let bits = 0;
    for (let x = 0; x < GLYPH_WIDTH; x += 1) {
      if (flat[y * GLYPH_WIDTH + x] === '#') bits |= 1 << x;
    }
    rows.push(bits);
  }
  COMPILED.set(character, rows);
}

const BLANK = COMPILED.get(' ')!;

/**
 * The glyph for one character, never undefined.
 *
 * Lowercase folds to uppercase and a character with no glyph becomes a blank, because
 * the text includes a customer's prompt and the renderer must not throw on any input.
 */
export function glyphFor(character: string): readonly number[] {
  return COMPILED.get(character.toUpperCase()) ?? BLANK;
}

/** Whether a glyph exists, for the test that checks the label text is fully drawable. */
export function hasGlyph(character: string): boolean {
  return COMPILED.has(character.toUpperCase());
}
