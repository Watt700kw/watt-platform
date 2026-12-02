/**
 * `watt-agent`, the host agent's command line.
 *
 *     node /opt/watt-agent/src/main.ts register   check this machine and register it once
 *     node /opt/watt-agent/src/main.ts run        the service: register, then serve until stopped
 *     node /opt/watt-agent/src/main.ts status     what this agent knows, from this machine alone
 *
 * Options, for every command: `--config <path>` (default `/etc/watt-agent/agent.json`),
 * `--token <path>` (default `/etc/watt-agent/token`), `--state <dir>` (default
 * `/var/lib/watt-agent`); `status --json` prints the report as JSON.
 *
 * Exit status: 0 done, 1 failed, 2 a usage mistake.
 */

import { parseArgs } from 'node:util';

import { Agent } from './agent.ts';
import { createApiClient } from './api.ts';
import { ConfigError, loadConfig, loadToken } from './config.ts';
import { DEFAULT_CONFIG_PATH, DEFAULT_DOCKER_CONFIG, DEFAULT_PATH, DEFAULT_STATE_DIR, DEFAULT_TOKEN_PATH } from './constants.ts';
import { createRunner } from './exec.ts';
import { ALLOWED_IMAGES } from './image.ts';
import { realSystem } from './inventory.ts';
import { createLogger } from './log.ts';
import { acquireLock } from './state.ts';
import { formatStatus, statusReport } from './status.ts';

const USAGE = `usage: watt-agent <register|run|status> [--config <path>] [--token <path>] [--state <dir>] [--json]

  register   check this machine and register it with WATT once
  run        the service: register, then heartbeat and run jobs until stopped
  status     what this agent knows and what is running, without contacting WATT
`;

export async function main(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: 'string', default: DEFAULT_CONFIG_PATH },
        token: { type: 'string', default: DEFAULT_TOKEN_PATH },
        state: { type: 'string', default: DEFAULT_STATE_DIR },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const [command, ...extra] = parsed.positionals;
  if (parsed.values.help || command === undefined || extra.length > 0 || !['register', 'run', 'status'].includes(command)) {
    process.stderr.write(USAGE);
    return parsed.values.help ? 0 : 2;
  }
  const paths = { config: parsed.values.config, token: parsed.values.token, state: parsed.values.state };
  const run = createRunner({
    PATH: process.env['PATH'] ?? DEFAULT_PATH,
    DOCKER_CONFIG: process.env['DOCKER_CONFIG'] ?? DEFAULT_DOCKER_CONFIG,
  });

  if (command === 'status') {
    const report = await statusReport({ configPath: paths.config, tokenPath: paths.token, stateDir: paths.state, run });
    process.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatus(report));
    return 0;
  }

  const log = createLogger();
  let release: (() => void) | null = null;
  try {
    const config = loadConfig(paths.config);
    const token = loadToken(paths.token);
    release = acquireLock(paths.state, command);
    const api = createApiClient({ baseUrl: config.apiUrl, token });
    const agent = new Agent({ config, token, stateDir: paths.state, run, system: realSystem, images: ALLOWED_IMAGES, api, log });

    if (command === 'register') {
      await agent.prepare({ isolation: false });
      const outcome = await agent.register({ force: true });
      api.close();
      if (outcome.kind === 'registered') {
        log.info('registered: the running agent takes it from here', { machine: outcome.registered.machineId });
        return 0;
      }
      return 1;
    }

    const controller = new AbortController();
    const stop = (): void => {
      log.info('stopping');
      controller.abort();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    await agent.runUntil(controller.signal);
    return 0;
  } catch (error: unknown) {
    if (error instanceof ConfigError) log.error(error.message);
    else log.error('the agent stopped on an error', { error: error instanceof Error ? error.message : String(error) });
    return 1;
  } finally {
    release?.();
  }
}

process.exitCode = await main(process.argv.slice(2));
