/**
 * `watt-agent status`: what this agent knows and what is running, read from this machine
 * alone. It sends nothing to the platform (so it uses no sequence number and cannot disturb
 * a running agent) and never prints the token, only whether its file is in order.
 */

import { loadConfig, loadToken, type AgentConfig } from './config.ts';
import { AGENT_VERSION } from './constants.ts';
import { listContainers, type Container } from './engine.ts';
import type { Runner } from './exec.ts';
import { queryGpus, selectGpus, type GpuInfo } from './inventory.ts';
import { StateStore, type AgentState } from './state.ts';

export type StatusReport = {
  readonly version: string;
  readonly configPath: string;
  readonly config: AgentConfig | null;
  readonly configProblem: string | null;
  readonly tokenPath: string;
  readonly tokenProblem: string | null;
  readonly state: AgentState;
  readonly gpus: readonly (GpuInfo & { readonly listed: boolean })[] | null;
  readonly containers: readonly Container[] | null;
  readonly engineProblem: string | null;
};

export async function statusReport(args: {
  readonly configPath: string;
  readonly tokenPath: string;
  readonly stateDir: string;
  readonly run: Runner;
}): Promise<StatusReport> {
  let config: AgentConfig | null = null;
  let configProblem: string | null = null;
  try {
    config = loadConfig(args.configPath);
  } catch (error: unknown) {
    configProblem = error instanceof Error ? error.message : String(error);
  }
  let tokenProblem: string | null = null;
  try {
    loadToken(args.tokenPath);
  } catch (error: unknown) {
    tokenProblem = error instanceof Error ? error.message : String(error);
  }
  const state = StateStore.read(args.stateDir);
  const all = await queryGpus(args.run).catch(() => null);
  const listed = new Set(state.acceptedGpus);
  const gpus =
    all === null
      ? null
      : (config === null ? all : selectGpus(all, config.gpus)).map((gpu) => ({ ...gpu, listed: listed.has(gpu.uuid) }));
  let containers: Container[] | null = null;
  let engineProblem: string | null = null;
  try {
    containers = await listContainers(args.run);
  } catch (error: unknown) {
    engineProblem = error instanceof Error ? error.message : String(error);
  }
  return {
    version: AGENT_VERSION,
    configPath: args.configPath,
    config,
    configProblem,
    tokenPath: args.tokenPath,
    tokenProblem,
    state,
    gpus,
    containers,
    engineProblem,
  };
}

function ago(ms: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - ms) / 1_000));
  if (seconds < 120) return `${String(seconds)} s ago`;
  if (seconds < 7_200) return `${String(Math.floor(seconds / 60))} min ago`;
  return `${String(Math.floor(seconds / 3_600))} h ago`;
}

export function formatStatus(report: StatusReport, nowMs: number = Date.now()): string {
  const lines: string[] = [`watt-agent ${report.version}`];
  const row = (label: string, value: string): void => {
    lines.push(`${label.padEnd(16)}${value}`);
  };
  row('configuration', report.configProblem ?? report.configPath);
  if (report.config !== null) {
    row('api', report.config.apiUrl);
    row('address', `${report.config.publicIpv4}, ports ${String(report.config.sshPortFirst)}-${String(report.config.sshPortLast)}`);
  }
  row('token', report.tokenProblem ?? `${report.tokenPath} (readable by its owner only)`);
  const { state } = report;
  row('machine', state.machineId === null ? 'not registered' : `${state.machineId} (${state.machineState ?? 'unknown'})`);
  row(
    'last heartbeat',
    state.lastHeartbeatOkAtMs === null
      ? 'never'
      : `${new Date(state.lastHeartbeatOkAtMs).toISOString()} (${ago(state.lastHeartbeatOkAtMs, nowMs)})`,
  );
  if (state.lastError !== null) row('last problem', state.lastError);
  if (report.gpus === null) row('GPUs', 'nvidia-smi does not answer');
  else if (report.gpus.length === 0) row('GPUs', 'none');
  else {
    lines.push('GPUs');
    for (const gpu of report.gpus) {
      lines.push(
        `  ${String(gpu.index)}  ${gpu.uuid}  ${gpu.name}  ${String(Math.floor(gpu.memoryBytes / 1_048_576))} MiB  ${gpu.listed ? 'listed' : 'not listed'}`,
      );
    }
  }
  if (report.containers === null) row('containers', report.engineProblem ?? 'the container engine does not answer');
  else if (report.containers.length === 0) row('containers', 'none');
  else {
    lines.push('containers');
    for (const container of report.containers) {
      const access =
        report.config !== null && container.port !== null && container.role !== 'check'
          ? `  ssh root@${report.config.publicIpv4} -p ${String(container.port)}`
          : '';
      lines.push(`  ${container.jobId ?? container.name}  ${container.role ?? '?'}  ${container.status}${access}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
