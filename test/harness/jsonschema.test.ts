/**
 * The validator, under test.
 *
 * The conformance suite's verdict depends on this validator, so the most important
 * tests here are the ones showing that it rejects. A validator that accepts everything
 * passes every happy-path test.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  validate,
  isValid,
  explain,
  resolvePointer,
  UnsupportedKeyword,
  type Schema,
} from './jsonschema.ts';

const bad = (instance: unknown, schema: Schema, root?: unknown): string[] =>
  validate(instance, schema, root === undefined ? {} : { root }).map((v) => v.keyword);

describe('type', () => {
  test('separates integer from number', () => {
    assert.ok(isValid(1, { type: 'integer' }));
    assert.deepEqual(bad(1.5, { type: 'integer' }), ['type']);
    assert.ok(isValid(1.5, { type: 'number' }));
    assert.ok(isValid(1, { type: 'number' }), 'an integer is a number');
  });

  test('handles the nullable union the contract uses', () => {
    const schema = { type: ['string', 'null'] };
    assert.ok(isValid('x', schema));
    assert.ok(isValid(null, schema));
    assert.deepEqual(bad(1, schema), ['type']);
  });

  test('does not confuse an array with an object', () => {
    assert.deepEqual(bad([], { type: 'object' }), ['type']);
    assert.deepEqual(bad({}, { type: 'array' }), ['type']);
    assert.deepEqual(bad(null, { type: 'object' }), ['type']);
  });
});

describe('objects', () => {
  const schema = {
    type: 'object',
    required: ['a'],
    properties: { a: { type: 'integer' }, b: { type: 'string' } },
    additionalProperties: false,
  };

  test('reports a missing required property', () => {
    assert.deepEqual(bad({}, schema), ['required']);
  });

  test('reports a property of the wrong type, with its path', () => {
    const violations = validate({ a: 'no' }, schema);
    assert.equal(violations.length, 1);
    assert.equal(violations[0]?.path, '/a');
    assert.equal(violations[0]?.keyword, 'type');
  });

  test('reports every problem, not just the first', () => {
    const violations = validate({ a: 'no', b: 5, c: 1 }, schema);
    assert.equal(violations.length, 3, explain(violations));
  });

  test('refuses an unexpected property when additionalProperties is false', () => {
    assert.deepEqual(bad({ a: 1, z: 1 }, schema), ['additionalProperties']);
  });

  test('permits extras when additionalProperties is true', () => {
    assert.ok(isValid({ a: 1, z: 1 }, { ...schema, additionalProperties: true }));
  });

  test('validates extras against a schema when one is given', () => {
    const s = { type: 'object', additionalProperties: { type: 'integer' } };
    assert.ok(isValid({ x: 1 }, s));
    assert.deepEqual(bad({ x: 'no' }, s), ['type']);
  });
});

describe('arrays', () => {
  test('validates every item and names the index', () => {
    const violations = validate([1, 'no', 3], { type: 'array', items: { type: 'integer' } });
    assert.equal(violations.length, 1);
    assert.equal(violations[0]?.path, '/1');
  });

  test('enforces minItems, maxItems and uniqueItems', () => {
    assert.deepEqual(bad([], { type: 'array', minItems: 1 }), ['minItems']);
    assert.deepEqual(bad([1, 2], { type: 'array', maxItems: 1 }), ['maxItems']);
    assert.deepEqual(bad([1, 1], { type: 'array', uniqueItems: true }), ['uniqueItems']);
    assert.ok(isValid([{ a: 1 }, { a: 2 }], { type: 'array', uniqueItems: true }));
    assert.deepEqual(bad([{ a: 1 }, { a: 1 }], { type: 'array', uniqueItems: true }), ['uniqueItems']);
  });
});

describe('strings', () => {
  test('enforces pattern', () => {
    const s = { type: 'string', pattern: '^req_[0-9A-HJKMNP-TV-Z]{26}$' };
    assert.ok(isValid('req_01JDPQ7W8Z4X0V9M3K2YT6B5AC', s));
    assert.deepEqual(bad('req_lowercase', s), ['pattern']);
    assert.deepEqual(bad('nope', s), ['pattern']);
  });

  test('enforces date-time, including rejecting a date', () => {
    const s = { type: 'string', format: 'date-time' };
    assert.ok(isValid('2026-11-27T14:02:20.118Z', s));
    assert.ok(isValid('2026-11-27T14:02:20Z', s));
    assert.deepEqual(bad('2026-11-27', s), ['format']);
    assert.deepEqual(bad('yesterday', s), ['format']);
    assert.deepEqual(bad('2026-13-45T99:99:99Z', s), ['format']);
  });

  test('enforces length', () => {
    assert.deepEqual(bad('', { type: 'string', minLength: 1 }), ['minLength']);
    assert.deepEqual(bad('abc', { type: 'string', maxLength: 2 }), ['maxLength']);
  });

  test('an unimplemented format throws rather than passing', () => {
    // Silence on an unknown keyword would be a false pass.
    assert.throws(() => validate('x', { type: 'string', format: 'uuid' }), /not implemented/);
  });
});

describe('numbers', () => {
  test('enforces bounds', () => {
    assert.deepEqual(bad(-1, { type: 'integer', minimum: 0 }), ['minimum']);
    assert.deepEqual(bad(5, { type: 'integer', maximum: 4 }), ['maximum']);
    assert.ok(isValid(0, { type: 'integer', minimum: 0 }));
  });

  test('enforces the micro-credit ceiling the contract declares', () => {
    const s = { type: 'integer', minimum: 0, maximum: 9007199254740991 };
    assert.ok(isValid(9007199254740991, s));
    assert.deepEqual(bad(-1, s), ['minimum']);
  });
});

describe('enum and const', () => {
  test('enum compares by value, including null', () => {
    assert.ok(isValid('a', { enum: ['a', 'b'] }));
    assert.deepEqual(bad('c', { enum: ['a', 'b'] }), ['enum']);
    assert.ok(isValid(null, { enum: ['a', null] }));
  });

  test('const must match exactly', () => {
    assert.ok(isValid('payment_required', { const: 'payment_required' }));
    assert.deepEqual(bad('other', { const: 'payment_required' }), ['const']);
    assert.ok(isValid(1, { const: 1 }));
  });
});

describe('composition', () => {
  test('oneOf requires exactly one match', () => {
    const s = {
      oneOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'integer' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'integer' } } },
      ],
    };
    assert.ok(isValid({ a: 1 }, s));
    assert.ok(isValid({ b: 1 }, s));
    assert.deepEqual(bad({}, s), ['oneOf'], 'matching none fails');
  });

  test('oneOf fails when two branches match', () => {
    const s = { oneOf: [{ type: 'integer' }, { type: 'number' }] };
    const violations = validate(1, s);
    assert.equal(violations.length, 1);
    assert.match(violations[0]!.message, /matched 2 of the 2/);
  });

  test('anyOf needs at least one', () => {
    const s = { anyOf: [{ type: 'integer' }, { type: 'string' }] };
    assert.ok(isValid(1, s));
    assert.ok(isValid('x', s));
    assert.deepEqual(bad(true, s), ['anyOf']);
  });

  test('allOf needs all', () => {
    const s = { allOf: [{ type: 'integer' }, { minimum: 10 }] };
    assert.ok(isValid(10, s));
    assert.deepEqual(bad(9, s), ['minimum']);
    assert.deepEqual(bad('x', s), ['type']);
  });

  test('not inverts', () => {
    assert.ok(isValid('x', { not: { type: 'integer' } }));
    assert.deepEqual(bad(1, { not: { type: 'integer' } }), ['not']);
  });
});

describe('references', () => {
  const root = {
    components: {
      schemas: {
        Amount: { type: 'integer', minimum: 0 },
        Wrapper: { type: 'object', required: ['amount_uc'], properties: { amount_uc: { $ref: '#/components/schemas/Amount' } } },
      },
    },
  };

  test('resolves a local pointer', () => {
    assert.deepEqual(resolvePointer(root, '#/components/schemas/Amount'), { type: 'integer', minimum: 0 });
  });

  test('validates through a reference', () => {
    const s = { $ref: '#/components/schemas/Wrapper' };
    assert.ok(isValid({ amount_uc: 525 }, s, { root }));
    assert.deepEqual(bad({ amount_uc: -1 }, s, root), ['minimum']);
    assert.deepEqual(bad({ amount_uc: 1.5 }, s, root), ['type']);
  });

  test('a pointer that does not resolve is an error, not a pass', () => {
    assert.throws(() => validate({}, { $ref: '#/nope' }, { root }), /does not resolve/);
  });

  test('a non-local reference is refused', () => {
    assert.throws(() => resolvePointer(root, 'other.yaml#/X'), /only local references/);
  });
});

describe('the silent-pass surface is closed', () => {
  test('an unknown keyword throws', () => {
    assert.throws(
      () => validate({}, { type: 'object', unevaluatedProperties: false }),
      UnsupportedKeyword,
    );
  });

  test('annotations are skipped without complaint', () => {
    assert.ok(
      isValid(1, {
        type: 'integer',
        title: 'Amount',
        description: 'in micro-credits',
        examples: [525],
        default: 0,
        deprecated: false,
      }),
    );
  });

  test('a true schema accepts and a false schema refuses', () => {
    assert.ok(isValid({ anything: true }, true));
    assert.deepEqual(bad(1, false), ['false']);
  });
});

describe('explain', () => {
  test('says valid when there is nothing to say', () => {
    assert.equal(explain([]), 'valid');
  });

  test('names the path, keyword and reason', () => {
    const violations = validate({ a: 'no' }, { type: 'object', properties: { a: { type: 'integer' } } });
    const text = explain(violations);
    assert.match(text, /1 violation/);
    assert.match(text, /\/a: type/);
  });

  test('truncates a long list rather than flooding a failure message', () => {
    const schema = { type: 'array', items: { type: 'integer' } };
    const text = explain(validate(Array.from({ length: 40 }, () => 'no'), schema), 5);
    assert.match(text, /and 35 more/);
  });
});
