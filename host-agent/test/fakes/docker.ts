/**
 * A fake container engine CLI: the subcommands the agent uses, kept in the shared state.
 *
 * It refuses an option it does not know, as the real CLI does, so an agent that passed a
 * flag nobody reviewed would fail here rather than slip through.
 */

import { readFileSync } from 'node:fs';

import { exit, fakeArgs, main, record, withState, type FakeContainer, type FakeState } from './world.ts';

const { dir, args } = fakeArgs();
let stdin: string | undefined;
if (args[0] === 'run' && (args.includes('--interactive') || args.includes('-i'))) {
  try {
    stdin = readFileSync(0, 'utf8');
  } catch {
    stdin = '';
  }
}
record(dir, stdin === undefined ? { tool: 'docker', args } : { tool: 'docker', args, stdin });

const WITH_VALUE = new Set([
  '--name', '--label', '--gpus', '--network', '--publish', '--sysctl', '--hostname', '--dns', '--cpus',
  '--memory', '--memory-swap', '--pids-limit', '--shm-size', '--storage-opt', '--ulimit', '--cap-drop',
  '--cap-add', '--security-opt', '--restart', '--log-driver', '--env', '--entrypoint', '--pull',
]);
const FLAGS = new Set(['--detach', '--rm', '--interactive']);

function find(state: FakeState, ref: string): FakeContainer | undefined {
  return state.containers.find((container) => container.id === ref || container.name === ref || container.id.startsWith(ref));
}

function inspectOf(container: FakeContainer): Record<string, unknown> {
  const running = container.status === 'running' || container.status === 'paused';
  return {
    Id: container.id,
    Name: `/${container.name}`,
    Config: { Labels: container.labels, Env: [] },
    State: {
      Status: container.status,
      Running: running,
      Paused: container.status === 'paused',
      ExitCode: container.exitCode,
      OOMKilled: container.oomKilled,
      Pid: running ? container.pid : 0,
    },
    NetworkSettings: { Networks: running ? { watt: { IPAddress: container.ip } } : {} },
  };
}

function run(state: FakeState): void {
  const options = new Map<string, string[]>();
  let i = 1;
  for (; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('--')) break;
    if (FLAGS.has(arg)) {
      options.set(arg, ['true']);
      continue;
    }
    if (!WITH_VALUE.has(arg)) exit(125, '', `unknown flag: ${arg}\n`);
    const value = args[i + 1];
    if (value === undefined) exit(125, '', `flag needs an argument: ${arg}\n`);
    options.set(arg, [...(options.get(arg) ?? []), value]);
    i += 1;
  }
  const image = args[i] ?? '';
  const env = new Map((options.get('--env') ?? []).map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
  if (!state.images.includes(image)) exit(125, '', `Unable to find image '${image}' locally\nError response from daemon: No such image: ${image}\n`);

  if (options.has('--rm')) {
    // A check: answer as the image's check script would, then go.
    const nonce = env.get('WATT_NONCE') ?? '';
    const { mode, memoryBytes, scrubbedBytes } = state.check;
    if (mode === 'garbage') exit(0, 'Traceback (most recent call last):\n  oops\n');
    if (mode === 'fail') exit(0, `${JSON.stringify({ ok: false, error: 'device_not_visible', visible: 0, nonce, elapsed_ms: 10 })}\n`);
    const echoed = mode === 'wrong_nonce' ? '0'.repeat(32) : nonce;
    exit(0, `${JSON.stringify({ ok: true, visible: 1, memory_bytes: memoryBytes, scrubbed_bytes: scrubbedBytes, nonce: echoed, elapsed_ms: 812 })}\n`);
  }

  if (state.runFailure !== null) {
    const failure = state.runFailure;
    state.runFailure = null;
    const name = options.get('--name')?.[0] ?? '';
    state.containers.push(newContainer(state, name, options, image, 'created'));
    exit(failure.code, '', failure.stderr);
  }
  const name = options.get('--name')?.[0] ?? '';
  if (state.containers.some((container) => container.name === name)) {
    exit(125, '', `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.\n`);
  }
  for (const publish of options.get('--publish') ?? []) {
    const hostPort = publish.split(':')[1];
    const taken = state.containers.some(
      (container) => container.status === 'running' && container.publish.some((other) => other.split(':')[1] === hostPort),
    );
    if (taken) exit(125, '', `docker: Error response from daemon: Bind for 0.0.0.0:${String(hostPort)} failed: port is already allocated.\n`);
  }
  const container = newContainer(state, name, options, image, 'running');
  state.containers.push(container);
  exit(0, `${container.id}\n`);
}

