/**
 * Every number the community-hosts design fixes, in one file (`docs/marketplace.md` §2 and
 * §7.2). They are constants rather than database constraints: changing one is a deploy,
 * not a migration, and each is an operator decision the design names.
 *
 * Times are integer milliseconds and money is integer micro-credits, like everywhere else.
 */

/** D-4: the host earns 75% of what the customer is charged, locked on the job. */
export const HOST_SHARE_BPS = 7_500;

/** The provider slug of the community network. Never shown to a customer. */
export { COMMUNITY_PROVIDER_SLUG } from '../compute/ports.ts';

/** The host terms a host accepts at `POST /v1/host`, by version (§16). */
export const HOST_TERMS_VERSION = '2026-12-01';

/** The notice a customer acknowledges before their first community rental (D-10, §16). */
export const COMMUNITY_NOTICE_VERSION = '2026-12-01';

/* ---------------------------------------------------------------- intervals (§7.2) */

export const HEARTBEAT_SECONDS = 15;
/** D-12: no good heartbeat for this long ends a rental; no heartbeat at all, a machine. */
export const HOST_LOST_AFTER_MS = 60_000;
/**
 * A heartbeat this long after the machine's previous one is never good for any job on it,
 * so the silence before it is unconfirmed once a good one follows (§11.1). The agent's
 * `AGENT_PAUSE_AFTER_MS`: cut off this long, an agent has paused every container, and its
 * first heartbeat back is sent before it resumes them. The lost detector ends such a
 * machine's rentals at this point, except while it stands down — for two minutes after the
 * API starts, and while every machine is silent at once — and a silence it stood down for
 * was never seen served.
 */
export const HEARTBEAT_GAP_UNCONFIRMED_MS = 60_000;
export const JOBS_WAIT_SECONDS = 25;
/** How often a running job's SSH port is probed from outside. */
export const PROBE_INTERVAL_MS = 60_000;
/** How often a job awaiting its first successful probe is probed. */
export const FIRST_PROBE_INTERVAL_MS = 5_000;
/** Before a job's first success, failures count only after this long since it started. */
export const FIRST_PROBE_GRACE_MS = 60_000;
export const PROBE_TIMEOUT_MS = 5_000;
/** Three failed probes in a row end a rental (`probe_failed`). */
export const PROBE_FAILURES_TO_END = 3;
export const JOB_ACCEPT_WITHIN_MS = 60_000;
export const JOB_RUNNING_WITHIN_MS = 600_000;
/** A verification job past this is ordered removed and its check marked expired. */
export const CHECK_DEADLINE_MS = 300_000;
/** A check is redone after this on an idle GPU. */
export const CHECK_VALID_MS = 86_400_000;
/**
 * A GPU whose last check failed or ran out of time is checked again only after this. A
 * host whose agent reports its checks started and whose ports never answer would otherwise
 * get a fresh verification job per GPU every minute or so, each one a probe that waits out
 * its whole timeout. This interval still allows thirty-six tries in the three hours a new
 * machine has to pass (`MACHINE_VERIFY_WITHIN_MS`).
 */
export const RECHECK_AFTER_FAILED_CHECK_MS = 300_000;
/** A GPU unchecked for this long is not allocatable. */
export const CHECK_HARD_LIMIT_MS = 129_600_000;
/** A machine that has never passed a check by then is retired and its address released. */
export const MACHINE_VERIFY_WITHIN_MS = 10_800_000;
/** A machine back after being offline longer than this needs a fresh check. */
export const OFFLINE_RECHECK_AFTER_MS = 3_600_000;
/** The lost detector does nothing for this long after the API starts. */
export const LOST_DETECTOR_BOOT_GRACE_MS = 120_000;
/** A silence this long from every machine at once, with at least `…_MIN_ONLINE` online, is ours. */
export const GLOBAL_SILENCE_MS = 30_000;
export const GLOBAL_SILENCE_MIN_ONLINE = 3;
/** A machine whose last heartbeat is older than this is not offered a rental. */
export const ALLOCATION_HEARTBEAT_FRESH_MS = 45_000;
/** A machine back online is offered rentals only after this, which is two heartbeats. */
export const ONLINE_SETTLE_MS = 15_000;
/** The prober is unhealthy once it has not completed a pass for this long. */
export const PROBER_STALE_MS = 30_000;
/** How often the API runs the community loops: the prober, then the detectors and the stopper. */
export const MARKETPLACE_LOOP_MS = 5_000;
/**
 * No probe starts this long after a pass began, and every probe in flight ends within
 * `PROBE_TIMEOUT_MS`, so a pass lasts at most the sum whatever the hosts' ports do. What
 * a pass did not reach waits for the next one, first in line. Without the bound, a host
 * whose ports swallow every connection would stretch the pass past `PROBER_STALE_MS`, and
 * every other host's heartbeats would stop counting while it ran.
 */
export const PROBE_PASS_BUDGET_MS = 10_000;
/** Probes in flight at once: a pool, so one port that never answers holds up one slot. */
export const PROBE_CONCURRENCY = 16;
/**
 * Verification probes one host gets in a pass. Rentals are dialled before any
 * verification and are not capped: a rental is a customer's, and a wallet holds one live
 * machine at a time, on its own deposit, so nobody can make rentals by the hundred.
 */
export const VERIFICATION_PROBES_PER_HOST_PER_PASS = 8;

/* -------------------------------------------------------------- requirements (§5) */

export const MIN_AGENT_VERSION = '0.1.0';
/** The image's own floor: below it the GPU container toolkit refuses to start it. */
export const MIN_CUDA_VERSION = '12.4';
export const MIN_ENGINE_MAJOR = 24;
/** D-8: the toolkit release that carries the published container-escape fixes. */
export const MIN_GPU_TOOLKIT_VERSION = '1.17.8';
export const MIN_HOST_RESERVE_VCPUS = 2;
export const MIN_HOST_RESERVE_RAM_GB = 8;
/** Disk the image needs beside every rental's quota. */
export const IMAGE_DISK_GB = 60;
export const MAX_GPUS_PER_MACHINE = 8;
/** D-20. */
export const MAX_MACHINES_PER_HOST = 10;
/** Unbound tokens a host may hold at once, so a session cannot mint them without end. */
export const MAX_LIVE_TOKENS_PER_HOST = 20;
/** §8.1: every container's process limit. */
export const PIDS_LIMIT = 8_192;
/** §8.1: shared memory is half the RAM, up to this. */
export const SHM_MAX_GB = 16;

/* ------------------------------------------------------------------ payouts (D-6) */

export const PAYOUT_MINIMUM_UC = 20_000_000;
/** An accrual matures this long after it was written... */
export const ACCRUAL_MATURITY_MS = 604_800_000;
/** ...and not before its rental ended this long ago: the 72 h dispute window and a day. */
export const RENTAL_DISPUTE_HOLD_MS = 345_600_000;
/** The asset hosts are paid in, and the depth a recorded transfer must be at. */
export const PAYOUT_ASSET = 'USDG';
export const PAYOUT_CONFIRMATIONS = 12;
