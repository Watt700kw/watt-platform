/**
 * The two switches that must never be on in production.
 *
 * `WATT_PLACEHOLDER_PROVIDER` makes a deployment deliver a locally drawn image instead
 * of a model's work. That is useful on a demo funded by promotional credit. On a
 * deployment taking real money it would charge for work that was not done, and the
 * label drawn on the picture does not change that. The refusal is therefore in the
 * code and tested here, rather than left to whoever sets the variables.
 *
 * The placeholder must also come paired with the screening provider that recognises
 * it, and that provider must refuse everything else. A placeholder with the ordinary
 * stub would be a demo that cannot deliver; the self-generated screener with a real
 * model behind it would deliver unscreened. `GATES.md` G-3 depends on the pairing.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { readProviderFromEnv } from './wiring.ts';
import { PLACEHOLDER_SLUG } from '../providers/placeholder.ts';

describe('reading the provider from the environment', () => {
  test('is off when the variable is absent, empty or switched off', () => {
    for (const env of [{}, { WATT_PLACEHOLDER_PROVIDER: '' }, { WATT_PLACEHOLDER_PROVIDER: '0' }, { WATT_PLACEHOLDER_PROVIDER: 'false' }, { WATT_PLACEHOLDER_PROVIDER: 'off' }]) {
      assert.equal(readProviderFromEnv(env), null, JSON.stringify(env));
    }
  });

  test('refuses in production and staging, whatever the variable says', () => {
    for (const environment of ['production', 'PRODUCTION', 'prod', 'staging']) {
      const read = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1', WATT_ENV: environment });
      assert.ok(read !== null && 'problem' in read, `the placeholder was allowed in ${environment}`);
      assert.match(read.problem, /must not be sold for real money/);
    }
  });

  test('reports a value it does not understand rather than treating it as off', () => {
    // A typed variable was meant to do something, and silently ignoring a typo would
    // leave a demo deployment refusing every purchase with no explanation.
    const read = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: 'yes please' });
    assert.ok(read !== null && 'problem' in read);
  });

  test('returns the placeholder and the screener that recognises it, together', () => {
    const read = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1' });
    assert.ok(read !== null && 'provider' in read);
    assert.equal(read.provider.slug, PLACEHOLDER_SLUG);
    /* The name carries the prompt stack it composed:
     * `self-generated-only(watt-stub-lexicon)` with no vendor, and the vendor's name
     * inside the brackets once one is configured. Matched on the prefix, so adding a
     * layer does not fail the test while the identity of the result gate stays pinned. */
    assert.match(read.screeningProvider?.name ?? '', /^self-generated-only\(/);
  });

  test('gives every deployment its own key, so a marker cannot travel between them', () => {
    const first = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1' });
    const second = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1' });
    assert.ok(first !== null && 'provider' in first);
    assert.ok(second !== null && 'provider' in second);
    assert.notEqual(first.provider, second.provider);
    assert.notEqual(first.screeningProvider, second.screeningProvider);
  });

  test('the two halves are paired: one deployment cannot verify the output of another', async () => {
    const a = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1' });
    const b = readProviderFromEnv({ WATT_PLACEHOLDER_PROVIDER: '1' });
    assert.ok(a !== null && 'provider' in a);
    assert.ok(b !== null && 'provider' in b);

    const model = {
      id: 'mod_x', slug: 'picture-square', displayName: 'picture', kind: 'image',
      whatYouGet: 'one image, 64 x 64', unit: 'image', priceUcPerUnit: 3000,
      providerCostUcPerUnit: 0, providerId: 'prv_x', providerModelRef: 'none',
      maxPromptChars: 2000, minUnitCount: 1, maxUnitCount: 1, paramsSchema: {},
      outputContentType: 'image/png', state: 'listed', sortOrder: 1,
    } as never;
    const signal = new AbortController().signal;
    const made = await a.provider.generate(
      { model, prompt: 'x', params: {}, unitCount: 1, outputId: 'out_pairing' },
      signal,
    );
    assert.equal(made.kind, 'ready');
    if (made.kind !== 'ready') return;

    const subject = {
      gate: 'result', modality: 'image', contentType: 'image/png',
      bytes: made.artefact.bytes, durationMs: null, sampledFrames: null,
    } as const;
    assert.ok(a.screeningProvider !== undefined && b.screeningProvider !== undefined);
    await assert.doesNotReject(a.screeningProvider.screen(subject, signal), "its own deployment's gate refused it");
    await assert.rejects(b.screeningProvider.screen(subject, signal), "another deployment's gate accepted it");
  });
});