function newContainer(
  state: FakeState,
  name: string,
  options: Map<string, string[]>,
  image: string,
  status: FakeContainer['status'],
): FakeContainer {
  state.next += 1;
  const labels: Record<string, string> = {};
  for (const label of options.get('--label') ?? []) labels[label.slice(0, label.indexOf('='))] = label.slice(label.indexOf('=') + 1);
  return {
    id: state.next.toString(16).padStart(64, 'c'),
    name,
    labels,
    status,
    exitCode: 0,
    oomKilled: false,
    pid: 40_000 + state.next,
    ip: `172.30.0.${String(1 + state.next)}`,
    image,
    publish: options.get('--publish') ?? [],
    args: [...args],
  };
}

main(() => withState(dir, (state) => {
  const [command, ...rest] = args;
  switch (command) {
    case 'info':
      exit(0, `${JSON.stringify(state.info)}\n`);
      break;
    case 'ps': {
      const filter = rest[rest.indexOf('--filter') + 1] ?? '';
      const [key = '', value] = filter.replace(/^label=/, '').split('=');
      const ids = state.containers
        .filter((container) => key in container.labels && (value === undefined || container.labels[key] === value))
        .map((container) => container.id);
      exit(0, ids.length === 0 ? '' : `${ids.join('\n')}\n`);
      break;
    }
    case 'inspect': {
      const refs = rest.filter((arg) => !arg.startsWith('--') && arg !== 'container');
      const found = refs.map((ref) => find(state, ref)).filter((container): container is FakeContainer => container !== undefined);
      exit(found.length === refs.length ? 0 : 1, `${JSON.stringify(found.map(inspectOf))}\n`, found.length === refs.length ? '' : 'Error: No such container\n');
      break;
    }
    case 'run':
      run(state);
      break;
    case 'stop': {
      const container = find(state, rest[rest.length - 1] ?? '');
      if (container === undefined) exit(1, '', 'Error response from daemon: No such container\n');
      if (container.status === 'running' || container.status === 'paused') {
        container.status = 'exited';
        container.exitCode = 137;
      }
      exit(0, `${rest[rest.length - 1] ?? ''}\n`);
      break;
    }
    case 'rm': {
      const container = find(state, rest[rest.length - 1] ?? '');
      if (container === undefined) exit(1, '', 'Error response from daemon: No such container\n');
      state.containers = state.containers.filter((other) => other !== container);
      exit(0, `${rest[rest.length - 1] ?? ''}\n`);
      break;
    }
    case 'pause':
    case 'unpause': {
      const container = find(state, rest[0] ?? '');
      if (container === undefined) exit(1, '', 'Error response from daemon: No such container\n');
      if (command === 'pause' && container.status === 'running') container.status = 'paused';
      else if (command === 'unpause' && container.status === 'paused') container.status = 'running';
      else exit(1, '', `Error response from daemon: Container ${container.id} is not ${command === 'pause' ? 'running' : 'paused'}\n`);
      exit(0, `${rest[0] ?? ''}\n`);
      break;
    }
    case 'image': {
      const ref = rest[rest.length - 1] ?? '';
      if (rest[0] !== 'inspect') exit(125, '', 'unknown image command\n');
      if (!state.images.includes(ref)) exit(1, '[]\n', `Error response from daemon: No such image: ${ref}\n`);
      exit(0, `${JSON.stringify([ref])}\n`);
      break;
    }
    case 'pull': {
      const ref = rest[rest.length - 1] ?? '';
      if (!state.pullable.includes(ref)) exit(1, '', `Error response from daemon: manifest unknown: ${ref}\n`);
      if (!state.images.includes(ref)) state.images.push(ref);
      exit(0, `${ref}\n`);
      break;
    }
    case 'network': {
      const name = rest[rest.length - 1] ?? '';
      if (rest[0] === 'inspect') {
        const network = state.networks.find((candidate) => candidate.name === name);
        if (network === undefined) exit(1, '', `Error response from daemon: network ${name} not found\n`);
        exit(0, `${JSON.stringify({ Name: network.name, Driver: network.driver, Options: network.options, EnableIPv6: network.enableIPv6 })}\n`);
      }
      if (rest[0] === 'create') {
        const options: Record<string, string> = {};
        for (let i = 1; i < rest.length - 1; i += 1) {
          if (rest[i] === '--opt') {
            const option = rest[i + 1] ?? '';
            options[option.slice(0, option.indexOf('='))] = option.slice(option.indexOf('=') + 1);
          }
        }
        const driver = rest[rest.indexOf('--driver') + 1] ?? 'bridge';
        state.networks.push({ name, driver, options, enableIPv6: rest.includes('--ipv6') });
        exit(0, `${'n'.repeat(64)}\n`);
      }
      exit(125, '', 'unknown network command\n');
      break;
    }
    default:
      exit(125, '', `unknown command: ${String(command)}\n`);
  }
}));
