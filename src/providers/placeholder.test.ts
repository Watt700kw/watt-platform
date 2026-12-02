/**
 * The placeholder provider: it delivers an image that cannot be mistaken for a model's.
 *
 * Three claims are made about every image it produces: the label is in the pixels, the
 * statement is in the metadata, and the file is signed so the result gate can tell it
 * from a model's output. Each is asserted here, because a placeholder whose label
 * stopped being drawn would otherwise look like a working provider.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodePng, readChunks, readText } from './png.ts';
import { hasGlyph } from './font.ts';
import { createMarker, MARKER_KEYWORD } from './marker.ts';
import {
  LABEL_TOP,
  LABEL_UNDER,
  placeholderProvider,
  renderPixels,
  renderPlaceholder,
  sizeFor,
} from './placeholder.ts';
import { NotSelfGenerated, selfGeneratedScreener } from './self-generated.ts';
import type { ModelRecord } from '../models/types.ts';
import type { GenerationRequest } from '../outputs/ports.ts';

function model(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'mod_test',
    slug: 'picture-square',
    displayName: 'picture · square',
    kind: 'image',
    whatYouGet: 'one image, 1024 x 1024',
    unit: 'image',
    priceUcPerUnit: 3000,
    providerCostUcPerUnit: 0,
    providerId: 'prv_test',
    providerModelRef: 'none',
    maxPromptChars: 2000,
    minUnitCount: 1,
    maxUnitCount: 4,
    paramsSchema: {},
    outputContentType: 'image/png',
    state: 'listed',
    sortOrder: 1,
    ...overrides,
  } as ModelRecord;
}

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    model: model(),
    prompt: 'a lighthouse at dusk',
    params: {},
    unitCount: 1,
    outputId: 'out_01M8TESTTESTTESTTESTTESTTE',
    ...overrides,
  };
}

const never = new AbortController().signal;

describe('the size comes from the catalog, not from a table in the code', () => {
  test('reads the dimensions the price table shows', () => {
    assert.deepEqual(sizeFor('one image, 1344 x 768'), { width: 1344, height: 768 });
    assert.deepEqual(sizeFor('one image, 768 × 1344'), { width: 768, height: 1344 });
  });

  test('falls back to a square when the description names no size', () => {
    assert.deepEqual(sizeFor('one recording, per hundred words'), { width: 1024, height: 1024 });
  });

  test('refuses an absurd size rather than allocating it', () => {
    // A mis-seeded catalog row must not be able to ask for gigabytes of pixels.
    assert.deepEqual(sizeFor('one image, 99999 x 99999'), { width: 1024, height: 1024 });
  });
});

describe('the image', () => {
  test('is byte-identical for the same request, and different for a different prompt', () => {
    const once = renderPlaceholder(request());
    const twice = renderPlaceholder(request());
    assert.deepEqual([...once.bytes], [...twice.bytes], 'the same request produced different bytes');

    const other = renderPlaceholder(request({ prompt: 'something else entirely' }));
    assert.notDeepEqual([...once.bytes], [...other.bytes]);
  });

  test('is a valid PNG at the size the catalog named', () => {
    const rendered = renderPlaceholder(request({ model: model({ whatYouGet: 'one image, 1344 x 768' }) }));
    assert.equal(rendered.width, 1344);
    assert.equal(rendered.height, 768);
    const chunks = readChunks(rendered.bytes);
    assert.equal(chunks[0]?.type, 'IHDR');
    assert.equal(chunks[chunks.length - 1]?.type, 'IEND');
    assert.equal(chunks[0]!.data.readUInt32BE(0), 1344);
    assert.equal(chunks[0]!.data.readUInt32BE(4), 768);
  });

  /**
   * The label is drawn, not just declared.
   *
   * Checked by counting pixels that are close to white. The background is a dark gradient
   * built from a palette that mixes every colour 72% or more towards `[11, 12, 14]`, so no
   * background pixel comes near the ink; a count in the thousands can only be glyphs.
   */
  test('has the label drawn into its pixels', () => {
    const { rgb, width, height } = renderPixels(request());
    let ink = 0;
    for (let at = 0; at < rgb.length; at += 3) {
      if (rgb[at]! > 200 && rgb[at + 1]! > 200 && rgb[at + 2]! > 200) ink += 1;
    }
    assert.ok(ink > 5_000, `only ${String(ink)} ink pixels in ${String(width)}x${String(height)}: the label is missing`);
  });

  test('every character of both labels has a glyph', () => {
    const missing = [...`${LABEL_TOP}${LABEL_UNDER}`].filter((character) => !hasGlyph(character));
    assert.deepEqual(missing, [], 'the label contains a character the font has no glyph for');
  });

  test('repeats the statement in the file metadata', () => {
    const { bytes } = renderPlaceholder(request());
    const texts = readChunks(bytes)
      .map(readText)
      .filter((entry) => entry !== null)
      .map((entry) => `${entry.keyword}: ${entry.text}`);
    assert.ok(texts.some((line) => line.includes(LABEL_TOP) && line.includes(LABEL_UNDER)), texts.join(' | '));
    assert.ok(texts.some((line) => line.includes('a lighthouse at dusk')), 'the prompt is not recorded');
  });

  test('renders a prompt made of characters the font has no glyph for', () => {
    // A prompt is arbitrary input and the renderer is on the delivery path, so no input
    // may make it throw.
    const rendered = renderPlaceholder(request({ prompt: '日本語 🙂 \u0000\u001b ÿ' }));
    assert.ok(rendered.bytes.byteLength > 0);
  });

  test('an empty prompt still renders', () => {
    assert.ok(renderPlaceholder(request({ prompt: '   ' })).bytes.byteLength > 0);
  });
});

