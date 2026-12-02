/**
 * Consistency between the spec documents.
 *
 * Documents drift when one of them is edited. These tests make a drift a CI failure:
 *
 *   - every error code mentioned in `openapi.yaml` exists in `errors.md`;
 *   - every code in `errors.md` maps to one HTTP status, and that status is a real one;
 *   - every event name in `events.md` is in the harness bus, and the other way round;
 *   - no money field anywhere is a float, in any document;
 *   - the cross-references between the documents resolve.
 *
 * The text is scanned rather than parsed. A parser for five Markdown dialects plus
 * OpenAPI would be a dependency and a second thing to keep true; a scan that is slightly
 * over-eager fails loudly and is fixed in one line.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { EVENT_NAMES } from './events.ts';

const specDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec');
const read = (name: string) => readFileSync(join(specDir, name), 'utf8');

const errorsMd = read('errors.md');
const ledgerMd = read('ledger.md');
const dataModelMd = read('data-model.md');
const eventsMd = read('events.md');
const openapi = read('openapi.yaml');

/** Codes from the `| \`code\` | 401 | ... |` rows in errors.md §3 onward. */
function errorCodeTable(): Map<string, number> {
  const codes = new Map<string, number>();
  const row = /^\|\s*`([a-z][a-z0-9_]{2,63})`\s*\|\s*(\d{3})\s*\|/gm;
  let match: RegExpExecArray | null;
  while ((match = row.exec(errorsMd)) !== null) {
    codes.set(match[1]!, Number(match[2]));
  }
  return codes;
}

const CODES = errorCodeTable();

/**
 * `validation_failed` field codes from §4. They are codes a client switches on, but they
 * live inside `details.fields[].code` rather than at the top level, so they are not in
 * the status tables.
 */
