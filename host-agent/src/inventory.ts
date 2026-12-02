/**
 * What this machine is: its operating system, GPUs, driver, container engine and sizes
 * (`docs/marketplace.md` §5, §7.3).
 *
 * Every figure here is reported to the platform as the host's word, and the platform treats
 * it as exactly that. The agent reads it honestly and reads nothing else: the GPUs the host
 * chose to list, the engine's own facts, the free space of the engine's data root. Not the
 * host's other images, containers, processes or files.
 */

import { existsSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, machine, release, totalmem } from 'node:os';

import { DRIVER_TIMEOUT_MS } from './constants.ts';
import type { Runner } from './exec.ts';

const GIB = 1_073_741_824;
const MIB = 1_048_576;

/* ------------------------------------------------------------------ the operating system */

/** The machine as the operating system reports it. Injected in tests. */
export type SystemFacts = {
  arch(): string;
  kernel(): string;
  cgroupVersion(): number;
  vcpus(): number;
  ramBytes(): number;
  /** Free bytes on the filesystem holding `path`, for an unprivileged writer. */
  diskFreeBytes(path: string): number;
  /** The kernel's boot id: a new one is a reboot. */
  bootId(): string;
  /** Mount points and their filesystem and options, from `/proc/mounts`. */
  mounts(): readonly { readonly point: string; readonly type: string; readonly options: readonly string[] }[];
  /** Writes `value` to `/proc/sys/<key>` (a `net/ipv6/...` path), if that file exists. */
  writeSysctl(key: string, value: string): boolean;
  /** Whether the kernel has IPv6 at all. */
  ipv6(): boolean;
};

export const realSystem: SystemFacts = {
  arch: () => machine(),
  kernel: () => release(),
  cgroupVersion: () => (existsSync('/sys/fs/cgroup/cgroup.controllers') ? 2 : 1),
  vcpus: () => cpus().length,
  ramBytes: () => totalmem(),
  diskFreeBytes: (path) => {
    const stats = statfsSync(path);
    return stats.bavail * stats.bsize;
  },
  bootId: () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  mounts: () =>
    readFileSync('/proc/mounts', 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [, point = '', type = '', options = ''] = line.split(' ');
        return { point: point.replace(/\\040/g, ' '), type, options: options.split(',') };
      }),
  writeSysctl: (key, value) => {
    if (!/^net\/ipv6\/conf\/[a-z0-9-]{1,15}\/disable_ipv6$/.test(key)) throw new Error(`not a sysctl this agent writes: ${key}`);
    const path = `/proc/sys/${key}`;
    if (!existsSync(path)) return false;
    writeFileSync(path, value);
    return true;
  },
  ipv6: () => existsSync('/proc/sys/net/ipv6'),
};

export type OsFacts = { readonly arch: string; readonly kernel: string; readonly cgroupVersion: number };

export function osFacts(system: SystemFacts): OsFacts {
  return {
    arch: system.arch().slice(0, 16),
    kernel: system.kernel().replace(/[^\x21-\x7e]/g, '').slice(0, 64),
    cgroupVersion: system.cgroupVersion(),
  };
}

/* ----------------------------------------------------------------------------- GPUs */

export type GpuInfo = {
  readonly index: number;
  readonly uuid: string;
  readonly name: string;
  readonly memoryBytes: number;
  readonly pciBusId: string;
  readonly driverVersion: string;
  readonly migEnabled: boolean;
  readonly temperatureCelsius: number | null;
  readonly utilizationPerMille: number | null;
  readonly memoryUsedBytes: number | null;
};

