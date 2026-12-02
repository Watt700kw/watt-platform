/**
 * A JSON Schema validator, scoped to what `spec/openapi.yaml` actually uses.
 *
 * This is a small local validator rather than a dependency because the conformance
 * suite decides whether a server's response matches the contract, so the validator must
 * be small enough to read and explicit about which draft it implements. The contract
 * uses a narrow slice of 2020-12 (no recursion, no `$dynamicRef`, no
 * `unevaluatedProperties`), so that slice is what is implemented, and anything outside
 * it throws rather than silently passing.
 *
 * `test/harness/jsonschema.test.ts` covers it. A new keyword is added with a test.
 */

export type Schema = Record<string, unknown> | boolean;

export type Violation = {
  /** JSON Pointer into the instance, e.g. `/data/0/amount_uc`. */
  path: string;
  /** The keyword that failed. */
  keyword: string;
  message: string;
};

/** Keywords that carry no constraint for us, and are skipped without complaint. */
const ANNOTATIONS = new Set([
  'title',
  'description',
  'summary',
  'examples',
  'example',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'externalDocs',
  'xml',
  '$id',
  '$schema',
  '$comment',
  'discriminator',
  'nullable',
]);

/** Keywords this validator implements. Anything else is an error, not a pass. */
const SUPPORTED = new Set([
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'patternProperties',
  'propertyNames',
  'minProperties',
  'maxProperties',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  '$ref',
]);

export class UnsupportedKeyword extends Error {
  constructor(keyword: string, at: string) {
    super(
      `jsonschema: the keyword "${keyword}" at ${at} is not implemented. ` +
        `Add it with a test rather than letting it pass silently.`,
    );
    this.name = 'UnsupportedKeyword';
  }
}

export type ValidateOptions = {
  /** The whole document, for resolving `#/...` references. */
  root?: unknown;
  /** Where the instance came from, for messages. */
  label?: string;
};

/** Resolves a local JSON Pointer such as `#/components/schemas/Balance`. */
export function resolvePointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    throw new Error(`jsonschema: only local references are supported, got "${ref}"`);
  }
  let node: unknown = root;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object') {
      throw new Error(`jsonschema: "${ref}" does not resolve`);
    }
    node = (node as Record<string, unknown>)[part];
    if (node === undefined) throw new Error(`jsonschema: "${ref}" does not resolve`);
  }
  return node;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

