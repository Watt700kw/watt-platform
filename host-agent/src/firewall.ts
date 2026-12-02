/**
 * The isolation rules (`docs/marketplace.md` §8.3): what keeps a customer's container off the
 * host's own network, the host's own services and IPv6, and its traffic inside its share of
 * the uplink.
 *
 * The rules are put in place at every agent start and checked before every container
 * starts. A chain that is already correct is left alone, so a container running across an
 * agent restart is never behind an empty chain. If the rules cannot be shown to be in
 * place, the container is not started and the job fails `start_error`.
 *
 * ## What is installed
 *
 *   - the `watt` bridge network, interface `br-watt`, no inter-container traffic, IPv4 only;
 *   - `WATT-ISOLATION`, jumped to from `DOCKER-USER` for everything a container forwards:
 *     replies pass; every private, shared, link-local (the cloud metadata address among
 *     them), loopback and multicast destination is dropped, so is the host's own public
 *     address (reached by hairpin through the router) and outbound mail; the public
 *     internet passes;
 *   - `WATT-INPUT`, jumped to from `INPUT` for everything a container sends to the host
 *     itself: replies pass, everything else is dropped, so no service on the host answers a
 *     container on any address;
 *   - IPv6 off: `disable_ipv6` on `br-watt`, and `ip6tables` drops in `INPUT` and `FORWARD`
 *     for `br-watt`, because an IPv4-only network still leaves a link-local `fe80::` address
 *     that needs no route to reach a host service listening on `::`; every container is also
 *     started with IPv6 disabled inside (`engine.ts`);
 *   - a rate limit on each container's egress, on `br-watt`, at an even split of the uplink
 *     less the host's reserved share, so one rental cannot starve the agent's heartbeats.
 */

import { HOST_UPLINK_PERCENT } from './constants.ts';
import type { Runner } from './exec.ts';
import type { SystemFacts } from './inventory.ts';
import { BRIDGE, NETWORK } from './engine.ts';

export class IsolationError extends Error {
  override readonly name = 'IsolationError';
}

/** The destinations a container may never reach, beside the host's own public address. */
export const BLOCKED_DESTINATIONS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '127.0.0.0/8',
  '224.0.0.0/4',
  '0.0.0.0/8',
  '240.0.0.0/4',
] as const;

export const FORWARD_CHAIN = 'WATT-ISOLATION';
export const INPUT_CHAIN = 'WATT-INPUT';

/** The rules of `WATT-ISOLATION`, in order, as `iptables -A` arguments. */
export function forwardRules(publicIpv4: string): string[][] {
  const rules: string[][] = [['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN']];
  for (const destination of BLOCKED_DESTINATIONS) rules.push(['-d', destination, '-j', 'DROP']);
  rules.push(['-d', `${publicIpv4}/32`, '-j', 'DROP']);
  rules.push(['-p', 'tcp', '--dport', '25', '-j', 'DROP']);
  rules.push(['-j', 'RETURN']);
  return rules;
}

/** The rules of `WATT-INPUT`: replies to what the host itself opened, and nothing else. */
export function inputRules(): string[][] {
  return [['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'], ['-j', 'DROP']];
}

async function iptables(run: Runner, family: 'iptables' | 'ip6tables', args: readonly string[]): Promise<boolean> {
  return (await run(family, ['-w', '5', ...args], { timeoutMs: 20_000 })).ok;
}

async function must(run: Runner, family: 'iptables' | 'ip6tables', args: readonly string[]): Promise<void> {
  if (!(await iptables(run, family, args))) throw new IsolationError(`${family} ${args.join(' ')} failed`);
}

/** A rule at the top of `chain`, unless it is already there. */
async function jumpFirst(run: Runner, family: 'iptables' | 'ip6tables', chain: string, rule: readonly string[]): Promise<void> {
  if (await iptables(run, family, ['-C', chain, ...rule])) return;
  await must(run, family, ['-I', chain, '1', ...rule]);
}

