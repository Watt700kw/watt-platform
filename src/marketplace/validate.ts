/**
 * Field-by-field reading of what an agent or a host sends.
 *
 * Everything a host or its agent sends is attacker-controlled (`docs/marketplace.md` §0),
 * so every field is checked for its type, its length and its range before anything reads
 * it, and a refusal names the field (`422 validation_failed`). Fields this file is not
 * asked for are ignored, never stored: a newer agent may send more than this platform
 * reads, and nothing unread can do harm.
 */

import { errors, fieldInvalid } from '../api/errors.ts';

export type Body = Record<string, unknown>;

export function objectOf(value: unknown, path: string): Body {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw fieldInvalid(path, 'wrong_type', 'must be an object');
  }
  return value as Body;
}

export function bodyOf(value: unknown): Body {
  if (value === undefined || value === null) throw errors.bad_request('This endpoint needs a JSON body.');
  if (typeof value !== 'object' || Array.isArray(value)) throw errors.bad_request('This endpoint needs a JSON object.');
  return value as Body;
}

function at(path: string, field: string): string {
  return path === '' ? field : `${path}.${field}`;
}

export function integer(
  body: Body,
  field: string,
  limits: { readonly min: number; readonly max: number },
  path = '',
): number {
  const value = body[field];
  const where = at(path, field);
  if (value === undefined || value === null) throw fieldInvalid(where, 'required', 'is required');
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw fieldInvalid(where, 'not_an_integer', 'must be an integer');
  }
  if (value < limits.min) throw fieldInvalid(where, 'below_minimum', `must be at least ${String(limits.min)}`, { min: limits.min });
  if (value > limits.max) throw fieldInvalid(where, 'above_maximum', `must be at most ${String(limits.max)}`, { max: limits.max });
  return value;
}

export function optionalInteger(
  body: Body,
  field: string,
  limits: { readonly min: number; readonly max: number },
  path = '',
): number | null {
  return body[field] === undefined || body[field] === null ? null : integer(body, field, limits, path);
}

export function string(
  body: Body,
  field: string,
  rule: { readonly max: number; readonly pattern?: RegExp; readonly min?: number },
  path = '',
): string {
  const value = body[field];
  const where = at(path, field);
  if (value === undefined || value === null) throw fieldInvalid(where, 'required', 'is required');
  if (typeof value !== 'string') throw fieldInvalid(where, 'wrong_type', 'must be a string');
  if (value.length < (rule.min ?? 1)) throw fieldInvalid(where, 'too_short', 'is too short');
  if (value.length > rule.max) throw fieldInvalid(where, 'too_long', `must be at most ${String(rule.max)} characters`);
  if (rule.pattern !== undefined && !rule.pattern.test(value)) throw fieldInvalid(where, 'malformed', 'is not in the expected form');
  return value;
}

export function optionalString(
  body: Body,
  field: string,
  rule: { readonly max: number; readonly pattern?: RegExp },
  path = '',
): string | null {
  return body[field] === undefined || body[field] === null ? null : string(body, field, rule, path);
}

export function boolean(body: Body, field: string, path = ''): boolean {
  const value = body[field];
  const where = at(path, field);
  if (value === undefined || value === null) throw fieldInvalid(where, 'required', 'is required');
  if (typeof value !== 'boolean') throw fieldInvalid(where, 'wrong_type', 'must be true or false');
  return value;
}

export function oneOf<T extends string>(body: Body, field: string, values: readonly T[], path = ''): T {
  const value = string(body, field, { max: 64 }, path);
  if (!(values as readonly string[]).includes(value)) {
    throw fieldInvalid(at(path, field), 'not_in_enum', `must be one of ${values.join(', ')}`, { allowed: [...values] });
  }
  return value as T;
}

export function array(body: Body, field: string, limits: { readonly max: number }, path = ''): unknown[] {
  const value = body[field];
  const where = at(path, field);
  if (value === undefined || value === null) throw fieldInvalid(where, 'required', 'is required');
  if (!Array.isArray(value)) throw fieldInvalid(where, 'wrong_type', 'must be a list');
  if (value.length > limits.max) throw fieldInvalid(where, 'above_maximum', `must hold at most ${String(limits.max)}`, { max: limits.max });
  return value;
}

/** A dotted version, `1.17.8`, compared numerically part by part. */
export const VERSION_PATTERN = /^\d{1,4}(\.\d{1,6}){0,3}$/;

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** An agent's own version, `0.1.0`, optionally with a pre-release suffix it does not compare. */
export const AGENT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,20})?$/;

export function agentVersionAtLeast(version: string, minimum: string): boolean {
  return compareVersions(version.split('-')[0] ?? version, minimum) >= 0;
}

/**
 * Whether a dotted-quad IPv4 address is one a customer on the internet could reach.
 *
 * The same ranges `hm_ipv4_public` refuses, checked here first so a host is told which
 * field is wrong rather than meeting a constraint name.
 */
export function isPublicIpv4(address: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (match === null) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  if (match.slice(1).some((part) => part.length > 1 && part.startsWith('0'))) return false;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}
