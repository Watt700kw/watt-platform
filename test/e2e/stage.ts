/**
 * Stages, so a failure says which part of the journey broke and what it expected.
 *
 * An end-to-end run that fails with `expected 525 to equal 530` says little. One that
 * says
 *
 *     stage 4 of 9 — stop the machine and the meter
 *       expected  the final tick to bring the total to owed(rate, 9) = 525 uc
 *       found     520 uc after 2 ticks
 *       see       spec/ledger.md §3.1, the cumulative-then-difference rule
 *
 * says where to look.
 */

export type StageResult = {
  index: number;
  name: string;
  ok: boolean;
  notes: string[];
  failure: { expected: string; found: string; see: string } | null;
  ms: number;
};

export class StageFailed extends Error {
  readonly stage: string;
  readonly expected: string;
  readonly found: string;
  readonly see: string;

  constructor(stage: string, expected: string, found: string, see: string) {
    super(
      `stage "${stage}" failed\n` +
        `  expected  ${expected}\n` +
        `  found     ${found}\n` +
        `  see       ${see}`,
    );
    this.name = 'StageFailed';
    this.stage = stage;
    this.expected = expected;
    this.found = found;
    this.see = see;
  }
}

export type Stage = {
  /** Records something true, for the transcript. */
  note(text: string): void;
  /**
   * Asserts, with the words a reader needs. `see` names the rule, so the person reading
   * the failure does not have to find it.
   */
  expect(condition: boolean, expected: string, found: string, see: string): void;
  /** `expect` for two values, with the comparison rendered for you. */
  expectEqual(actual: unknown, wanted: unknown, what: string, see: string): void;
};

export class Journey {
  private readonly results: StageResult[] = [];
  private index = 0;
  readonly total: number;

  constructor(total: number) {
    this.total = total;
  }

  async stage(name: string, body: (stage: Stage) => void | Promise<void>): Promise<void> {
    this.index += 1;
    const index = this.index;
    const notes: string[] = [];
    const started = Date.now();

    const api: Stage = {
      note(text) {
        notes.push(text);
      },
      expect(condition, expected, found, see) {
        if (!condition) throw new StageFailed(name, expected, found, see);
      },
      expectEqual(actual, wanted, what, see) {
        if (actual !== wanted) {
          throw new StageFailed(name, `${what} to be ${String(wanted)}`, String(actual), see);
        }
      },
    };

    try {
      await body(api);
      this.results.push({ index, name, ok: true, notes, failure: null, ms: Date.now() - started });
    } catch (error: unknown) {
      const failure =
        error instanceof StageFailed
          ? { expected: error.expected, found: error.found, see: error.see }
          : { expected: 'the stage to complete', found: String((error as Error).message ?? error), see: '(unexpected error)' };
      this.results.push({ index, name, ok: false, notes, failure, ms: Date.now() - started });
      throw new StageFailed(
        name,
        failure.expected,
        failure.found,
        `${failure.see}\n\n${this.transcript()}`,
      );
    }
  }

  /** The journey so far, as a reader would want it. */
  transcript(): string {
    const lines: string[] = ['journey transcript:'];
    for (const r of this.results) {
      lines.push(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.index}/${this.total}  ${r.name}  (${r.ms}ms)`);
      for (const note of r.notes) lines.push(`         ${note}`);
      if (r.failure !== null) {
        lines.push(`         expected  ${r.failure.expected}`);
        lines.push(`         found     ${r.failure.found}`);
        lines.push(`         see       ${r.failure.see.split('\n')[0]}`);
      }
    }
    return lines.join('\n');
  }

  get completed(): number {
    return this.results.filter((r) => r.ok).length;
  }
}
