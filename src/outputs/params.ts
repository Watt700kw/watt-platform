/**
 * `models.params_schema`, validated.
 *
 * A model's options are declared as JSON Schema in the registry, and `openapi.yaml`
 * says `params` is "validated against the model's `params_schema`". This validator
 * supports exactly the keywords the seeded schemas use and throws on any keyword it
 * does not know.
 *
 * The rule comes from `test/harness/jsonschema.ts`: "An unknown keyword throws rather
 * than passing, because a validator that quietly ignores what it does not understand
 * reports success." It matters here because the prompt gate screens `params` as well
 * as the prompt (`policy.md` §2; `PromptSubject` carries them), so a field that passed
 * unvalidated would reach the gate unchecked.
 *
 * `params.test.ts` cross-checks every verdict against the harness validator on the
 * catalog's own schemas, so the two cannot disagree about a real model.
 */

import { errors } from '../api/errors.ts';

/** `spec/errors.md` §4's fixed set, narrowed to the codes this file can produce. */
export type ParamProblem = {
  path: string;
  code: 'unknown_field' | 'wrong_type' | 'below_minimum' | 'above_maximum' | 'not_in_enum' | 'required' | 'not_an_integer';
  message: string;
};

export class UnsupportedParamsKeyword extends Error {
  constructor(keyword: string, at: string) {
    super(
      `models.params_schema uses the JSON Schema keyword "${keyword}" at ${at}, which ` +
        'src/outputs/params.ts does not implement. A validator that ignored it would ' +
        'report success — add support, or take the keyword out of the registry.',
    );
    this.name = 'UnsupportedParamsKeyword';
  }
}

const OBJECT_KEYWORDS = new Set(['type', 'properties', 'additionalProperties', 'required']);
const SCALAR_KEYWORDS = new Set(['type', 'minimum', 'maximum', 'enum']);

type Json = Record<string, unknown>;

/**
 * Validate `params` against a model's schema. Returns the problems, empty when valid.
 *
 * Returns rather than throws so that the caller chooses the error code:
 * `output_params_invalid` on the create path, a plain boolean in the registry's test.
 */
export function validateParams(
  params: Readonly<Record<string, unknown>>,
  schema: Readonly<Record<string, unknown>>,
  at = 'params',
): ParamProblem[] {
  const problems: ParamProblem[] = [];
  if (Object.keys(schema).length === 0) {
    // An empty schema permits anything, which is JSON Schema's own rule for `{}`.
    return problems;
  }

  for (const keyword of Object.keys(schema)) {
    if (!OBJECT_KEYWORDS.has(keyword)) throw new UnsupportedParamsKeyword(keyword, at);
  }
  if (schema['type'] !== undefined && schema['type'] !== 'object') {
    throw new UnsupportedParamsKeyword(`type: ${String(schema['type'])}`, at);
  }

  const properties = (schema['properties'] ?? {}) as Json;
  const required = (schema['required'] ?? []) as readonly string[];
  const additional = schema['additionalProperties'];
  if (additional !== undefined && additional !== false && additional !== true) {
    throw new UnsupportedParamsKeyword('additionalProperties (as a schema)', at);
  }

  for (const name of required) {
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      problems.push({
        path: `${at}.${name}`,
        code: 'required',
        message: 'this option is required by the model',
      });
    }
  }

  for (const [name, value] of Object.entries(params)) {
    const property = properties[name] as Json | undefined;
    if (property === undefined) {
      if (additional === false) {
        problems.push({
          path: `${at}.${name}`,
          code: 'unknown_field',
          message: 'this model has no such option',
        });
      }
      continue;
    }
    problems.push(...checkScalar(value, property, `${at}.${name}`));
  }

  return problems;
}

function checkScalar(value: unknown, schema: Json, at: string): ParamProblem[] {
  for (const keyword of Object.keys(schema)) {
    if (!SCALAR_KEYWORDS.has(keyword)) throw new UnsupportedParamsKeyword(keyword, at);
  }

  const problems: ParamProblem[] = [];
  const type = schema['type'];
  if (typeof type !== 'string') throw new UnsupportedParamsKeyword('type (missing)', at);

  switch (type) {
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        problems.push({
          path: at,
          code: typeof value === 'number' ? 'not_an_integer' : 'wrong_type',
          message: 'must be a whole number',
        });
        return problems;
      }
      break;
    case 'number':
      /* Reachable only if a model's params schema declares `number`. That is permitted
       * for a continuous option such as a temperature. A money field cannot arrive
       * this way: `assertIntegerFields` at the request edge denies by field name and
       * runs before this. */
      if (typeof value !== 'number') {
        problems.push({ path: at, code: 'wrong_type', message: 'must be a number' });
        return problems;
      }
      break;
    case 'string':
      if (typeof value !== 'string') {
        problems.push({ path: at, code: 'wrong_type', message: 'must be a string' });
        return problems;
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        problems.push({ path: at, code: 'wrong_type', message: 'must be true or false' });
        return problems;
      }
      break;
    default:
      throw new UnsupportedParamsKeyword(`type: ${type}`, at);
  }

  const permitted = schema['enum'];
  if (Array.isArray(permitted) && !permitted.includes(value)) {
    problems.push({
      path: at,
      code: 'not_in_enum',
      message: `must be one of ${permitted.map((v) => String(v)).join(', ')}`,
    });
  }

  const minimum = schema['minimum'];
  if (typeof minimum === 'number' && typeof value === 'number' && value < minimum) {
    problems.push({ path: at, code: 'below_minimum', message: `must be at least ${String(minimum)}` });
  }
  const maximum = schema['maximum'];
  if (typeof maximum === 'number' && typeof value === 'number' && value > maximum) {
    problems.push({ path: at, code: 'above_maximum', message: `must be at most ${String(maximum)}` });
  }

  return problems;
}

/** The create path's form: validate, or raise `output_params_invalid`. */
export function assertParams(
  params: Readonly<Record<string, unknown>>,
  schema: Readonly<Record<string, unknown>>,
): void {
  const problems = validateParams(params, schema);
  if (problems.length === 0) return;
  const first = problems[0]!;
  throw errors.output_params_invalid(
    problems.length === 1
      ? `${first.path}: ${first.message}`
      : `${String(problems.length)} options are wrong, starting with ${first.path}.`,
    { details: { fields: problems.map((problem) => ({ ...problem })) } },
  );
}
