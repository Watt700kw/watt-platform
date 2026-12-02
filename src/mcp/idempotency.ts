/**
 * Idempotency keys, derived from the work.
 *
 * `spec/openapi.yaml` requires a key derived from the work, not from the attempt: a key
 * regenerated per retry provides no protection, and an agent that retries with a fresh
 * key charges itself twice for one intention. The gateway derives a default key for every
 * mutating tool, and the agent may override it.
 *
 * The digest is SHA-256 over the canonical request, with object keys sorted recursively.
 * `spec/ledger.md` §6.1 uses the same canonicalisation for the server's own request
 * digest, so two calls the server would consider identical derive the same key here.
 *
 * Consequence: `POST /v1/outputs` with the same model, prompt, unit count and params
 * inside the seven-day retention window replays the first response byte-for-byte, and the
 * agent is charged once. A retry loop therefore cannot run up a bill. An agent that wants
 * a second, different sample of the same prompt passes its own `idempotency_key`, as
 * `docs/agents.md` describes.
 */

import { createHash } from 'node:crypto';

/** The contract's pattern for the header: `^[A-Za-z0-9_.:-]{8,255}$`. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,255}$/;

export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY_PATTERN.test(key);
}

/** JSON with every object's keys sorted, recursively. `undefined` members are dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex').slice(0, 32);
}

/**
 * `mcp.<kind>.<digest>` — 36 to 40 characters, well inside the contract's bounds and
 * recognisable in a log as a key this gateway chose rather than one an agent supplied.
 */
export function deriveKey(kind: string, work: unknown): string {
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(kind)) {
    throw new Error(`mcp: "${kind}" is not a usable idempotency-key kind.`);
  }
  const key = `mcp.${kind}.${digest(work)}`;
  if (!isValidIdempotencyKey(key)) {
    throw new Error(`mcp: derived an idempotency key the contract would refuse: ${key}`);
  }
  return key;
}