const FIELD_CODES = new Set(
  (/field codes, fixed set:([^.]+)\./.exec(errorsMd)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim().replace(/[`\n]/g, ''))
    .filter((s) => /^[a-z][a-z0-9_]+$/.test(s)),
);

const VALID_STATUSES = new Set([
  400, 401, 402, 403, 404, 405, 409, 410, 412, 413, 415, 422, 429, 451, 500, 501, 502, 503,
]);

describe('errors.md', () => {
  test('declares a substantial taxonomy', () => {
    assert.ok(CODES.size >= 60, `only found ${CODES.size} codes — did the table format change?`);
  });

  test('every code matches the stable-code pattern', () => {
    for (const code of CODES.keys()) {
      assert.match(code, /^[a-z][a-z0-9_]{2,63}$/, code);
    }
  });

  test('every code maps to a status this product actually uses', () => {
    for (const [code, status] of CODES) {
      assert.ok(VALID_STATUSES.has(status), `${code} maps to ${status}, which §11 does not list`);
    }
  });

  test('no code is listed twice with two statuses', () => {
    const duplicates = [...errorsMd.matchAll(/^\|\s*`([a-z][a-z0-9_]{2,63})`\s*\|\s*(\d{3})\s*\|/gm)];
    const seen = new Map<string, number>();
    for (const m of duplicates) {
      const code = m[1]!;
      const status = Number(m[2]);
      const prior = seen.get(code);
      assert.ok(prior === undefined || prior === status, `${code} is listed as both ${prior} and ${status}`);
      seen.set(code, status);
    }
  });

  test('the four money-guarantee cases are all present', () => {
    for (const code of ['spend_cap_exceeded', 'insufficient_balance', 'instance_start_failed', 'output_failed']) {
      assert.ok(CODES.has(code), `${code} is missing from the taxonomy`);
    }
    assert.equal(CODES.get('spend_cap_exceeded'), 402, 'a spend cap is money, not traffic');
    assert.equal(CODES.get('insufficient_balance'), 402);
    assert.equal(CODES.get('instance_start_failed'), 409);
    assert.equal(CODES.get('output_failed'), 502);
  });

  test('each of those four states what the ledger did', () => {
    // The Ledger column is the promise. "none" means not one posting was written.
    assert.match(errorsMd, /`spend_cap_exceeded`[^\n]*\*\*none\*\*/);
    assert.match(errorsMd, /`insufficient_balance`[^\n]*\*\*none\*\*/);
    assert.match(errorsMd, /`instance_start_failed`[^\n]*\*\*none\*\*/);
    assert.match(errorsMd, /`output_failed`[^\n]*\*\*reversed\*\*/);
  });

  test('the idempotency codes exist, including the one for a reused key', () => {
    for (const code of [
      'idempotency_key_required',
      'idempotency_key_malformed',
      'idempotency_key_reuse',
      'idempotency_request_in_flight',
    ]) {
      assert.ok(CODES.has(code), code);
    }
  });

  test('payout codes are named payout, not refund', () => {
    // refund() credits a balance; a payout debits it. Two names on purpose.
    assert.ok(CODES.has('payout_blocked_machine_running'));
    assert.ok(CODES.has('payout_exceeds_refundable'));
    assert.equal(CODES.has('refund_blocked_machine_running'), false);
  });
});

describe('openapi.yaml agrees with errors.md', () => {
  /**
   * Codes named in the OpenAPI prose. Only matches backticked snake_case words that are
   * already known codes or look exactly like one, which keeps field names and header
   * names out of the result.
   */
  function codesMentioned(): Set<string> {
    const found = new Set<string>();
    for (const m of openapi.matchAll(/`([a-z][a-z0-9_]{2,63})`/g)) {
      const word = m[1]!;
      if (!word.includes('_')) continue;
      // A field of the error envelope is not an error code. `retry_after_seconds`,
      // `request_id` and the rest are defined in errors.md §1 as the envelope's own
      // shape, so a description that explains when one of them is set is prose about
      // the envelope, not a code this document names.
      if (ENVELOPE_FIELDS.has(word)) continue;
      if (CODES.has(word)) found.add(word);
      // A snake_case word in a "Codes:" list that is not a known code is the failure
      // this test is for.
      else if (/Codes?:[^\n]*`/.test(openapi.slice(Math.max(0, m.index - 220), m.index + 2))) {
        found.add(word);
      }
    }
    return found;
  }

  /** The error envelope's own fields, per `errors.md` §1. Not codes. */
  const ENVELOPE_FIELDS = new Set([
    'retry_after_seconds',
    'request_id',
    'error_code',
    'idempotent_replay',
  ]);

  test('the field codes were parsed, so the next assertion means something', () => {
    assert.ok(FIELD_CODES.has('not_an_integer'), 'a money value sent as a decimal has its own field code');
    assert.ok(FIELD_CODES.size >= 10, `only parsed ${FIELD_CODES.size} field codes`);
  });

  test('every code the contract names is in the taxonomy', () => {
    const unknown = [...codesMentioned()].filter((c) => !CODES.has(c) && !FIELD_CODES.has(c));
    assert.deepEqual(unknown, [], 'openapi.yaml names codes that errors.md does not define');
  });

  test('the contract names a substantial share of the taxonomy', () => {
    const mentioned = codesMentioned();
    assert.ok(mentioned.size >= 40, `only ${mentioned.size} codes appear in the contract`);
  });

  test('every status used in the contract is one §11 permits', () => {
    const statuses = new Set<number>();
    for (const m of openapi.matchAll(/^\s{8}'(\d{3})':$/gm)) statuses.add(Number(m[1]));
    for (const status of statuses) {
      if (status >= 200 && status < 300) continue;
      assert.ok(VALID_STATUSES.has(status), `${status} is not in the status table`);
    }
  });

  test('the five spec documents all exist and cross-reference each other', () => {
    for (const doc of [errorsMd, ledgerMd, dataModelMd, eventsMd]) {
      assert.match(doc, /\.md\)/, 'every spec document links to at least one sibling');
    }
    assert.match(openapi, /spec\/ledger\.md/);
    assert.match(openapi, /spec\/errors\.md/);
    assert.match(openapi, /spec\/data-model\.md/);
    assert.match(openapi, /spec\/events\.md/);
  });
});

describe('events.md agrees with the harness bus', () => {
  /**
   * Names from §3 and §4 only. §5 lists what is deliberately *not* an event, in a table
   * of the same shape, so the scan stops before it.
   */
  function documentedNames(): Set<string> {
    const cut = eventsMd.indexOf('## 5. What is deliberately not an event');
    assert.ok(cut > 0, 'events.md §5 heading moved; this scan needs updating');
    const body = eventsMd.slice(0, cut);
    const found = new Set<string>();
    for (const m of body.matchAll(/^\|\s*`([a-z]+\.[a-z_]+)`\s*\|/gm)) found.add(m[1]!);
    return found;
  }

  test('every documented name is in EVENT_NAMES', () => {
    const extra = [...documentedNames()].filter((n) => !(EVENT_NAMES as readonly string[]).includes(n));
    assert.deepEqual(extra, [], 'events.md documents names the bus does not accept');
  });

  test('every name in EVENT_NAMES is documented', () => {
    const documented = documentedNames();
    const missing = EVENT_NAMES.filter((n) => !documented.has(n));
    assert.deepEqual(missing, [], 'the bus accepts names events.md does not document');
  });

  test('the producer/consumer matrix covers every name', () => {
    for (const name of EVENT_NAMES) {
      const row = new RegExp(`^\\|\\s*\`${name.replace('.', '\\.')}\`\\s*\\|.*\\*\\*P\\*\\*`, 'm');
      assert.match(eventsMd, row, `${name} has no producer in the §4 matrix`);
    }
  });

  test('the names deliberately left out are listed, so nobody adds them back', () => {
    for (const absent of ['meter.ticked', 'wallet.created', 'receipt.sealed']) {
      assert.ok(eventsMd.includes(absent), `${absent} should be in the "not an event" table`);
      assert.equal(
        (EVENT_NAMES as readonly string[]).includes(absent),
        false,
        `${absent} is listed as not an event but the bus accepts it`,
      );
    }
  });
});