/**
 * `chain` made to hold exactly `rules`. A chain that already does is left alone. A rebuilt
 * chain is empty from the flush to the last append, and in that interval a running
 * container can reach the host's LAN and services; a connection opened then persists,
 * because the first rule passes established connections. An agent restarting under a
 * rental must therefore not flush a chain that is already correct.
 */
async function rebuildChain(run: Runner, chain: string, rules: readonly string[][]): Promise<void> {
  if (!(await iptables(run, 'iptables', ['-n', '-L', chain]))) await must(run, 'iptables', ['-N', chain]);
  else if (await chainHolds(run, chain, rules)) return;
  await must(run, 'iptables', ['-F', chain]);
  for (const rule of rules) await must(run, 'iptables', ['-A', chain, ...rule]);
}

/**
 * Whether `chain` holds `rules` and nothing else: as many rules as there should be, and
 * each of them there (`iptables -C`) — the test the periodic check applies. Their order is
 * the agent's own: nothing inside a container can change the host's rules.
 */
async function chainHolds(run: Runner, chain: string, rules: readonly string[][]): Promise<boolean> {
  if ((await ruleCount(run, chain)) !== rules.length) return false;
  for (const rule of rules) {
    if (!(await iptables(run, 'iptables', ['-C', chain, ...rule]))) return false;
  }
  return true;
}

/** The `watt` network, created if it is missing and refused if it is not what it must be. */
export async function ensureNetwork(run: Runner): Promise<void> {
  const inspected = await run('docker', ['network', 'inspect', '--format', '{{json .}}', NETWORK], { timeoutMs: 30_000 });
  if (!inspected.ok) {
    const created = await run(
      'docker',
      [
        'network',
        'create',
        '--driver',
        'bridge',
        '--opt',
        `com.docker.network.bridge.name=${BRIDGE}`,
        '--opt',
        'com.docker.network.bridge.enable_icc=false',
        NETWORK,
      ],
      { timeoutMs: 30_000 },
    );
    if (!created.ok) throw new IsolationError(`could not create the ${NETWORK} network`);
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(inspected.stdout) as Record<string, unknown>;
  } catch {
    throw new IsolationError(`could not read the ${NETWORK} network`);
  }
  const options = (body['Options'] ?? {}) as Record<string, unknown>;
  const right =
    body['Driver'] === 'bridge' &&
    body['EnableIPv6'] !== true &&
    options['com.docker.network.bridge.name'] === BRIDGE &&
    options['com.docker.network.bridge.enable_icc'] === 'false';
  if (!right) {
    throw new IsolationError(
      `a network named ${NETWORK} exists and is not the agent's (bridge ${BRIDGE}, no inter-container traffic, no IPv6): remove it with docker network rm ${NETWORK}`,
    );
  }
}

/** Installs or repairs every rule above. Throws `IsolationError` if any cannot be put in place. */
export async function ensureIsolation(run: Runner, system: SystemFacts, publicIpv4: string): Promise<void> {
  await ensureNetwork(run);
  if (!(await iptables(run, 'iptables', ['-n', '-L', 'DOCKER-USER']))) {
    throw new IsolationError('the DOCKER-USER chain is missing: the container engine must manage iptables');
  }
  await rebuildChain(run, FORWARD_CHAIN, forwardRules(publicIpv4));
  await rebuildChain(run, INPUT_CHAIN, inputRules());
  await jumpFirst(run, 'iptables', 'DOCKER-USER', ['-i', BRIDGE, '-j', FORWARD_CHAIN]);
  await jumpFirst(run, 'iptables', 'INPUT', ['-i', BRIDGE, '-j', INPUT_CHAIN]);

  if (system.ipv6()) {
    system.writeSysctl(`net/ipv6/conf/${BRIDGE}/disable_ipv6`, '1');
    await jumpFirst(run, 'ip6tables', 'INPUT', ['-i', BRIDGE, '-j', 'DROP']);
    await jumpFirst(run, 'ip6tables', 'FORWARD', ['-i', BRIDGE, '-j', 'DROP']);
  }
}

