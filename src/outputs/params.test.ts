/**
 * The params validator, checked against the test-harness validator.
 *
 * `src/outputs/params.ts` is a second JSON Schema validator in this repository. It
 * exists because the other one lives in `test/harness`, which is test support, and
 * `gates.test.ts` asserts that the delivery path imports nothing from there.
 *
 * To keep the two from drifting, every verdict below is checked against the harness
 * `isValid`, over the catalog's own schemas and over hand-made cases.
 *
 * They are allowed to differ in one direction: the harness validator supports keywords
 * that this one throws on. The second suite proves the throw.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { catalog } from '#harness/catalog';
import { isValid } from '#harness/jsonschema';
import { isWattError } from '../api/errors.ts';
import { assertParams, UnsupportedParamsKeyword, validateParams } from './params.ts';

/** Every case both validators must agree on. */
const CASES: { schemaSlug: string; params: Record<string, unknown>; valid: boolean; why: string }[] = [
  { schemaSlug: 'picture-wide', params: {}, valid: true, why: 'no options is valid' },
  { schemaSlug: 'picture-wide', params: { seed: 0 }, valid: true, why: 'the minimum' },
  { schemaSlug: 'picture-wide', params: { seed: 4_294_967_295 }, valid: true, why: 'the maximum' },
  { schemaSlug: 'picture-wide', params: { seed: -1 }, valid: false, why: 'below the minimum' },
  { schemaSlug: 'picture-wide', params: { seed: 4_294_967_296 }, valid: false, why: 'above it' },
  { schemaSlug: 'picture-wide', params: { seed: 1.5 }, valid: false, why: 'not an integer' }, // money-guard:allow the decimal is the subject of this case
  { schemaSlug: 'picture-wide', params: { seed: 'seven' }, valid: false, why: 'the wrong type' },
  { schemaSlug: 'picture-wide', params: { nope: 1 }, valid: false, why: 'additionalProperties: false' },
  { schemaSlug: 'clip-5s', params: {}, valid: true, why: 'a schema with no properties' },
  { schemaSlug: 'clip-5s', params: { anything: true }, valid: false, why: 'still closed' },
  { schemaSlug: 'voice-100w', params: { voice: 'mid' }, valid: true, why: 'in the enum' },
  { schemaSlug: 'voice-100w', params: { voice: 'gravelly' }, valid: false, why: 'not in the enum' },
  { schemaSlug: 'voice-100w', params: { voice: 3 }, valid: false, why: 'the wrong type for an enum' },
];

function schemaFor(slug: string): Record<string, unknown> {
  const model = catalog.models.find((entry) => entry.slug === slug);
  assert.ok(model !== undefined, `no model "${slug}" in the catalog`);
  return model.params_schema;
}

describe('the params validator agrees with the harness validator', () => {
  for (const testCase of CASES) {
    test(`${testCase.schemaSlug}: ${testCase.why}`, () => {
      const schema = schemaFor(testCase.schemaSlug);
      const mine = validateParams(testCase.params, schema).length === 0;
      const theirs = isValid(testCase.params, schema);

      assert.equal(mine, testCase.valid, `this validator said ${String(mine)}`);
      assert.equal(
        mine,
        theirs,
        `the two validators disagree about ${JSON.stringify(testCase.params)}: ` +
          `src/outputs says ${String(mine)}, test/harness says ${String(theirs)}`,
      );
    });
  }

  test('they agree across every seeded model with empty params', () => {
    for (const model of catalog.models) {
      const schema = model.params_schema;
      assert.equal(
        validateParams({}, schema).length === 0,
        isValid({}, schema),
        `disagreement on ${model.slug}`,
      );
    }
  });
});

describe('an unknown keyword throws rather than passing', () => {
  /**
   * "A validator that quietly ignores what it does not understand reports success."
   *
   * `params` is screened by the prompt gate (`PromptSubject` carries them because "a
   * safe prompt with an unsafe param is a bypass"), so a field that passed unvalidated
   * would reach the gate unchecked.
   */
  const unsupported: { schema: Record<string, unknown>; params: Record<string, unknown>; keyword: string }[] = [
    {
      schema: { type: 'object', properties: { a: { type: 'string', pattern: '^x' } } },
      params: { a: 'x' },
      keyword: 'pattern',
    },
    {
      schema: { type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } } },
      params: { a: [] },
      keyword: 'array',
    },
    {
      schema: { type: 'object', oneOf: [{ required: ['a'] }] },
      params: {},
      keyword: 'oneOf',
    },
    {
      schema: { type: 'object', additionalProperties: { type: 'string' } },
      params: {},
      keyword: 'additionalProperties as a schema',
    },
  ];

  for (const { schema, params, keyword } of unsupported) {
    test(`${keyword} is refused with an error`, () => {
      assert.throws(() => validateParams(params, schema), UnsupportedParamsKeyword);
    });
  }

  test('the error says how to fix the schema', () => {
    try {
      validateParams({}, { type: 'object', oneOf: [] });
      assert.fail('expected a throw');
    } catch (error: unknown) {
      assert.ok(error instanceof UnsupportedParamsKeyword);
      assert.match(error.message, /would report success/);
      assert.match(error.message, /add support, or take the keyword out of the registry/);
    }
  });

  test('the validators differ only where this one is stricter', () => {
    /* The harness validator supports `pattern`; this one throws on it. The asymmetry
     * goes one way only: a schema this validator cannot check is an explicit failure,
     * never a silent pass. The reverse would make the delivery path the permissive
     * one. */
    const schema = { type: 'object', properties: { a: { type: 'string', pattern: '^x' } } };
    assert.equal(isValid({ a: 'nope' }, schema), false, 'the harness validator can check it');
    assert.throws(() => validateParams({ a: 'nope' }, schema), UnsupportedParamsKeyword);
  });
});

describe('assertParams raises the code the contract names', () => {
  test('output_params_invalid, with a field list', () => {
    try {
      assertParams({ nope: 1, seed: -5 }, schemaFor('picture-wide'));
      assert.fail('expected a refusal');
    } catch (error: unknown) {
      assert.ok(isWattError(error));
      assert.equal(error.code, 'output_params_invalid');
      assert.equal(error.status, 422);
      const fields = (error.details?.['fields'] ?? []) as { path: string; code: string }[];
      assert.equal(fields.length, 2);
      assert.deepEqual(
        fields.map((field) => field.code).toSorted(),
        ['below_minimum', 'unknown_field'],
      );
      // Every code is from the fixed set in `spec/errors.md` §4.
      const permitted = new Set([
        'required',
        'unknown_field',
        'wrong_type',
        'malformed',
        'too_short',
        'too_long',
        'below_minimum',
        'above_maximum',
        'not_an_integer',
        'not_in_enum',
        'not_unique',
      ]);
      for (const field of fields) assert.ok(permitted.has(field.code), field.code);
    }
  });

  test('a valid params object raises nothing', () => {
    assertParams({ seed: 7 }, schemaFor('picture-wide'));
    assertParams({}, schemaFor('clip-5s'));
    assertParams({ voice: 'low' }, schemaFor('voice-100w'));
  });

  test('a required option that is missing is reported', () => {
    const schema = { type: 'object', required: ['voice'], properties: { voice: { type: 'string' } } };
    const problems = validateParams({}, schema);
    assert.equal(problems.length, 1);
    assert.equal(problems[0]?.code, 'required');
    assert.equal(problems[0]?.path, 'params.voice');
  });
});