const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PCI_BUS_ID = /^[0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.[0-9A-Fa-f]$/;
const VERSION = /^\d{1,4}(\.\d{1,6}){0,3}$/;

export const GPU_QUERY =
  'index,uuid,name,memory.total,pci.bus_id,driver_version,mig.mode.current,temperature.gpu,utilization.gpu,memory.used';

function optionalNumber(raw: string): number | null {
  return /^\d{1,9}$/.test(raw) ? Number.parseInt(raw, 10) : null;
}

/**
 * One line of `nvidia-smi --query-gpu=<GPU_QUERY> --format=csv,noheader,nounits`, or null
 * when it is not one (a line about a GPU that has fallen off the bus, say).
 */
export function parseGpuLine(line: string): GpuInfo | null {
  const fields = line.split(',').map((field) => field.trim());
  if (fields.length < 10) return null;
  // A model name with a comma in it: everything between the uuid and the last seven fields.
  const tail = fields.slice(-7);
  const [indexRaw = '', uuid = ''] = fields;
  const name = fields.slice(2, fields.length - 7).join(', ');
  const [memoryRaw = '', pciBusId = '', driverVersion = '', mig = '', temperature = '', utilization = '', used = ''] = tail;
  if (!/^\d{1,2}$/.test(indexRaw) || !GPU_UUID.test(uuid)) return null;
  if (name === '' || name.length > 96 || !/^[\x20-\x7e]+$/.test(name)) return null;
  if (!/^\d{1,9}$/.test(memoryRaw) || !PCI_BUS_ID.test(pciBusId) || !VERSION.test(driverVersion)) return null;
  const utilizationPercent = optionalNumber(utilization);
  const usedMib = optionalNumber(used);
  return {
    index: Number.parseInt(indexRaw, 10),
    uuid,
    name,
    memoryBytes: Number.parseInt(memoryRaw, 10) * MIB,
    pciBusId,
    driverVersion,
    migEnabled: mig === 'Enabled',
    temperatureCelsius: optionalNumber(temperature),
    utilizationPerMille: utilizationPercent === null ? null : Math.min(1_000, utilizationPercent * 10),
    memoryUsedBytes: usedMib === null ? null : usedMib * MIB,
  };
}

/** Every GPU the driver can see, or null when the driver's tool cannot run at all. */
export async function queryGpus(run: Runner): Promise<GpuInfo[] | null> {
  const result = await run('nvidia-smi', [`--query-gpu=${GPU_QUERY}`, '--format=csv,noheader,nounits'], {
    timeoutMs: DRIVER_TIMEOUT_MS,
  });
  const gpus = result.stdout
    .split('\n')
    .map(parseGpuLine)
    .filter((gpu): gpu is GpuInfo => gpu !== null);
  if (!result.ok && gpus.length === 0) return null;
  return gpus;
}

/** Compute processes per GPU, by host pid: `nvidia-smi --query-compute-apps`. */
export async function queryComputeApps(run: Runner): Promise<Map<string, number[]> | null> {
  const result = await run('nvidia-smi', ['--query-compute-apps=gpu_uuid,pid', '--format=csv,noheader'], {
    timeoutMs: DRIVER_TIMEOUT_MS,
  });
  if (!result.ok) return null;
  const apps = new Map<string, number[]>();
  for (const line of result.stdout.split('\n')) {
    const [uuid = '', pid = ''] = line.split(',').map((field) => field.trim());
    if (!GPU_UUID.test(uuid) || !/^\d{1,10}$/.test(pid)) continue;
    apps.set(uuid, [...(apps.get(uuid) ?? []), Number.parseInt(pid, 10)]);
  }
  return apps;
}

/** The CUDA version the driver supports, from the header `nvidia-smi` prints. */
export async function queryCudaVersion(run: Runner): Promise<string | null> {
  const result = await run('nvidia-smi', [], { timeoutMs: DRIVER_TIMEOUT_MS });
  const match = /CUDA Version:\s*(\d{1,3}\.\d{1,3})/.exec(result.stdout);
  return match?.[1] ?? null;
}

/**
 * Hardware and driver faults per GPU, cumulative: uncorrectable (double-bit) ECC errors over
 * the card's life, and a failed row remapping. Only these count. The error classes a
 * customer's own program raises — an illegal memory access, a kernel that faults or times
 * out — are not read at all, so a customer cannot mark a host's card broken by writing a
 * bad kernel. A card falling off the bus is reported as absent, not counted here.
 *
 * Consumer cards report most of these as not available, which counts as zero.
 */
export async function queryHardwareFaults(run: Runner): Promise<Map<string, number>> {
  const faults = new Map<string, number>();
  const ecc = await run(
    'nvidia-smi',
    ['--query-gpu=uuid,ecc.errors.uncorrected.aggregate.total', '--format=csv,noheader,nounits'],
    { timeoutMs: DRIVER_TIMEOUT_MS },
  );
  for (const line of ecc.ok ? ecc.stdout.split('\n') : []) {
    const [uuid = '', count = ''] = line.split(',').map((field) => field.trim());
    if (GPU_UUID.test(uuid)) faults.set(uuid, optionalNumber(count) ?? 0);
  }
  const remap = await run('nvidia-smi', ['--query-remapped-rows=gpu_uuid,remapped_rows.failure', '--format=csv,noheader'], {
    timeoutMs: DRIVER_TIMEOUT_MS,
  });
  for (const line of remap.ok ? remap.stdout.split('\n') : []) {
    const [uuid = '', failed = ''] = line.split(',').map((field) => field.trim());
    if (GPU_UUID.test(uuid) && /^(yes|1|true)$/i.test(failed)) faults.set(uuid, (faults.get(uuid) ?? 0) + 1);
  }
  return faults;
}

/** The GPUs the configuration lists, in index order. */
export function selectGpus(all: readonly GpuInfo[], selection: 'all' | readonly (string | number)[]): GpuInfo[] {
  const chosen = selection === 'all' ? all : all.filter((gpu) => selection.includes(gpu.uuid) || selection.includes(gpu.index));
  return [...chosen].sort((a, b) => a.index - b.index);
}

/* --------------------------------------------------------------------- the engine */

export type EngineFacts = {
  readonly version: string;
  readonly gpuRuntime: boolean;
  readonly gpuToolkitVersion: string;
  readonly storageQuota: boolean;
  readonly liveRestore: boolean;
  readonly usernsRemap: boolean;
  readonly rootDir: string;
};

/** The leading dotted number of a version string: `24.0.7+dfsg1` is `24.0.7`. */
export function leadingVersion(raw: string): string | null {
  const match = /^v?(\d{1,4}(?:\.\d{1,6}){0,3})/.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * The longest mount point under which `path` lies. `/proc/mounts` lists every mount, the
 * last one on a point winning.
 */
export function mountOf(
  path: string,
  mounts: readonly { readonly point: string; readonly type: string; readonly options: readonly string[] }[],
): { readonly point: string; readonly type: string; readonly options: readonly string[] } | null {
  let best: (typeof mounts)[number] | null = null;
  for (const mount of mounts) {
    const inside = mount.point === '/' || path === mount.point || path.startsWith(`${mount.point}/`);
    if (inside && (best === null || mount.point.length >= best.point.length)) best = mount;
  }
  return best;
}

/** The GPU container toolkit's version, from its own CLI. `0` when it cannot be found. */
export async function queryToolkitVersion(run: Runner): Promise<string> {
  const ctk = await run('nvidia-ctk', ['--version'], { timeoutMs: DRIVER_TIMEOUT_MS });
  const fromCtk = /version\s+v?(\d{1,4}\.\d{1,6}\.\d{1,6})/i.exec(ctk.stdout);
  if (ctk.ok && fromCtk?.[1] !== undefined) return fromCtk[1];
  const cli = await run('nvidia-container-cli', ['--version'], { timeoutMs: DRIVER_TIMEOUT_MS });
  const fromCli = /cli-version:\s*v?(\d{1,4}\.\d{1,6}\.\d{1,6})/i.exec(cli.stdout);
  return cli.ok && fromCli?.[1] !== undefined ? fromCli[1] : '0';
}

/**
 * The engine's facts, from `docker info`. A per-container disk quota (`--storage-opt size=`)
 * works on the overlay driver only over XFS mounted with project quotas, which is what the
 * data root's mount options say.
 */
export async function engineFacts(run: Runner, system: SystemFacts): Promise<EngineFacts> {
  const info = await run('docker', ['info', '--format', '{{json .}}'], { timeoutMs: 30_000 });
  if (!info.ok) throw new Error(`the container engine does not answer: ${info.missing ? 'docker is not installed' : 'docker info failed'}`);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(info.stdout) as Record<string, unknown>;
  } catch {
    throw new Error('the container engine answered docker info with something that is not JSON');
  }
  const version = leadingVersion(typeof body['ServerVersion'] === 'string' ? body['ServerVersion'] : '') ?? '0';
  const rootDir = typeof body['DockerRootDir'] === 'string' && body['DockerRootDir'].startsWith('/') ? body['DockerRootDir'] : '/var/lib/docker';
  const driver = typeof body['Driver'] === 'string' ? body['Driver'] : '';
  const driverStatus = Array.isArray(body['DriverStatus']) ? (body['DriverStatus'] as unknown[]) : [];
  const backing = driverStatus.find((entry) => Array.isArray(entry) && entry[0] === 'Backing Filesystem');
  const backingFs = Array.isArray(backing) && typeof backing[1] === 'string' ? backing[1] : '';
  const mount = mountOf(rootDir, system.mounts());
  const projectQuota = mount !== null && mount.options.some((option) => option === 'prjquota' || option === 'pquota');
  const security = Array.isArray(body['SecurityOptions']) ? (body['SecurityOptions'] as unknown[]) : [];
  const toolkit = await queryToolkitVersion(run);
  return {
    version,
    gpuRuntime: toolkit !== '0',
    gpuToolkitVersion: toolkit,
    storageQuota: driver === 'overlay2' && backingFs === 'xfs' && projectQuota,
    liveRestore: body['LiveRestoreEnabled'] === true,
    usernsRemap: security.some((option) => typeof option === 'string' && option.split(',').includes('name=userns')),
    rootDir,
  };
}

/* --------------------------------------------------------------------------- sizes */

export function ramGb(system: SystemFacts): number {
  return Math.floor(system.ramBytes() / GIB);
}

export function diskFreeGb(system: SystemFacts, path: string): number {
  try {
    return Math.floor(system.diskFreeBytes(path) / GIB);
  } catch {
    return 0;
  }
}
