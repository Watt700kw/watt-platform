/**
 * What a check needs in order to run, and what to do when it is missing.
 *
 * A missing tool is a skip on a developer's machine and a failure in CI. Locally,
 * skipping is right: work on the ledger should not be blocked for want of a browser. In
 * CI a check that cannot run must fail, because a gate that silently cannot run reports
 * success for a guarantee nobody checked.
 *
 * Every environment-dependent check in this repository goes through here, so there is one
 * place to read for what CI must provide, and one answer for what happens when it does
 * not.
 */

/** True when running under CI. `CI=false` counts as not CI, as the convention expects. */
export function isCI(): boolean {
  const value = (process.env['CI'] ?? '').toLowerCase();
  return value !== '' && value !== 'false' && value !== '0';
}

/** A check that cannot run, with what to do about it. */
export class EnvironmentMissing extends Error {
  // Written out rather than declared as constructor parameters: `erasableSyntaxOnly` is
  // on, because Node strips types rather than compiling them, and a parameter property
  // is syntax that has to be compiled.
  readonly what: string;
  readonly fix: string;

  constructor(what: string, fix: string) {
    super(
      `${what}\n\n  Fix: ${fix}\n\n` +
        `  This is a failure rather than a skip because CI is set. A check that cannot run\n` +
        `  reports green, which is worse than no check: it is a guarantee nobody verified.\n` +
        `  See test/harness/environment.ts.`,
    );
    this.what = what;
    this.fix = fix;
    this.name = 'EnvironmentMissing';
  }
}

/**
 * A reason to skip a suite or, under CI, a thrown error that fails the file.
 *
 * `node:test` has no way for a skipped test to fail, and a skip looks like a pass in a
 * log. Throwing at module scope fails the file, names what was missing, and says how to
 * provide it.
 *
 *     const skip = siteExists() ? false : skipOrFail('no page at …', 'add the page');
 */
export function skipOrFail(what: string, fix: string): string {
  if (isCI()) throw new EnvironmentMissing(what, fix);
  return what;
}

/**
 * Whether a module resolves, without importing it for its side effects.
 *
 * Used for `playwright`, so that a missing module is a reported skip or failure rather
 * than a crash in the middle of a suite.
 */
export function canResolve(specifier: string, from: ImportMeta): boolean {
  try {
    // import.meta.resolve throws for a specifier that cannot be resolved.
    from.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

/**
 * The exit code for a check that could not run.
 *
 * 2 means "could not run" and 1 means "found something wrong", which ask for different
 * actions. Under CI there is only one action: the run fails. `check-site.ts` and
 * `check-schema.ts` both call this rather than deciding for themselves.
 */
export function couldNotRun(message: string, fix: string): number {
  if (isCI()) {
    console.error(`${message}\n\n  Fix: ${fix}\n`);
    console.error(
      'Failing rather than reporting "could not run", because CI is set. A gate that\n' +
        'cannot run reports green — and this one did, for hours, while nothing checked the\n' +
        'page at all. See test/harness/environment.ts.',
    );
    return 1;
  }
  console.error(`${message}\n\n  Fix: ${fix}`);
  return 2;
}