describe('no float holds money, in any document', () => {
  test('the schema has no numeric, decimal, real, double or money column', () => {
    const banned = /\b(numeric|decimal|real|double precision|money)\b\s*(\(|,|\n|$)/gi;
    const offenders: string[] = [];
    for (const line of dataModelMd.split('\n')) {
      // Prose may discuss the ban; only DDL lines matter, and those are indented
      // declarations inside a fenced block.
      if (!/^\s{2,}[a-z_]+\s+/.test(line)) continue;
      if (banned.test(line)) offenders.push(line.trim());
      banned.lastIndex = 0;
    }
    assert.deepEqual(offenders, [], 'a float column in the schema is a defect, not a rounding quirk');
  });

  test('every _uc column in the schema is a 64-bit integer', () => {
    const offenders: string[] = [];
    for (const line of dataModelMd.split('\n')) {
      const m = /^\s{2,}([a-z_]*_uc(?:_per_[a-z_]+)?)\s+([a-z0-9 ()]+)/.exec(line);
      if (!m) continue;
      const type = m[2]!.trim();
      if (!/^(bigint|integer)\b/.test(type)) offenders.push(`${m[1]}: ${type}`);
    }
    assert.deepEqual(offenders, [], 'every money column is bigint');
  });

  test('the contract declares no floating-point format anywhere', () => {
    assert.doesNotMatch(openapi, /format:\s*(float|double)/);
  });

  test('every _uc field in the contract is typed integer', () => {
    // Each `*_uc:` property either $refs a micro-credit schema or declares an integer
    // type within the next few lines.
    const offenders: string[] = [];
    const lines = openapi.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s+([a-z_]+_uc):\s*$/.exec(lines[i]!);
      if (!m) continue;
      const window = lines.slice(i + 1, i + 6).join('\n');
      const ok = /MicroCredits|type:\s*(\[?integer|integer)/.test(window);
      if (!ok) offenders.push(`${m[1]} at line ${i + 1}`);
    }
    assert.deepEqual(offenders, [], 'a money field in the contract must be an integer');
  });

  test('ledger.md forbids Math.round and offers no rounding helper', () => {
    assert.match(ledgerMd, /There is no `roundAmount`/);
    assert.match(ledgerMd, /`Math\.round`/);
  });
});

describe('one spelling for a field, in every document', () => {
  /*
   * Money fields are spelled in snake case in every document, including inside the
   * hashed leaf. If the documents disagreed, a decimal could pass the edge check under
   * one spelling:
   *
   *     refused    cost_basis.rate_uc_per_hour = 2.5
   *     accepted   the same field spelled in camelCase = 2.5
   *
   * and reach a jsonb column that keeps it as a float, from which charges are
   * recomputed. Two guards hold this: this test, over the documents, and
   * `isQuantityField`, which covers both spellings so the edge check cannot be defeated
   * by a rename.
   */
  const documents = ['ledger.md', 'data-model.md', 'errors.md', 'events.md', 'openapi.yaml'];

  /**
   * Field names that belong to somebody else's standard.
   *
   * The one exception to the casing rule is a category: a field whose spelling is
   * defined by an external standard cannot be renamed. `validAfter` and `validBefore`
   * are EIP-3009's, and the EIP-712 digest is computed over those exact names and
   * types, so renaming them would change the digest and make every signature fail
   * verification.
   *
   * Adding a member means naming the standard that defines it. The test below also
   * requires the document to explain itself where these appear, so this cannot become
   * an allowlist for camelCase in general.
   */
  const EXTERNALLY_DEFINED = new Map([
    ['validAfter', 'EIP-3009 TransferWithAuthorization'],
    ['validBefore', 'EIP-3009 TransferWithAuthorization'],
  ]);

  test('the externally-defined names are explained where they appear', () => {
    const openapi = readFileSync(join(specDir, 'openapi.yaml'), 'utf8');
    for (const name of EXTERNALLY_DEFINED.keys()) {
      if (!openapi.includes(`"${name}"`)) continue;
      assert.match(
        openapi,
        /The keys inside `authorization` are EIP-3009's, not ours/,
        `${name} appears with no statement of whose standard defines it`,
      );
      assert.match(openapi, /would change the digest/, 'and why it cannot be renamed');
    }
  });

  test('no quoted field name in any spec is camelCase', () => {
    // A quoted `"name":` in these documents is data — a JSON example, a schema property,
    // an event payload. TypeScript identifiers in the pseudocode are unquoted and are
    // left alone: `charge({ amountUc })` is an in-process call, not a field on the wire.
    const offenders: string[] = [];
    for (const file of documents) {
      const text = readFileSync(join(specDir, file), 'utf8');
      text.split('\n').forEach((line, i) => {
        for (const match of line.matchAll(/"([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)"\s*:/g)) {
          if (EXTERNALLY_DEFINED.has(match[1] as string)) continue;
          offenders.push(`${file}:${i + 1} "${match[1]}"`);
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `camelCase field names in the spec: ${offenders.join(', ')}`,
    );
  });

  test('cost_basis is spelled the same in all four places it appears', () => {
    // It appears in the type that defines it, in the column that stores it, in the
    // receipt leaf that hashes it and in the event that carries it: four documents, one
    // spelling.
    const places = [
      ['ledger.md', /rate_uc_per_hour: number; seconds_from: number; seconds_to: number/],
      ['data-model.md', /"unit":"second","rate_uc_per_hour":210000,"seconds_from":0,"seconds_to":9/],
      ['data-model.md', /"unit": "second", "rate_uc_per_hour": 210000, "seconds_from": 0, "seconds_to": 9/],
      [
        'events.md',
        /"cost_basis": \{ "unit": "second", "rate_uc_per_hour": 210000, "seconds_from": 0, "seconds_to": 9 \}/,
      ],
    ] as const;
    for (const [file, pattern] of places) {
      assert.match(readFileSync(join(specDir, file), 'utf8'), pattern, `${file}`);
    }
  });

  test('the rule itself is written down, as a category and not a list', () => {
    /*
     * An exemption says "this field is special"; a category says "this kind of thing
     * cannot have the defect". The document must state the rule as a category.
     */
    const ledger = readFileSync(join(specDir, 'ledger.md'), 'utf8');
    assert.match(ledger, /A field that crosses a boundary is `snake_case`/);
    assert.match(ledger, /An in-process identifier is not a field/);
    assert.match(ledger, /can disagree with something/);
    assert.match(ledger, /category.*rule, not an exemption for particular names/s);
  });

  test('and the hashed leaf is the snake spelling, so a proof can be recomputed', () => {
    // The leaf uses the same spelling as every other document, so a reader can recompute
    // a proof from the published field names.
    const dataModel = readFileSync(join(specDir, 'data-model.md'), 'utf8');
    assert.equal(/rateUcPerHour/.test(dataModel), false, 'the leaf example is still camel');
  });
});

describe('the rules that cross every module are written down once', () => {
  test('ledger.md states the six rules and the fourteen invariants', () => {
    assert.match(ledgerMd, /## 1\. The six rules/);
    for (let i = 1; i <= 14; i += 1) {
      assert.match(ledgerMd, new RegExp(`\\|\\s*I${i}\\s*\\|`), `invariant I${i} is missing`);
    }
  });

  test('the micro-credit is defined once and only once', () => {
    assert.match(ledgerMd, /1 micro-credit\s*= 1\/1,000,000 credit = \$0\.000001/);
  });

  test('the lock order is fixed and global', () => {
    assert.match(ledgerMd, /Lock order, fixed and global/);
  });

  test('the idempotency keys each caller must use are enumerated', () => {
    for (const key of ['meter:<instance_id>:<tick_seq>', 'output:<output_id>', 'deposit:<chain_id>:<tx_hash>:<log_index>']) {
      assert.ok(ledgerMd.includes(key), `${key} is not in §6.5`);
    }
  });

  test('the booking hooks are reserved without being implemented', () => {
    assert.match(ledgerMd, /## 13\. Reserved for bookings/);
    assert.match(dataModelMd, /## 10\. Reserved for bookings/);
    assert.match(ledgerMd, /rejects it with\s*\n?\s*`not_implemented`/);
  });

  test('the migration rules forbid editing an applied migration', () => {
    assert.match(dataModelMd, /Immutable once applied/);
    assert.match(dataModelMd, /refuses to start/);
  });
});
