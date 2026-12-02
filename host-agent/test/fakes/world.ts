/**
 * The shared state of the fake executables: one JSON file per test machine, read and
 * written under a lock by every fake invocation, and a log of every call made.
 *
 * The fakes are real programs on the agent's `PATH`, run through `execFile` exactly as the
 * real ones would be, so a test sees the argument arrays the agent actually passes — not
 * what a mock of the agent's own functions was told.
 */

import { appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FakeGpu = {
  index: number;
  uuid: string;
  name: string;
  memoryMib: number;
  pci: string;
  driver: string;
  mig: string;
  temperature: number;
  utilization: number;
  memoryUsedMib: number;
  /** Uncorrectable ECC errors over the card's life; null is "[N/A]", as on consumer cards. */
  ecc: number | null;
  remapFailed: boolean;
};

export type FakeContainer = {
  id: string;
  name: string;
  labels: Record<string, string>;
  status: 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
  exitCode: number;
  oomKilled: boolean;
  pid: number;
  ip: string;
  image: string;
  publish: string[];
  args: string[];
};

export type FakeState = {
  gpus: FakeGpu[];
  cuda: string;
  smiFails: boolean;
  apps: { uuid: string; pid: number }[];
  toolkit: string | null;
  info: Record<string, unknown>;
  images: string[];
  pullable: string[];
  containers: FakeContainer[];
  networks: { name: string; driver: string; options: Record<string, string>; enableIPv6: boolean }[];
  /** The next `docker run --detach` fails with this. */
  runFailure: { stderr: string; code: number } | null;
  check: { mode: 'ok' | 'fail' | 'garbage' | 'wrong_nonce'; memoryBytes: number; scrubbedBytes: number };
  iptables: Record<string, string[][]>;
  ip6tables: Record<string, string[][]>;
  iptablesFails: boolean;
  next: number;
};

export type Call = { readonly tool: string; readonly args: readonly string[]; readonly stdin?: string };

export function statePath(dir: string): string {
  return join(dir, 'state.json');
}

export function callsPath(dir: string): string {
  return join(dir, 'calls.jsonl');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How a fake ends: thrown from anywhere, so the state is still written back. */
export class Exit {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(code: number, stdout = '', stderr = '') {
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export function exit(code: number, stdout = '', stderr = ''): never {
  throw new Exit(code, stdout, stderr);
}

/** Runs `change` on the state under an exclusive lock and writes the result back, however it ends. */
export function withState<T>(dir: string, change: (state: FakeState) => T): T {
  const lock = join(dir, 'state.lock');
  for (let attempt = 0; ; attempt += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (attempt > 2_000) throw new Error('fake state lock stuck');
      sleepSync(2);
    }
  }
  try {
    const state = JSON.parse(readFileSync(statePath(dir), 'utf8')) as FakeState;
    try {
      return change(state);
    } finally {
      writeFileSync(statePath(dir), JSON.stringify(state, null, 1));
    }
  } finally {
    rmdirSync(lock);
  }
}

/** Runs a fake's body and turns its `Exit` into the process's output and status. */
export function main(body: () => void): void {
  try {
    body();
    process.exitCode = 0;
  } catch (error: unknown) {
    if (!(error instanceof Exit)) throw error;
    if (error.stdout !== '') process.stdout.write(error.stdout);
    if (error.stderr !== '') process.stderr.write(error.stderr);
    process.exitCode = error.code;
  }
}

export function record(dir: string, call: Call): void {
  appendFileSync(callsPath(dir), `${JSON.stringify(call)}\n`);
}

/** Reads the arguments a fake was run with: the state directory first, then the tool's own. */
export function fakeArgs(): { readonly dir: string; readonly args: string[] } {
  const [, , dir = '', ...args] = process.argv;
  return { dir, args };
}