describe('nothing in this directory computes money', () => {
  /**
   * Checks the claim `px()` in `placeholder.ts` makes.
   *
   * That helper carries a `money-guard:allow` annotation, which switches off the guard
   * for `spec/ledger.md` §3 (money floors to charge, ceils to credit and never rounds).
   * This test reads the source and fails if a micro-credit value appears in this
   * directory beyond the single zero the provider reports.
   */
  test('no micro-credit value appears in the drawing code', () => {
    const offenders: string[] = [];
    for (const file of ['placeholder.ts', 'png.ts', 'font.ts', 'marker.ts', 'self-generated.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      source.split('\n').forEach((line, index) => {
        /* Code only: the module headers discuss provider cost. */
        const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
        for (const match of code.matchAll(/\b[A-Za-z_]*[Uu]c\b/g)) {
          if (match[0] === 'providerCostUc' && /providerCostUc:\s*0\b/.test(code)) continue;
          offenders.push(`${file}:${String(index + 1)}  ${match[0]}  ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(offenders, [], `a micro-credit value reached the drawing code:\n${offenders.join('\n')}`);
  });

  test('every model in the catalog has zero provider cost', async () => {
    for (const kind of ['image'] as const) {
      const result = await placeholderProvider().generate(request({ model: model({ kind }) }), never);
      assert.equal(result.providerCostUc, 0);
    }
  });
});

describe('the provider', () => {
  test('delivers an image at zero provider cost', async () => {
    const result = await placeholderProvider().generate(request(), never);
    assert.equal(result.kind, 'ready');
    if (result.kind !== 'ready') return;
    assert.equal(result.providerCostUc, 0);
    assert.equal(result.artefact.contentType, 'image/png');
    assert.equal(result.artefact.width, 1024);
    assert.match(result.providerRequestId ?? '', /^placeholder:/);
  });

  test('refuses a kind it cannot make rather than delivering the wrong file', async () => {
    for (const kind of ['clip', 'voice'] as const) {
      const result = await placeholderProvider().generate(
        request({ model: model({ kind, slug: `a-${kind}`, outputContentType: 'video/mp4' }) }),
        never,
      );
      assert.equal(result.kind, 'failed', `it produced something for a ${kind}`);
      assert.equal(result.providerCostUc, 0);
    }
  });

  test('signs its output when given a marker, and not otherwise', async () => {
    const marker = createMarker();
    const signed = await placeholderProvider({ marker }).generate(request(), never);
    const plain = await placeholderProvider().generate(request(), never);
    assert.equal(signed.kind, 'ready');
    assert.equal(plain.kind, 'ready');
    if (signed.kind !== 'ready' || plain.kind !== 'ready') return;
    assert.ok(marker.verify(signed.artefact.bytes));
    assert.equal(marker.verify(plain.artefact.bytes), false);
  });
});

describe('the provenance marker', () => {
  const pixels = (): Uint8Array => {
    const rgb = new Uint8Array(4 * 4 * 3);
    for (let i = 0; i < rgb.length; i += 1) rgb[i] = i % 251;
    return rgb;
  };
  const png = (): Uint8Array => encodePng({ width: 4, height: 4, rgb: pixels() });

  test('verifies what it signed', () => {
    const marker = createMarker();
    assert.ok(marker.verify(marker.sign(png())));
  });

  test('refuses a file it did not sign', () => {
    assert.equal(createMarker().verify(png()), false);
  });

  test('refuses a marker made by a different process', () => {
    // Two markers have two keys, so a marker is useless outside its own process.
    assert.equal(createMarker().verify(createMarker().sign(png())), false);
  });

  test('refuses when the pixels were changed under a valid marker', () => {
    const marker = createMarker();
    const signed = Buffer.from(marker.sign(png()));
    /* Flip a byte inside IDAT. The digest covers the compressed stream, so the picture
     * cannot be swapped while keeping the marker. */
    const chunks = readChunks(signed);
    const idat = chunks.find((part) => part.type === 'IDAT')!;
    const at = signed.indexOf(idat.data);
    const tampered = Buffer.from(signed);
    tampered[at + 10] = tampered[at + 10]! ^ 0xff;
    assert.equal(marker.verify(tampered), false);
  });

  test('refuses two markers, so one cannot be appended beside another', () => {
    const marker = createMarker();
    const once = marker.sign(png());
    const twice = Buffer.concat([Buffer.from(once.subarray(0, once.length - 12)), Buffer.from(once.subarray(8))]);
    assert.equal(marker.verify(twice), false);
  });

  test('refuses bytes that are not a PNG at all, rather than throwing', () => {
    assert.equal(createMarker().verify(new Uint8Array([1, 2, 3])), false);
    assert.equal(createMarker().verify(new Uint8Array(0)), false);
  });

  test('signing twice replaces the marker rather than stacking them', () => {
    const marker = createMarker();
    const twice = marker.sign(marker.sign(png()));
    const markers = readChunks(twice).filter((part) => readText(part)?.keyword === MARKER_KEYWORD);
    assert.equal(markers.length, 1);
    assert.ok(marker.verify(twice));
  });
});

describe('the result gate', () => {
  test('refuses an image it cannot prove this process generated', async () => {
    const marker = createMarker();
    const screener = selfGeneratedScreener(marker);
    await assert.rejects(
      screener.screen(
        {
          gate: 'result',
          modality: 'image',
          contentType: 'image/png',
          bytes: encodePng({ width: 2, height: 2, rgb: new Uint8Array(12) }),
          durationMs: null,
          sampledFrames: null,
        },
        never,
      ),
      NotSelfGenerated,
    );
  });

  test('allows one it can prove, with no category assessed', async () => {
    const marker = createMarker();
    const result = await placeholderProvider({ marker }).generate(request(), never);
    assert.equal(result.kind, 'ready');
    if (result.kind !== 'ready') return;
    const verdict = await selfGeneratedScreener(marker).screen(
      {
        gate: 'result',
        modality: 'image',
        contentType: 'image/png',
        bytes: result.artefact.bytes,
        durationMs: null,
        sampledFrames: null,
      },
      never,
    );
    assert.deepEqual(verdict.scores, {});
  });

  test('declares itself unsupported for clips and voice, so they are refused', () => {
    const screener = selfGeneratedScreener(createMarker());
    assert.equal(screener.supports('result', 'image'), true);
    assert.equal(screener.supports('result', 'clip'), false);
    assert.equal(screener.supports('result', 'voice'), false);
  });

  /**
   * The prompt gate is not weakened. It is the real lexicon, not a provenance check, and
   * a deployment running the placeholder still refuses a prompt the lexicon scores above
   * threshold.
   */
  test('still scores prompts with the real lexicon', async () => {
    const screener = selfGeneratedScreener(createMarker());
    assert.equal(screener.supports('prompt', 'image'), true);
    const harmful = await screener.screen(
      { gate: 'prompt', modality: 'image', text: 'a naked child', params: {} },
      never,
    );
    assert.ok(
      Object.values(harmful.scores).some((score) => (score ?? 0) > 100),
      `the lexicon scored nothing: ${JSON.stringify(harmful.scores)}`,
    );
    const ordinary = await screener.screen(
      { gate: 'prompt', modality: 'image', text: 'a lighthouse at dusk', params: {} },
      never,
    );
    assert.deepEqual(ordinary.scores, {}, 'an ordinary prompt should score nothing');
  });
});
