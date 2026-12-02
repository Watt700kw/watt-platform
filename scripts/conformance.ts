#!/usr/bin/env node
/**
 * Run the conformance suite against a server, from the command line.
 *
 * `test/harness/conformance.ts` is the library; this is its command-line entry point.
 *
 *     # the whole contract, against a local server
 *     node scripts/conformance.ts --base http://127.0.0.1:8787 --session $TOKEN
 *
 *     # only the compute operations
 *     node scripts/conformance.ts --base http://127.0.0.1:8787 --session $TOKEN --for compute
 *
 *     # include the mutating paths, only against a disposable environment
 *     node scripts/conformance.ts --base ... --session ... --for outputs --mutations
 *
 *     # against the mock, to see what a passing run looks like
 *     node scripts/conformance.ts --mock
 *
 * Exit code 0 when every checked operation conforms, 1 when the server and the contract
 * disagree, 2 when the run could not start.
 *
 * `--mutations` is off by default. With it on, this creates instances and outputs and
 * charges for them, which against production is real money.
 */

import { operations } from '../test/harness/contract.ts';
import { runConformance, formatReport, ServerUnreachable } from '../test/harness/conformance.ts';
import { startMock, SCENARIO_IDS } from '../test/harness/mock.ts';

/**
 * Which operations belong to each area of the system, by tag.
 *
 * Running one area's slice checks that part of a server without failing on routes
 * outside it.
 */
const AREA_TAGS: Record<string, string[]> = {
  api: ['auth', 'balance', 'keys', 'health'],
  compute: ['machines', 'instances', 'ssh'],
  outputs: ['models', 'outputs'],
  payments: ['topups', 'payouts', 'receipts'],
  agents: ['models', 'outputs', 'machines', 'instances', 'ssh', 'balance', 'receipts'],
  dashboard: ['auth', 'balance', 'keys', 'topups', 'payouts', 'machines', 'instances', 'ssh', 'models', 'outputs', 'receipts'],
  books: ['books'],
  hosts: ['hosts'],
};

function usage(): string {
  return [
    'Usage: node scripts/conformance.ts [options]',
    '',
    '  --base <url>      the server to check, e.g. http://127.0.0.1:8787',
    '  --mock            start the contract mock and check that instead of --base',
    '  --session <tok>   a session token the server accepts',
    '  --disposable <toks>  comma-separated tokens the run may burn. One is spent per',
    '                    operation that revokes the credential presenting it — today that',
    '                    is POST /v1/auth/logout and nothing else. Without one, that',
    '                    operation is skipped rather than taking the shared session down',
    '                    with it and failing everything after it as 401.',
    '  --key <tok>       an API key the server accepts',
    '  --for <area>      only the operations in an area with a preset',
    '  --only <ids>      comma-separated operationIds',
    '  --skip <ids>      comma-separated operationIds',
    '  --mutations       send mutating requests. Real money on a real server.',
    '  --require-promises  a product promise that could not be checked is a failure',
    '  --never-started <id>  an instance that was allocated and never answered',
    '  --failed-output <id>  an output that failed or was blocked',
    '  --json            machine-readable output',
    '',
    `  Areas with a preset: ${Object.keys(AREA_TAGS).join(', ')}`,
  ].join('\n');
}

/**
 * Progress lines. Under `--json` they go to stderr, so stdout carries only the JSON
 * document.
 */
function note(line: string): void {
  if (process.argv.includes('--json')) console.error(line);
  else console.log(line);
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) return '';
  return value;
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function list(name: string): string[] | undefined {
  const raw = arg(name);
  if (raw === undefined || raw === '') return undefined;
  return raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
}

