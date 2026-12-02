/**
 * The pre-rental check and the VRAM scrub (`docs/marketplace.md` §9.3).
 *
 * Before every job's container starts, the agent runs the job's own image once more on the
 * job's GPU, with no network, no capabilities and nothing mounted, and feeds it a fixed
 * script on standard input. The script confirms that exactly the job's GPU is visible,
 * allocates the card's memory in chunks until the driver refuses and zeroes every byte it
 * was given — all the memory a later process can allocate — and echoes the job's nonce,
 * so a result cannot be one from another job. The same script runs after every removal,
 * which is the scrub: without it, the next customer's freshly allocated memory could hold
 * the last one's tensors.
 *
 * The check runs in the host's copy of the agent, so a host can skip it. It catches honest
 * failures (a card off the bus, a driver upgraded in place) and keeps one customer's memory
 * from the next.
 *
 * The script's output is read as one JSON line with a size limit and a strict shape, and
 * only the figures in it are reported, never its text.
 */

import { randomBytes } from 'node:crypto';

import { CHECK_TIMEOUT_MS, ENGINE_TIMEOUT_MS } from './constants.ts';
import { LABEL_JOB, LABEL_MACHINE, LABEL_ROLE } from './engine.ts';
import type { Runner } from './exec.ts';
import { imageRef, type AllowedImage } from './image.ts';

/** Run by the image's `python3` inside the check container. A constant: no value is ever spliced in. */
export const CHECK_SCRIPT = `
import json, os, subprocess, sys, time
start = time.monotonic()
nonce = os.environ.get("WATT_NONCE", "")
want = os.environ.get("WATT_GPU", "")
def done(**fields):
    fields["nonce"] = nonce
    fields["elapsed_ms"] = int((time.monotonic() - start) * 1000)
    sys.stdout.write(json.dumps(fields) + "\\n")
    sys.stdout.flush()
    sys.exit(0)
try:
    seen = subprocess.run(["nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"],
                          capture_output=True, text=True, timeout=60).stdout.split()
except Exception:
    seen = []
if seen != [want]:
    done(ok=False, error="device_not_visible", visible=len(seen))
try:
    import torch
    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        done(ok=False, error="device_not_visible", visible=0)
    free, total = torch.cuda.mem_get_info(0)
    held, scrubbed, size = [], 0, 1 << 30
    while size >= (1 << 20):
        try:
            block = torch.empty(size, dtype=torch.uint8, device="cuda")
        except RuntimeError:
            size //= 2
            continue
        block.zero_()
        held.append(block)
        scrubbed += size
    torch.cuda.synchronize()
    done(ok=True, visible=1, memory_bytes=int(total), scrubbed_bytes=scrubbed)
except Exception as error:
    done(ok=False, error="allocation_failed")
`;

export type CheckResult =
  | {
      readonly ok: true;
      readonly memoryBytes: number;
      readonly scrubbedBytes: number;
      readonly elapsedMs: number;
    }
  | {
      readonly ok: false;
      /** One of this file's own codes, never the script's text. */
      readonly reason: 'device_not_visible' | 'allocation_failed' | 'timeout' | 'start_failed' | 'bad_output';
    };

const MAX_OUTPUT = 64 * 1024;
const LIMIT = 2 ** 50;

/** The last JSON line of the script's output, held to its shape and to the expected nonce. */
export function checkResultOf(stdout: string, nonce: string): CheckResult {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'));
  const last = lines[lines.length - 1];
  if (last === undefined || last.length > 4_096) return { ok: false, reason: 'bad_output' };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(last) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'bad_output' };
  }
  if (body === null || typeof body !== 'object' || body['nonce'] !== nonce) return { ok: false, reason: 'bad_output' };
  if (body['ok'] !== true) {
    return { ok: false, reason: body['error'] === 'device_not_visible' ? 'device_not_visible' : 'allocation_failed' };
  }
  const count = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= LIMIT ? value : null;
  const memoryBytes = count(body['memory_bytes']);
  const scrubbedBytes = count(body['scrubbed_bytes']);
  const elapsedMs = count(body['elapsed_ms']);
  if (body['visible'] !== 1 || memoryBytes === null || scrubbedBytes === null || elapsedMs === null) {
    return { ok: false, reason: 'bad_output' };
  }
  if (scrubbedBytes > memoryBytes) return { ok: false, reason: 'bad_output' };
  return { ok: true, memoryBytes, scrubbedBytes, elapsedMs: Math.min(elapsedMs, 86_400_000) };
}

/** A fresh name for a check container. */
export function checkName(): string {
  return `watt-check-${randomBytes(6).toString('hex')}`;
}

/** `docker run` for a check: the image, the one GPU, nothing else. */
export function checkArgs(args: {
  readonly name: string;
  readonly machineId: string;
  readonly jobId: string | null;
  readonly gpuUuid: string;
  readonly image: AllowedImage;
  readonly nonce: string;
}): string[] {
  const out = [
    'run',
    '--rm',
    '--interactive',
    '--pull',
    'never',
    '--name',
    args.name,
    '--label',
    `${LABEL_MACHINE}=${args.machineId}`,
    '--label',
    `${LABEL_ROLE}=check`,
  ];
  if (args.jobId !== null) out.push('--label', `${LABEL_JOB}=${args.jobId}`);
  out.push(
    '--gpus',
    `device=${args.gpuUuid}`,
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '16g',
    '--cpus',
    '2',
    '--restart',
    'no',
    '--log-driver',
    'none',
    '--env',
    `WATT_NONCE=${args.nonce}`,
    '--env',
    `WATT_GPU=${args.gpuUuid}`,
    '--entrypoint',
    'python3',
    imageRef(args.image),
    '-',
  );
  return out;
}

/**
 * Runs the check on one GPU. `nonce` is the job's for a pre-rental check; a scrub after a
 * removal makes up its own. A check that runs past its time is killed and removed.
 */
export async function runCheck(
  run: Runner,
  args: {
    readonly machineId: string;
    readonly jobId: string | null;
    readonly gpuUuid: string;
    readonly image: AllowedImage;
    readonly nonce?: string;
    /** The container's name, so the caller can tell its own check from a leftover one. */
    readonly name?: string;
  },
): Promise<CheckResult> {
  const nonce = args.nonce ?? randomBytes(16).toString('hex');
  const name = args.name ?? checkName();
  const result = await run('docker', checkArgs({ ...args, name, nonce }), {
    input: CHECK_SCRIPT,
    timeoutMs: CHECK_TIMEOUT_MS,
    maxBytes: MAX_OUTPUT,
  });
  if (result.timedOut) {
    await run('docker', ['rm', '-f', name], { timeoutMs: ENGINE_TIMEOUT_MS });
    return { ok: false, reason: 'timeout' };
  }
  if (!result.ok && !result.stdout.includes('{')) return { ok: false, reason: 'start_failed' };
  return checkResultOf(result.stdout, nonce);
}
