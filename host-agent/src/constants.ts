/**
 * Every number the agent's side of the design fixes, in one file (`docs/marketplace.md`
 * D-13 and §7.2). The platform keeps its own in `src/marketplace/constants.ts`; the two
 * that must agree (the heartbeat interval and the long-poll) are also sent by the platform
 * on every reply, and the agent takes the platform's value inside the bounds below.
 *
 * Times are integer milliseconds unless the name says seconds.
 */

/** This release. Sent as `agent_version` and in the `User-Agent`. */
export const AGENT_VERSION = '0.1.0';

/* ------------------------------------------------------------------ intervals (§7.2) */

/** Heartbeat interval until the platform says otherwise, and the bounds on what it may say. */
export const HEARTBEAT_SECONDS = 15;
export const HEARTBEAT_SECONDS_MIN = 5;
export const HEARTBEAT_SECONDS_MAX = 60;
/** The long-poll on the job feed. The platform holds it at most this long. */
export const JOBS_WAIT_SECONDS = 25;
/**
 * Cut off from the platform this long, the agent pauses every WATT container: the platform
 * ends a rental it has not heard about for this long (`HOST_LOST_AFTER_MS`), and a container
 * that keeps running after that is GPU time nobody is billed for.
 */
export const AGENT_PAUSE_AFTER_MS = 60_000;
/** Cut off this long, every WATT container is stopped and removed regardless. */
export const AGENT_ORPHAN_AFTER_MS = 1_800_000;
/** How often the cut-off rule is looked at. */
export const WATCHDOG_INTERVAL_MS = 5_000;
/** How often the isolation rules are checked while running, besides before every start. */
export const ISOLATION_RECHECK_MS = 60_000;

/* -------------------------------------------------------------------------- HTTP */

export const CONNECT_TIMEOUT_MS = 10_000;
export const RESPONSE_TIMEOUT_MS = 30_000;
/** The long-poll's response timeout: the platform's hold plus ten seconds. */
export const LONG_POLL_TIMEOUT_MS = 35_000;
/** The platform refuses request bodies over this (`payload_too_large`). */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** What the agent will read of any reply before giving up on it. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Retries of a job event: 1 s doubling to 60 s, with jitter, for at most this many tries. */
export const RETRY_FIRST_MS = 1_000;
export const RETRY_MAX_MS = 60_000;
export const EVENT_ATTEMPTS = 8;
/** A registration the platform refused for an unmet requirement is retried this much later. */
export const REQUIREMENTS_RETRY_MS = 600_000;

/* -------------------------------------------------------------- container engine */

/** `docker stop -t` (§8.2), then a forced removal. */
export const STOP_GRACE_SECONDS = 10;
/** Every engine command but a pull and a check has to finish inside this. */
export const ENGINE_TIMEOUT_MS = 60_000;
/** A first pull of the image is several gigabytes. */
export const PULL_TIMEOUT_MS = 7_200_000;
/** The pre-rental check and the scrub (§9.3), container start included. */
export const CHECK_TIMEOUT_MS = 180_000;
/** The driver's query tool. It can be slow on a busy machine, never this slow. */
export const DRIVER_TIMEOUT_MS = 20_000;
/** How long the CUDA version read from the driver's header is reused. */
export const CUDA_VERSION_TTL_MS = 300_000;

/* -------------------------------------------------------- what the agent allows (§8) */

/** The highest process limit any container gets (§8.1 fixes it at 8,192). */
export const PIDS_LIMIT_MAX = 8_192;
/** Shared memory is half the RAM, up to this. */
export const SHM_MAX_GB = 16;
/** The most customer keys one container is given. */
export const MAX_PUBLIC_KEYS = 16;
/** The longest key line accepted: a 16,384-bit RSA key is about 2,800 characters. */
export const MAX_KEY_LINE = 4_096;
/** The most jobs one feed may hold. The platform sends at most one per GPU plus removals. */
export const MAX_FEED_JOBS = 64;
/** The most GPUs one machine lists (D-7). */
export const MAX_GPUS = 8;

/**
 * The GPU container toolkit release that carries the published container-escape fixes
 * (D-8). The platform refuses a machine below it at registration; the agent also refuses to
 * start a container below it, so lowering the platform's floor alone changes nothing here.
 */
export const MIN_GPU_TOOLKIT_VERSION = '1.17.8';

/**
 * The resolvers every container is given, chosen in this release rather than read from the
 * host's `/etc/resolv.conf` (§8.1): a container learns nothing of the host's network from
 * its DNS settings. Two public anycast resolvers.
 */
export const RESOLVERS = ['1.1.1.1', '9.9.9.9'] as const;

/**
 * The share of the uplink kept for the host's own traffic, the agent's heartbeats first
 * among it (§8.3), in percent. Every container's egress is limited to an even split of the
 * rest, so one rental cannot starve the heartbeats and end every rental on the machine.
 */
export const HOST_UPLINK_PERCENT = 20;

/* -------------------------------------------------------------------------- paths */

export const DEFAULT_CONFIG_PATH = '/etc/watt-agent/agent.json';
export const DEFAULT_TOKEN_PATH = '/etc/watt-agent/token';
export const DEFAULT_STATE_DIR = '/var/lib/watt-agent';
/** Where the engine CLI keeps its client state, out of `/root` (§6.3). */
export const DEFAULT_DOCKER_CONFIG = '/var/lib/watt-agent/engine';
/** The PATH commands are looked up on when the agent's own environment has none. */
export const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
