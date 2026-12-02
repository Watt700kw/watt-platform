/**
 * What the agent remembers across restarts, in `/var/lib/watt-agent/state.json`.
 *
 * The file is small because the engine is the authority on which containers exist and the
 * platform on which should. It keeps only what neither can tell the agent:
 *
 *   - `seq`, the counter every `POST` carries (§7.1). It is written *before* the request
 *     that uses it is sent, so a crash can never send one number twice. If the file is lost
 *     the platform answers `host_seq_stale` with the last number it accepted, and the agent
 *     carries on from there.
 *   - the machine id and what was registered, so a restart with an unchanged inventory
 *     heartbeats rather than registering again.
 *   - when a heartbeat last succeeded, so a cut-off that began before a restart is still
 *     counted after it (§7.8 step 5).
 *
 * Written whole to a temporary file and renamed over the old one, so a crash mid-write
 * leaves the previous state rather than half of the new one. A file that cannot be read
 * is started afresh: every field in it can be recovered from the platform.
 */

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export type AgentState = {
  machineId: string | null;
  seq: number;
  /** Wall-clock milliseconds of the last heartbeat the platform accepted. */
  lastHeartbeatOkAtMs: number | null;
  /** A digest of the registered inventory and token, to tell whether to register again. */
  registeredHash: string | null;
  /** The GPUs the platform accepted: the only ones a job may run on. */
  acceptedGpus: string[];
  machineState: string | null;
  /** The last thing that went wrong talking to the platform, for `status`. */
  lastError: string | null;
};

const MACHINE_ID = /^hmc_[0-9A-HJKMNP-TV-Z]{26}$/;
const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function emptyState(): AgentState {
  return {
    machineId: null,
    seq: 0,
    lastHeartbeatOkAtMs: null,
    registeredHash: null,
    acceptedGpus: [],
    machineState: null,
    lastError: null,
  };
}

/** Reads a state file, keeping each field only if it is the right shape. */
export function parseState(text: string): AgentState {
  const state = emptyState();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return state;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return state;
  const body = raw as Record<string, unknown>;
  const machineId = body['machine_id'];
  if (typeof machineId === 'string' && MACHINE_ID.test(machineId)) state.machineId = machineId;
  const seq = body['seq'];
  if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) state.seq = seq;
  const last = body['last_heartbeat_ok_at_ms'];
  if (typeof last === 'number' && Number.isSafeInteger(last) && last > 0) state.lastHeartbeatOkAtMs = last;
  const hash = body['registered_hash'];
  if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) state.registeredHash = hash;
  const accepted = body['accepted_gpus'];
  if (Array.isArray(accepted)) {
    state.acceptedGpus = accepted.filter((uuid): uuid is string => typeof uuid === 'string' && GPU_UUID.test(uuid));
  }
  const machineState = body['machine_state'];
  if (typeof machineState === 'string' && /^[a-z_]{1,32}$/.test(machineState)) state.machineState = machineState;
  const lastError = body['last_error'];
  if (typeof lastError === 'string') state.lastError = lastError.slice(0, 300);
  return state;
}

function serialise(state: AgentState): string {
  return `${JSON.stringify(
    {
      machine_id: state.machineId,
      seq: state.seq,
      last_heartbeat_ok_at_ms: state.lastHeartbeatOkAtMs,
      registered_hash: state.registeredHash,
      accepted_gpus: state.acceptedGpus,
      machine_state: state.machineState,
      last_error: state.lastError,
    },
    null,
    2,
  )}\n`;
}

export class StateStore {
  readonly dir: string;
  readonly path: string;
  state: AgentState;

  constructor(dir: string) {
    this.dir = dir;
    this.path = join(dir, 'state.json');
    this.state = StateStore.read(dir);
  }

  static read(dir: string): AgentState {
    try {
      return parseState(readFileSync(join(dir, 'state.json'), 'utf8'));
    } catch {
      return emptyState();
    }
  }

  save(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, serialise(this.state), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  /** The next sequence number, saved before it is used. */
  nextSeq(): number {
    this.state.seq += 1;
    this.save();
    return this.state.seq;
  }

  /** §7.1: the platform's last accepted number, after a `host_seq_stale`. Never goes back. */
  resync(lastSeq: number): void {
    if (Number.isSafeInteger(lastSeq) && lastSeq > this.state.seq) {
      this.state.seq = lastSeq;
      this.save();
    }
  }

  update(change: Partial<AgentState>): void {
    Object.assign(this.state, change);
    this.save();
  }
}

/**
 * One agent per machine: two would interleave sequence numbers and fight over the same
 * containers. A lock file holding the running agent's pid; a stale one (its process gone)
 * is taken over. Returns the release function.
 */
export function acquireLock(dir: string, purpose: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'agent.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, `${String(process.pid)} ${purpose}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // Already gone: nothing to release.
        }
      };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = Number.parseInt(readFileSync(path, 'utf8').split(' ')[0] ?? '', 10);
      if (Number.isSafeInteger(holder) && holder > 0 && holder !== process.pid && alive(holder)) {
        throw new Error(`another watt-agent (pid ${String(holder)}) is already running on this machine`, { cause: error });
      }
      unlinkSync(path);
    }
  }
  throw new Error('could not take the agent lock');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