const FORMATS: Record<string, (value: string) => boolean> = {
  'date-time': (v) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return false;
    return !Number.isNaN(Date.parse(v));
  },
  date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)),
  uri: (v) => {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  },
  int64: () => true,
  int32: () => true,
  binary: () => true,
};

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeOf(a) !== typeOf(b)) {
    // 1 and 1.0 are the same JSON value even though typeOf separates them.
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

/**
 * Validates `instance` against `schema`. Returns every violation found, so one call
 * reports a whole response rather than its first problem.
 */
export function validate(
  instance: unknown,
  schema: Schema,
  options: ValidateOptions = {},
): Violation[] {
  const root = options.root ?? schema;
  const violations: Violation[] = [];
  walk(instance, schema, '', root, violations, 0);
  return violations;
}

export function isValid(instance: unknown, schema: Schema, options: ValidateOptions = {}): boolean {
  return validate(instance, schema, options).length === 0;
}

function walk(
  instance: unknown,
  schema: Schema,
  path: string,
  root: unknown,
  out: Violation[],
  depth: number,
): void {
  if (depth > 64) throw new Error(`jsonschema: schema nesting is implausibly deep at ${path}`);
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    out.push({ path, keyword: 'false', message: 'no value is permitted here' });
    return;
  }

  const s = schema as Record<string, unknown>;

  if (typeof s['$ref'] === 'string') {
    const target = resolvePointer(root, s['$ref']) as Schema;
    walk(instance, target, path, root, out, depth + 1);
    // Siblings of $ref are allowed in 2020-12 and the contract uses `allOf` + description
    // rather than that pattern, so there is nothing more to do here.
  }

  for (const keyword of Object.keys(s)) {
    if (ANNOTATIONS.has(keyword) || SUPPORTED.has(keyword)) continue;
    throw new UnsupportedKeyword(keyword, path === '' ? '(root)' : path);
  }

  /* ---------------------------------------------------------------- type */

  if (s['type'] !== undefined) {
    const expected = Array.isArray(s['type']) ? (s['type'] as string[]) : [s['type'] as string];
    if (!expected.some((t) => typeMatches(instance, t))) {
      out.push({
        path,
        keyword: 'type',
        message: `expected ${expected.join(' or ')}, got ${typeOf(instance)}`,
      });
      return; // every other keyword would pile on noise
    }
  }

  /* -------------------------------------------------------- enum / const */

  if (Array.isArray(s['enum'])) {
    if (!(s['enum'] as unknown[]).some((candidate) => deepEqual(candidate, instance))) {
      out.push({
        path,
        keyword: 'enum',
        message: `${JSON.stringify(instance)} is not one of ${JSON.stringify(s['enum'])}`,
      });
    }
  }

  if ('const' in s && !deepEqual(s['const'], instance)) {
    out.push({
      path,
      keyword: 'const',
      message: `expected ${JSON.stringify(s['const'])}, got ${JSON.stringify(instance)}`,
    });
  }

  /* -------------------------------------------------------------- object */

  if (instance !== null && typeof instance === 'object' && !Array.isArray(instance)) {
    const obj = instance as Record<string, unknown>;
    const properties = (s['properties'] as Record<string, Schema> | undefined) ?? undefined;

    for (const name of (s['required'] as string[] | undefined) ?? []) {
      if (!(name in obj)) {
        out.push({ path, keyword: 'required', message: `missing required property "${name}"` });
      }
    }

    if (properties !== undefined) {
      for (const [name, sub] of Object.entries(properties)) {
        if (name in obj) walk(obj[name], sub, `${path}/${name}`, root, out, depth + 1);
      }
    }

    const patternProps = s['patternProperties'] as Record<string, Schema> | undefined;
    if (patternProps !== undefined) {
      for (const [pattern, sub] of Object.entries(patternProps)) {
        const re = new RegExp(pattern, 'u');
        for (const [name, value] of Object.entries(obj)) {
          if (re.test(name)) walk(value, sub, `${path}/${name}`, root, out, depth + 1);
        }
      }
    }

    if (s['additionalProperties'] !== undefined) {
      const known = new Set(Object.keys(properties ?? {}));
      const patterns = Object.keys(patternProps ?? {}).map((p) => new RegExp(p, 'u'));
      const extras = Object.keys(obj).filter(
        (name) => !known.has(name) && !patterns.some((re) => re.test(name)),
      );
      if (s['additionalProperties'] === false) {
        for (const name of extras) {
          out.push({
            path,
            keyword: 'additionalProperties',
            message: `property "${name}" is not permitted`,
          });
        }
      } else if (s['additionalProperties'] !== true) {
        for (const name of extras) {
          walk(obj[name], s['additionalProperties'] as Schema, `${path}/${name}`, root, out, depth + 1);
        }
      }
    }

    if (s['propertyNames'] !== undefined) {
      for (const name of Object.keys(obj)) {
        walk(name, s['propertyNames'] as Schema, `${path}/${name}`, root, out, depth + 1);
      }
    }

    const count = Object.keys(obj).length;
    if (typeof s['minProperties'] === 'number' && count < s['minProperties']) {
      out.push({ path, keyword: 'minProperties', message: `needs at least ${s['minProperties']} properties` });
    }
    if (typeof s['maxProperties'] === 'number' && count > s['maxProperties']) {
      out.push({ path, keyword: 'maxProperties', message: `allows at most ${s['maxProperties']} properties` });
    }
  }

  /* --------------------------------------------------------------- array */

  if (Array.isArray(instance)) {
    const prefix = (s['prefixItems'] as Schema[] | undefined) ?? [];
    prefix.forEach((sub, i) => {
      if (i < instance.length) walk(instance[i], sub, `${path}/${i}`, root, out, depth + 1);
    });
    if (s['items'] !== undefined) {
      instance.slice(prefix.length).forEach((item, offset) => {
        walk(item, s['items'] as Schema, `${path}/${prefix.length + offset}`, root, out, depth + 1);
      });
    }
    if (typeof s['minItems'] === 'number' && instance.length < s['minItems']) {
      out.push({ path, keyword: 'minItems', message: `needs at least ${s['minItems']} items` });
    }
    if (typeof s['maxItems'] === 'number' && instance.length > s['maxItems']) {
      out.push({ path, keyword: 'maxItems', message: `allows at most ${s['maxItems']} items` });
    }
    if (s['uniqueItems'] === true) {
      for (let i = 0; i < instance.length; i += 1) {
        for (let j = i + 1; j < instance.length; j += 1) {
          if (deepEqual(instance[i], instance[j])) {
            out.push({ path, keyword: 'uniqueItems', message: `items ${i} and ${j} are equal` });
          }
        }
      }
    }
  }

  /* -------------------------------------------------------------- string */

  if (typeof instance === 'string') {
    if (typeof s['minLength'] === 'number' && instance.length < s['minLength']) {
      out.push({ path, keyword: 'minLength', message: `shorter than ${s['minLength']}` });
    }
    if (typeof s['maxLength'] === 'number' && instance.length > s['maxLength']) {
      out.push({ path, keyword: 'maxLength', message: `longer than ${s['maxLength']}` });
    }
    if (typeof s['pattern'] === 'string' && !new RegExp(s['pattern'], 'u').test(instance)) {
      out.push({
        path,
        keyword: 'pattern',
        message: `${JSON.stringify(instance)} does not match /${s['pattern']}/`,
      });
    }
    if (typeof s['format'] === 'string') {
      const check = FORMATS[s['format']];
      if (check === undefined) {
        throw new Error(
          `jsonschema: the format "${s['format']}" at ${path} is not implemented. ` +
            `Add it with a test rather than letting it pass silently.`,
        );
      }
      if (!check(instance)) {
        out.push({ path, keyword: 'format', message: `not a valid ${s['format']}` });
      }
    }
  }

  /* -------------------------------------------------------------- number */

  if (typeof instance === 'number') {
    if (typeof s['minimum'] === 'number' && instance < s['minimum']) {
      out.push({ path, keyword: 'minimum', message: `${instance} is below ${s['minimum']}` });
    }
    if (typeof s['maximum'] === 'number' && instance > s['maximum']) {
      out.push({ path, keyword: 'maximum', message: `${instance} is above ${s['maximum']}` });
    }
    if (typeof s['exclusiveMinimum'] === 'number' && instance <= s['exclusiveMinimum']) {
      out.push({ path, keyword: 'exclusiveMinimum', message: `${instance} is not above ${s['exclusiveMinimum']}` });
    }
    if (typeof s['exclusiveMaximum'] === 'number' && instance >= s['exclusiveMaximum']) {
      out.push({ path, keyword: 'exclusiveMaximum', message: `${instance} is not below ${s['exclusiveMaximum']}` });
    }
    if (typeof s['multipleOf'] === 'number' && s['multipleOf'] > 0) {
      const ratio = instance / s['multipleOf'];
      if (!Number.isInteger(ratio)) {
        out.push({ path, keyword: 'multipleOf', message: `${instance} is not a multiple of ${s['multipleOf']}` });
      }
    }
  }

  /* --------------------------------------------------------- composition */

  if (Array.isArray(s['allOf'])) {
    for (const sub of s['allOf'] as Schema[]) walk(instance, sub, path, root, out, depth + 1);
  }

  if (Array.isArray(s['anyOf'])) {
    const branches = s['anyOf'] as Schema[];
    const results = branches.map((sub) => {
      const local: Violation[] = [];
      walk(instance, sub, path, root, local, depth + 1);
      return local;
    });
    if (!results.some((r) => r.length === 0)) {
      out.push({
        path,
        keyword: 'anyOf',
        message: `matched none of the ${branches.length} alternatives`,
      });
    }
  }

  if (Array.isArray(s['oneOf'])) {
    const branches = s['oneOf'] as Schema[];
    const matched = branches.filter((sub) => {
      const local: Violation[] = [];
      walk(instance, sub, path, root, local, depth + 1);
      return local.length === 0;
    });
    if (matched.length !== 1) {
      out.push({
        path,
        keyword: 'oneOf',
        message: `matched ${matched.length} of the ${branches.length} alternatives, expected exactly 1`,
      });
    }
  }

  if (s['not'] !== undefined) {
    const local: Violation[] = [];
    walk(instance, s['not'] as Schema, path, root, local, depth + 1);
    if (local.length === 0) {
      out.push({ path, keyword: 'not', message: 'matched a schema it must not match' });
    }
  }
}

/** A one-line summary of the violations, for a test failure message. */
export function explain(violations: Violation[], limit = 12): string {
  if (violations.length === 0) return 'valid';
  const shown = violations
    .slice(0, limit)
    .map((v) => `  ${v.path === '' ? '(root)' : v.path}: ${v.keyword} — ${v.message}`);
  const more = violations.length > limit ? `\n  …and ${violations.length - limit} more` : '';
  return `${violations.length} violation(s):\n${shown.join('\n')}${more}`;
}
