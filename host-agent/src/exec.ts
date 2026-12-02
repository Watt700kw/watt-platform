/**
 * The one place the agent runs another program.
 *
 * Every external command goes through `child_process.execFile` with an argument array and
 * `shell: false`: nothing is ever placed in a shell string, so no value — from the
 * platform, from the engine, from the driver — can become a command. The program is named
 * from a fixed list (§6.1's table, and nothing else), never from a value the platform sent,
 * and each argument is a separate `argv` element that reaches the program byte for byte.
 *
 * Children get an environment of their own rather than the agent's: a `PATH`, the engine
 * CLI's config directory and a fixed locale, so their output parses the same everywhere and
 * nothing else the agent's process holds is handed to anything it runs.
 */

import { execFile, type ExecFileException } from 'node:child_process';

/** The programs this agent runs, by the names of the executables it calls. */
export const COMMANDS = ['docker', 'nvidia-smi', 'nvidia-ctk', 'nvidia-container-cli', 'iptables', 'ip6tables', 'tc'] as const;

export type Command = (typeof COMMANDS)[number];

export type ExecResult = {
  /** Exited 0. */
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The program is not installed (not on the `PATH`). */
  readonly missing: boolean;
};

export type RunOptions = {
  readonly timeoutMs?: number;
  /** Written to the program's standard input, which is then closed. */
  readonly input?: string;
  /** The most output kept from each stream before the program is killed. */
  readonly maxBytes?: number;
};

export type Runner = (command: Command, args: readonly string[], options?: RunOptions) => Promise<ExecResult>;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A runner whose children see exactly `env`. `env.PATH` is where commands are looked up:
 * Node resolves the program on the `PATH` of the environment it is given.
 */
export function createRunner(env: Readonly<Record<string, string>>): Runner {
  const childEnv = { ...env, LANG: 'C', LC_ALL: 'C' };
  return (command, args, options = {}) =>
    new Promise<ExecResult>((resolve, reject) => {
      if (!(COMMANDS as readonly string[]).includes(command)) {
        reject(new Error(`not a command this agent runs: ${command}`));
        return;
      }
      for (const arg of args) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          reject(new Error(`an argument to ${command} is not a plain string`));
          return;
        }
      }
      const child = execFile(
        command,
        [...args],
        {
          env: childEnv,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: options.maxBytes ?? DEFAULT_MAX_BYTES,
        },
        (error: ExecFileException | null, stdout: string, stderr: string) => {
          if (error === null) {
            resolve({ ok: true, code: 0, stdout, stderr, timedOut: false, missing: false });
            return;
          }
          const missing = error.code === 'ENOENT';
          const timedOut = error.killed === true && error.signal === 'SIGKILL';
          resolve({
            ok: false,
            code: typeof error.code === 'number' ? error.code : null,
            stdout: stdout ?? '',
            stderr: stderr === '' || stderr === undefined ? error.message : stderr,
            timedOut,
            missing,
          });
        },
      );
      child.stdin?.on('error', () => {
        /* A program that exits without reading its input closes the pipe under us; its
         * exit status is the answer, not this. */
      });
      if (options.input !== undefined) child.stdin?.end(options.input);
      else child.stdin?.end();
    });
}
