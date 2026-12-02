/**
 * The shipped sanctions stub, behind the vendor interface.
 *
 * Two kinds of screening are needed, and they are different products:
 *
 *   1. Direct list matching. Is this address on a sanctions list? OFAC publishes the
 *      SDN list with specific crypto addresses on it, and the EU, UK and UN publish
 *      equivalents. This is a download-and-compare problem, and `DenylistProvider`
 *      solves it: given a loaded list, it is correct.
 *   2. Indirect exposure. Is this address near a sanctioned one: some number of hops
 *      away, through a mixer, or out of a flagged exchange? This needs a
 *      chain-analytics vendor and cannot be done from a list. `DenylistProvider`
 *      returns `clear` for anything not on its list, so indirect exposure is not
 *      screened at all by the stub. That is the gap the vendor fills: `GATES.md` V-2.
 *
 * A denylist alone is a real control that catches the direct case. It is not complete
 * sanctions screening and must not be described as such.
 */

import type { SanctionsFinding, SanctionsProvider, SanctionsStatus } from './types.ts';
import { normaliseAddress } from '../types.ts';
import type { Clock } from '../types.ts';
import { systemClock } from '../types.ts';

export type DenylistConfig = {
  /**
   * Addresses on a sanctions list. Lowercased on load.
   *
   * Empty by default. Real OFAC addresses committed to the repository would be a stale
   * copy of a list that changes, presented as authoritative. The list is loaded from
   * the published source at deploy, and `GATES.md` G-18 is the gate that checks it. An
   * empty list carries an explicit `listVersion` of `'empty'`, so it cannot be mistaken
   * for coverage.
   */
  blocked: Iterable<string>;
  /** Addresses with indirect exposure, where a chain-analytics vendor would say `flagged`. */
  flagged: Iterable<string>;
  /** Recorded on every finding, so a determination can be traced to a list state. */
  listVersion: string;
  clock: Clock;
};

export class DenylistProvider implements SanctionsProvider {
  readonly name = 'watt-denylist';
  readonly #blocked: Set<string>;
  readonly #flagged: Set<string>;
  readonly #listVersion: string;
  readonly #clock: Clock;

  constructor(config: Partial<DenylistConfig> = {}) {
    this.#blocked = new Set([...(config.blocked ?? [])].map(normaliseAddress));
    this.#flagged = new Set([...(config.flagged ?? [])].map(normaliseAddress));
    this.#listVersion = config.listVersion ?? 'empty';
    this.#clock = config.clock ?? systemClock;
  }

  async screen(address: string, _chainId: number, _signal: AbortSignal): Promise<SanctionsFinding> {
    const key = normaliseAddress(address);
    const status: SanctionsStatus = this.#blocked.has(key)
      ? 'blocked'
      : this.#flagged.has(key)
        ? 'flagged'
        : 'clear';
    return {
      status,
      matched: status === 'clear' ? [] : [`${this.name}:${this.#listVersion}`],
      providerRef: null,
      checkedAtMs: this.#clock.nowMs(),
    };
  }

  /** True when this deployment is running with no list loaded. `GATES.md` G-18. */
  isEmpty(): boolean {
    return this.#blocked.size === 0 && this.#flagged.size === 0;
  }
}

/** Test double: scriptable, including failures. */
export class ScriptedSanctionsProvider implements SanctionsProvider {
  readonly name = 'scripted';
  #byAddress = new Map<string, SanctionsStatus>();
  #failure: string | null = null;
  #hang = false;
  readonly #clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
  }

  set(address: string, status: SanctionsStatus): this {
    this.#byAddress.set(normaliseAddress(address), status);
    return this;
  }

  fail(message: string): this {
    this.#failure = message;
    return this;
  }

  hang(): this {
    this.#hang = true;
    return this;
  }

  async screen(address: string, _chainId: number, signal: AbortSignal): Promise<SanctionsFinding> {
    if (this.#failure !== null) throw new Error(this.#failure);
    if (this.#hang) {
      return new Promise<never>((_r, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const status = this.#byAddress.get(normaliseAddress(address)) ?? 'clear';
    return {
      status,
      matched: status === 'clear' ? [] : ['scripted'],
      providerRef: 'scripted-1',
      checkedAtMs: this.#clock.nowMs(),
    };
  }
}
