/**
 * Object storage for a delivered output, and the quarantine store beside it.
 *
 * Two in-process implementations. `MemoryObjectStore` is what the tests and a
 * single-node development server use. A real deployment swaps in another store behind
 * the same interface, which is why `createOutput` never names a storage system.
 *
 * `NullQuarantineStore` throws, like the safety module's `NullIncidentStore`.
 * `GATES.md` §1.2 ranks a control by whether its absence is loud or silent, and a
 * quarantine store that silently discarded a Tier 1 preservation would destroy
 * material the operator is legally required to keep. A deployment with no quarantine
 * configured fails on its first Tier 1 hit instead.
 */

import { createHash } from 'node:crypto';

import type { ObjectStore, QuarantineStore } from './ports.ts';

/**
 * The storage key for an output's bytes.
 *
 * Derived from the output id, so a key cannot address an object belonging to another
 * output: the id is a prefixed ULID the caller never chooses. The content type's
 * extension is not part of the key. The content type is a column, and repeating it in
 * the key would let the two disagree.
 */
export function storageKeyFor(outputId: string): string {
  return `outputs/${outputId.slice(0, 7)}/${outputId}`;
}

export class MemoryObjectStore implements ObjectStore {
  readonly #objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.#objects.set(key, { bytes: Uint8Array.from(bytes), contentType });
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const found = this.#objects.get(key);
    return found === undefined
      ? null
      : { bytes: Uint8Array.from(found.bytes), contentType: found.contentType };
  }

  async delete(key: string): Promise<boolean> {
    return this.#objects.delete(key);
  }

  /** For tests: how many objects are stored. Not part of `ObjectStore`. */
  get size(): number {
    return this.#objects.size;
  }

  /** For tests: the keys, sorted. Not part of `ObjectStore`. */
  keys(): string[] {
    return [...this.#objects.keys()].toSorted();
  }
}

export type PreservedRecord = Parameters<QuarantineStore['preserve']>[0];

/**
 * An in-process quarantine, for tests and for a development server.
 *
 * The `QuarantineStore` interface has no `get`, `list` or other reader. The two
 * accessors below are on the class, not on the interface, and the delivery path is
 * handed the interface. `gates.test.ts` asserts that `src/outputs` reads neither of
 * them outside a test file, which a type alone cannot enforce.
 */
export class MemoryQuarantineStore implements QuarantineStore {
  readonly #records: PreservedRecord[] = [];

  async preserve(record: PreservedRecord): Promise<void> {
    this.#records.push({
      ...record,
      bytes: record.bytes === null ? null : Uint8Array.from(record.bytes),
    });
  }

  /** Test-only. */
  get preserved(): readonly PreservedRecord[] {
    return this.#records;
  }

  /** Test-only. */
  heldFor(outputId: string): PreservedRecord | undefined {
    return this.#records.find((record) => record.outputId === outputId);
  }
}

/**
 * The default when nothing is configured. Throws.
 *
 * `policy.md` §4.1: "A Tier 1 hit must be exempt from that sweep, moved to a quarantine
 * store the delivery path cannot read, and retained per counsel's instruction."
 * Discarding the material is not permitted, so this store fails loudly rather than
 * doing nothing.
 */
export class NullQuarantineStore implements QuarantineStore {
  async preserve(record: PreservedRecord): Promise<void> {
    throw new Error(
      `no quarantine store is configured, and output ${record.outputId} needs preserving ` +
        '(src/safety/policy.md §4.1, src/safety/GATES.md G-1). Configure one before ' +
        'serving generation traffic.',
    );
  }
}

/**
 * `outputs.prompt_digest`, a `char(64)`.
 *
 * SHA-256 of the prompt. It outlives the prompt itself: `spec/data-model.md` §6.2
 * keeps it so that a repeated abusive prompt is still recognisable to the safety
 * module without retaining everybody's text. It hashes exactly what the caller sent,
 * because hashing a trimmed prompt would make two different prompts collide.
 */
export function promptDigest(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}