/** How many rules `chain` holds, from `iptables -S`, or null when it cannot be listed. */
async function ruleCount(run: Runner, chain: string): Promise<number | null> {
  const listed = await run('iptables', ['-w', '5', '-S', chain], { timeoutMs: 20_000 });
  if (!listed.ok) return null;
  return listed.stdout.split('\n').filter((line) => line.startsWith(`-A ${chain} `)).length;
}

/**
 * Whether the rules are all still there, without changing anything.
 *
 * Always: both jumps, the IPv6 drops, and exactly the expected number of rules in each WATT
 * chain, so a flushed chain or a rule slipped in front of ours is seen. `thorough` also
 * checks every rule by itself (`iptables -C`), which the periodic pass does; before a start
 * the cheaper form is enough, because the chains were rebuilt at the agent's start and the
 * periodic pass has checked them rule by rule since.
 */
export async function isolationIntact(
  run: Runner,
  system: SystemFacts,
  publicIpv4: string,
  options: { readonly thorough?: boolean } = {},
): Promise<boolean> {
  const checks: [('iptables' | 'ip6tables'), string[]][] = [
    ['iptables', ['-C', 'DOCKER-USER', '-i', BRIDGE, '-j', FORWARD_CHAIN]],
    ['iptables', ['-C', 'INPUT', '-i', BRIDGE, '-j', INPUT_CHAIN]],
  ];
  if (options.thorough === true) {
    for (const rule of forwardRules(publicIpv4)) checks.push(['iptables', ['-C', FORWARD_CHAIN, ...rule]]);
    for (const rule of inputRules()) checks.push(['iptables', ['-C', INPUT_CHAIN, ...rule]]);
  }
  if (system.ipv6()) {
    checks.push(['ip6tables', ['-C', 'INPUT', '-i', BRIDGE, '-j', 'DROP']]);
    checks.push(['ip6tables', ['-C', 'FORWARD', '-i', BRIDGE, '-j', 'DROP']]);
  }
  for (const [family, args] of checks) {
    if (!(await iptables(run, family, args))) return false;
  }
  return (
    (await ruleCount(run, FORWARD_CHAIN)) === forwardRules(publicIpv4).length &&
    (await ruleCount(run, INPUT_CHAIN)) === inputRules().length
  );
}

/** Each container's egress ceiling, kilobits a second: an even split of the uplink less the host's share. */
export function egressKbit(uplinkMbps: number, gpuCount: number): number {
  const forContainers = Math.floor((uplinkMbps * 1_000 * (100 - HOST_UPLINK_PERCENT)) / 100);
  return Math.max(1_000, Math.floor(forContainers / Math.max(1, gpuCount)));
}

/**
 * Rate-limits each running container's egress on `br-watt`, where its traffic enters the
 * host: an ingress policer per container address. Rebuilt whole each time the set of
 * running containers changes, so a removed container leaves no filter behind.
 */
export async function shapeEgress(run: Runner, addresses: readonly string[], kbit: number): Promise<boolean> {
  await run('tc', ['qdisc', 'del', 'dev', BRIDGE, 'ingress'], { timeoutMs: 10_000 });
  if (addresses.length === 0) return true;
  if (!(await run('tc', ['qdisc', 'add', 'dev', BRIDGE, 'handle', 'ffff:', 'ingress'], { timeoutMs: 10_000 })).ok) return false;
  const burstKb = Math.max(32, Math.floor(kbit / 8 / 50));
  let ok = true;
  for (const [i, address] of addresses.entries()) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) continue;
    const added = await run(
      'tc',
      [
        'filter', 'add', 'dev', BRIDGE, 'parent', 'ffff:', 'protocol', 'ip', 'prio', String(10 + i), 'u32',
        'match', 'ip', 'src', `${address}/32`,
        'police', 'rate', `${String(kbit)}kbit`, 'burst', `${String(burstKb)}k`, 'drop', 'flowid', ':1',
      ],
      { timeoutMs: 10_000 },
    );
    ok = ok && added.ok;
  }
  return ok;
}