async function main(): Promise<number> {
  if (has('help') || process.argv.length <= 2) {
    console.log(usage());
    return process.argv.length <= 2 ? 1 : 0;
  }

  const forArea = arg('for');
  let only = list('only');

  if (forArea !== undefined && forArea !== '') {
    const tags = AREA_TAGS[forArea];
    if (tags === undefined) {
      console.error(
        `conformance: no preset for "${forArea}". Known: ${Object.keys(AREA_TAGS).join(', ')}.\n` +
          `Use --only with operationIds instead, or add a preset to this script.`,
      );
      return 2;
    }
    const byTag = operations()
      .filter((op) => op.tags.some((t) => tags.includes(t)))
      .map((op) => op.operationId);
    only = only === undefined ? byTag : only.filter((id) => byTag.includes(id));
    note(`conformance: the ${forArea} slice — ${byTag.length} operation(s) across ${tags.join(', ')}`);
  }

  let baseUrl = arg('base');
  let stopMock: (() => Promise<void>) | null = null;

  if (has('mock')) {
    const mock = await startMock();
    baseUrl = mock.url;
    stopMock = mock.stop;
    note(`conformance: started the contract mock at ${mock.url}`);
    // The mock's own credentials, so --mock needs no tokens passed in.
    process.env['WATT_CONFORMANCE_SESSION'] = mock.sessionToken;
    process.env['WATT_CONFORMANCE_KEY'] = mock.apiKey;
    // The mock mints two sessions for the suite to burn, so --mock exercises logout
    // rather than skipping the one operation that revokes what it is holding.
    process.env['WATT_CONFORMANCE_DISPOSABLE'] = mock.disposableSessionTokens.join(',');
  }

  if (baseUrl === undefined || baseUrl === '') {
    console.error('conformance: --base <url> or --mock is required.\n');
    console.error(usage());
    return 2;
  }

  const sessionToken = arg('session') ?? process.env['WATT_CONFORMANCE_SESSION'];
  const apiKey = arg('key') ?? process.env['WATT_CONFORMANCE_KEY'];
  const mutations = has('mutations');

  // The product promises need a resource in a state the suite cannot create from
  // outside — it cannot make a provider fail to answer. Against the mock, use the
  // scenario resources it serves for exactly this.
  const neverStarted = arg('never-started') ?? (has('mock') ? SCENARIO_IDS.neverStartedInstance : undefined);
  const failedOutput = arg('failed-output') ?? (has('mock') ? SCENARIO_IDS.failedOutput : undefined);
  const pathValues: Record<string, string> = {};
  if (neverStarted !== undefined && neverStarted !== '') pathValues['instance_id'] = neverStarted;
  if (failedOutput !== undefined && failedOutput !== '') pathValues['output_id'] = failedOutput;

  const disposable =
    list('disposable') ??
    (process.env['WATT_CONFORMANCE_DISPOSABLE'] ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '')
      .slice(0, 8) ;

  if (mutations && !has('mock')) {
    note(
      'conformance: --mutations is on. This will create resources and charge for them. ' +
        'Point it at a disposable environment, never at production.',
    );
  }

  try {
    const report = await runConformance({
      baseUrl,
      ...(sessionToken === undefined || sessionToken === '' ? {} : { sessionToken }),
      ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }),
      allowMutations: mutations,
      requirePromises: has('require-promises'),
      ...(disposable === undefined ? {} : { disposableSessionTokens: disposable }),
      scenarios: {
        ...(neverStarted === undefined || neverStarted === '' ? {} : { neverStartedInstanceId: neverStarted }),
        ...(failedOutput === undefined || failedOutput === '' ? {} : { failedOutputId: failedOutput }),
      },
      ...(Object.keys(pathValues).length === 0 ? {} : { pathValues }),
      ...(only === undefined ? {} : { only }),
      ...(list('skip') === undefined ? {} : { skip: list('skip')! }),
    });

    if (has('json')) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(formatReport(report));
      if (report.skipped.length > 0 && !mutations) {
        console.log('');
        console.log(
          `conformance: ${report.skipped.length} operation(s) skipped. ` +
            `Add --mutations to include the ones that write, against a disposable environment.`,
        );
      }
    }

    const broken = report.promises.filter((p) => p.status === 'broken');
    if (broken.length > 0) {
      console.error('');
      console.error(
        `conformance: ${broken.length} PRODUCT PROMISE BROKEN. These are sentences on the ` +
          `website, not implementation details:`,
      );
      for (const p of broken) console.error(`  - ${p.promise}: ${p.detail}`);
    }

    /*
     * `unchecked` only. A promise whose operation is not in this run is `out_of_scope`
     * and does not fail `--require-promises`: both id-based promises route through
     * getInstance and getOutput, so `--for api` filters them out and no id could
     * satisfy them.
     */
    const unchecked = report.promises.filter((p) => p.status === 'unchecked');
    // Not under --json: a machine-readable mode emits only JSON on stdout.
    if (unchecked.length > 0 && !has('require-promises') && !has('json')) {
      console.log('');
      console.log(
        `conformance: ${unchecked.length} promise(s) could not be checked. Supply ` +
          `--never-started and --failed-output, and add --require-promises in CI so an ` +
          `unchecked promise fails rather than passing quietly.`,
      );
    }

    if (report.failures.length > 0) {
      console.error('');
      console.error(
        `conformance: ${report.failures.length} finding(s). Each one is a place your server and ` +
          `spec/openapi.yaml disagree, and the contract is the authority.`,
      );
      return 1;
    }
    if (report.checked === 0) {
      console.error('conformance: nothing was checked. Did --only or --for match any operation?');
      return 2;
    }
    return 0;
  } finally {
    if (stopMock !== null) await stopMock();
  }
}

try {
  process.exit(await main());
} catch (error: unknown) {
  if (error instanceof ServerUnreachable) {
    // One sentence rather than a stack trace: the server did not answer.
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}
