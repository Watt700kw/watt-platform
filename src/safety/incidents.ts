/**
 * Incidents: the record every safety control writes.
 *
 * `spec/data-model.md` §9.3 declares the `incidents` table. This module is its only
 * writer. The kinds and severities are the schema's `CHECK` constraints, and this
 * module adds none.
 *
 * Two design points:
 *
 *   1. An incident is opened inside the same transaction as the refusal it records. A
 *      refusal with no incident is an action with no evidence, for example when
 *      somebody asks why a wallet was frozen. The store interface therefore takes a
 *      transaction handle it does not own.
 *
 *   2. Opening an incident is not the same as alerting a human. `notify()` is a
 *      separate call with a separate failure mode, so that writing a row is never
 *      mistaken for telling somebody. `runbook.md` §3 says which severities page and
 *      which wait.
 */

import type { Clock, IncidentKind, Severity } from './types.ts';
import { systemClock } from './types.ts';

/** What a control hands over. The store assigns the id and the timestamps. */
export type IncidentDraft = {
  kind: IncidentKind;
  severity: Severity;
  /** Null for an incident with no wallet behind it, such as an unauthenticated flood. */
  walletId: string | null;
  /** `'output'`, `'instance'`, `'wallet'`, `'deposit'`… matching the schema's `ref_type`. */
  refType: string | null;
  refId: string | null;
  /**
   * Everything a reviewer needs to judge the decision without re-running it: scores,
   * threshold version, provider, signal names. Never the content itself, and never a
   * raw IP (see `digestIp`).
   */
  detail: Record<string, unknown>;
};

export type Incident = IncidentDraft & {
  id: string;
  state: 'open' | 'acknowledged' | 'closed';
  openedAt: number;
  closedAt: number | null;
};

/**
 * The store. The Postgres implementation is a thin adapter written against this
 * interface by the API module. See `GATES.md` G-10.
 */
export type IncidentStore = {
  open: (draft: IncidentDraft, occurredAt: number) => Promise<Incident>;
  acknowledge: (id: string, occurredAt: number) => Promise<void>;
  close: (id: string, occurredAt: number) => Promise<void>;
  get: (id: string) => Promise<Incident | null>;
  /** Oldest open first. The reviewer queue in `runbook.md` §5 reads this. */
  listOpen: (limit: number) => Promise<Incident[]>;
};

/** Crockford base32, per `spec/data-model.md` §1.1. I, L, O and U are absent. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeTime(ms: number): string {
  let out = '';
  let n = ms;
  for (let i = 0; i < 10; i += 1) {
    out = (ALPHABET[n % 32] ?? '0') + out;
    n = Math.floor(n / 32);
  }
  return out;
}

/**
 * A prefixed ULID for an incident.
 *
 * The random tail uses `crypto.getRandomValues`. Two incidents opened in the same
 * millisecond must not collide, and a predictable id would let somebody guess the id
 * of an incident that is not theirs, so `Math.random` is not used.
 */
export function incidentId(occurredAt: number): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let tail = '';
  for (const b of bytes) tail += ALPHABET[b % 32] ?? '0';
  return `inc_${encodeTime(occurredAt)}${tail}`;
}

/**
 * The in-memory store. Used by tests, and usable for a single-process deployment that
 * has not wired Postgres.
 *
 * It is not the default when nothing is configured. A safety control whose evidence
 * goes nowhere should fail loudly; see `NullIncidentStore` below.
 */
export class InMemoryIncidentStore implements IncidentStore {
  readonly #rows = new Map<string, Incident>();
  readonly #clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
  }

  async open(draft: IncidentDraft, occurredAt: number = this.#clock.nowMs()): Promise<Incident> {
    const row: Incident = {
      ...draft,
      id: incidentId(occurredAt),
      state: 'open',
      openedAt: occurredAt,
      closedAt: null,
    };
    this.#rows.set(row.id, row);
    return row;
  }

  async acknowledge(id: string, _occurredAt: number): Promise<void> {
    const row = this.#rows.get(id);
    if (row === undefined) throw new Error(`no such incident: ${id}`);
    if (row.state === 'closed') return;
    this.#rows.set(id, { ...row, state: 'acknowledged' });
  }

  async close(id: string, occurredAt: number): Promise<void> {
    const row = this.#rows.get(id);
    if (row === undefined) throw new Error(`no such incident: ${id}`);
    this.#rows.set(id, { ...row, state: 'closed', closedAt: occurredAt });
  }

  async get(id: string): Promise<Incident | null> {
    return this.#rows.get(id) ?? null;
  }

  async listOpen(limit: number): Promise<Incident[]> {
    return [...this.#rows.values()]
      .filter((r) => r.state !== 'closed')
      .sort((a, b) => a.openedAt - b.openedAt)
      .slice(0, limit);
  }

  /** For tests. Not part of `IncidentStore`. */
  all(): Incident[] {
    return [...this.#rows.values()];
  }
}

/**
 * The store for a deployment with no incident store configured. Throws.
 *
 * A control that opens an incident with nowhere to write it would leave its refusal
 * unevidenced. Throwing fail-closes the request that was already being refused, and
 * surfaces the misconfiguration on the first refusal instead of at the first audit.
 */
export class NullIncidentStore implements IncidentStore {
  async open(): Promise<Incident> {
    throw new Error(
      'no incident store configured: a safety refusal would be recorded nowhere. ' +
        'Wire an IncidentStore before serving traffic (src/safety/GATES.md G-10).',
    );
  }
  async acknowledge(): Promise<void> {
    throw new Error('no incident store configured');
  }
  async close(): Promise<void> {
    throw new Error('no incident store configured');
  }
  async get(): Promise<Incident | null> {
    throw new Error('no incident store configured');
  }
  async listOpen(): Promise<Incident[]> {
    throw new Error('no incident store configured');
  }
}

/**
 * A salted digest of a client address, for `audit_log.ip_digest` and for rate-limit keys.
 *
 * Raw IPs are personal data in the EU and most other places, and they are not needed:
 * every use here is equality and counting, which a digest supports. The salt is
 * per-deployment and must not be committed. Without one, a digest of an IPv4 address
 * is reversible in minutes by enumerating all four billion of them.
 */
export async function digestIp(ip: string, salt: string): Promise<string> {
  if (salt.length < 16) {
    throw new Error('ip digest salt must be at least 16 characters: a short salt is reversible');
  }
  const data = new TextEncoder().encode(`${salt}:${ip.trim()}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
