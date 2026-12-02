/**
 * The two files a host writes (`docs/marketplace.md` §6.2): `/etc/watt-agent/agent.json`
 * and `/etc/watt-agent/token`.
 *
 * The agent refuses to start rather than guess: a token file anyone but its owner can read,
 * an `api_url` that is not `https://` (a loopback address is allowed in plain HTTP, for
 * development), a `public_ipv4` that is not a public unicast address, an unknown key (a
 * typo would otherwise be a silently ignored setting). Every refusal names what is wrong
 * and how to fix it; none of them ever prints the token.
 */

import { readFileSync, statSync } from 'node:fs';

export type GpuSelection = 'all' | readonly (string | number)[];

export type AgentConfig = {
  /** Origin and optional path prefix, without a trailing slash. */
  readonly apiUrl: string;
  readonly publicIpv4: string;
  readonly sshPortFirst: number;
  readonly sshPortLast: number;
  /** Which GPUs to list: all of them, or these UUIDs or indices. Others are never reported. */
  readonly gpus: GpuSelection;
  readonly reserveVcpus: number;
  readonly reserveRamGb: number;
  /** The machine's upload bandwidth, megabits per second: what container egress is split from. */
  readonly uplinkMbps: number;
  readonly label: string;
};

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const KEYS = new Set([
  'api_url',
  'public_ipv4',
  'ssh_port_first',
  'ssh_port_last',
  'gpus',
  'reserve_vcpus',
  'reserve_ram_gb',
  'uplink_mbps',
  'label',
]);

export const TOKEN_PATTERN = /^wh_[0-9A-HJKMNP-TV-Z]{32}$/;
const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether a dotted-quad IPv4 address is one a customer on the internet could reach: the
 * ranges the platform's `hm_ipv4_public` refuses are refused here first, so the host is told
 * before registering rather than by the platform.
 */
export function isPublicIpv4(address: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (match === null) return false;
  if (match.slice(1).some((part) => part.length > 1 && part.startsWith('0'))) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function integer(raw: unknown, key: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw new ConfigError(`${key} must be a whole number`);
  if (raw < min || raw > max) throw new ConfigError(`${key} must be between ${String(min)} and ${String(max)}`);
  return raw;
}

/** The API's base URL: `https://`, or plain HTTP to a loopback address only. */
export function apiUrlOf(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 200) throw new ConfigError('api_url must be a URL');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('api_url must be a URL, like https://api.watt.locker');
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ConfigError('api_url must start with https:// (plain http is allowed only to a loopback address)');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ConfigError('api_url must not carry credentials, a query or a fragment');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function gpusOf(raw: unknown): GpuSelection {
  if (raw === undefined || raw === 'all') return 'all';
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) {
    throw new ConfigError('gpus must be "all" or a list of GPU UUIDs or indices');
  }
  return raw.map((entry: unknown) => {
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 && entry <= 63) return entry;
    if (typeof entry === 'string' && GPU_UUID.test(entry)) return entry;
    throw new ConfigError('each entry of gpus must be a GPU UUID (GPU-…) or an index from 0 to 63');
  });
}

export function parseConfig(text: string): AgentConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('the configuration is not valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('the configuration must be a JSON object');
  }
  const body = raw as Record<string, unknown>;
  const unknown = Object.keys(body).filter((key) => !KEYS.has(key));
  if (unknown.length > 0) throw new ConfigError(`unknown setting ${unknown.map((key) => JSON.stringify(key)).join(', ')}`);

  const publicIpv4 = body['public_ipv4'];
  if (typeof publicIpv4 !== 'string' || !isPublicIpv4(publicIpv4)) {
    throw new ConfigError('public_ipv4 must be the public IPv4 address customers reach this machine at');
  }
  const sshPortFirst = integer(body['ssh_port_first'], 'ssh_port_first', 1024, 65_535);
  const sshPortLast = integer(body['ssh_port_last'], 'ssh_port_last', 1024, 65_535);
  if (sshPortLast <= sshPortFirst) throw new ConfigError('ssh_port_last must be above ssh_port_first: one port per GPU, plus one');

  const label = body['label'] ?? 'machine';
  if (typeof label !== 'string' || label.length === 0 || label.length > 64 || !/^[\x20-\x7e]+$/.test(label)) {
    throw new ConfigError('label must be 1 to 64 printable characters');
  }
  return {
    apiUrl: apiUrlOf(body['api_url']),
    publicIpv4,
    sshPortFirst,
    sshPortLast,
    gpus: gpusOf(body['gpus']),
    reserveVcpus: integer(body['reserve_vcpus'] ?? 2, 'reserve_vcpus', 0, 4_096),
    reserveRamGb: integer(body['reserve_ram_gb'] ?? 8, 'reserve_ram_gb', 0, 65_536),
    uplinkMbps: integer(body['uplink_mbps'], 'uplink_mbps', 1, 400_000),
    label,
  };
}

export function loadConfig(path: string): AgentConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`cannot read the configuration at ${path}`);
  }
  try {
    return parseConfig(text);
  } catch (error: unknown) {
    if (error instanceof ConfigError) throw new ConfigError(`${path}: ${error.message}`);
    throw error;
  }
}

/**
 * The host token, from a file only its owner can read. `uid` is the user the agent runs
 * as (root, under the unit): a token file owned by anyone else, or open to the group or to
 * others, is refused, because every reader of that file can impersonate this machine.
 */
export function loadToken(path: string, uid: number = process.getuid?.() ?? 0): string {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new ConfigError(`cannot read the host token at ${path}: create it in the dashboard and write it there`);
  }
  if (!stat.isFile()) throw new ConfigError(`${path} must be a file holding the host token`);
  if (stat.uid !== uid) throw new ConfigError(`${path} must be owned by the user the agent runs as (uid ${String(uid)})`);
  if ((stat.mode & 0o077) !== 0) throw new ConfigError(`${path} must be readable by its owner only: chmod 600 ${path}`);
  if (stat.size > 1_024) throw new ConfigError(`${path} must hold the host token and nothing else`);
  const token = readFileSync(path, 'utf8').trim();
  if (!TOKEN_PATTERN.test(token)) throw new ConfigError(`${path} does not hold a host token (wh_ followed by 32 characters)`);
  return token;
}
