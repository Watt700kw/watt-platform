/**
 * Compares what the provider is holding with what the database says it is holding.
 *
 * ## Why this exists
 *
 * A running machine can be leaked in three ways that share one property: its id is in no
 * row a sweeper reads, so reading the database cannot find it.
 *
 *   1. `abandon` commits the row terminal and then destroys at the provider, best
 *      effort. If the destroy fails with a 429, a 5xx, a network error or the 30 s
 *      timeout, the row is already `failed`, which is outside `LIVE_STATES`, so no
 *      poller, meter or hold sweeper looks at it again. The machine keeps running at
 *      the platform's cost.
 *   2. `createInstance` writes the row `requested`, allocates at the provider, and then
 *      writes the provider's id in a second statement. A process that dies in between
 *      leaves a real machine whose id was never recorded.
 *   3. Anything an earlier deployment left behind, or a machine created by a release
 *      that was rolled back.
 *
 * So this asks the provider what it has. That is one request per pass, and it is the
 * only question whose answer can contain a lost machine.
 *
 * ## What it may destroy
 *
 * `allocate` names every machine after the instance that asked for it, and that name is
 * the basis for ownership. A machine this platform did not name is left alone, logged
 * and counted. It is most likely something a person started in the provider's console.
 *
 * Of the machines it did name:
 *
 *   - a live row claiming that same id is expected, and is left alone;
 *   - a `requested` row with no id recorded is case 2 above, and is adopted rather than
 *     destroyed. The machine is real and the customer asked for it and is not yet being
 *     billed, so writing the id back restores the rental;
 *   - a terminal row, no row at all, or a live row holding a different id means the
 *     machine is destroyed. In each case the customer has been told it is not running.
 *
 * ## The two failure directions are not symmetric
 *
 * Destroying a machine that should be running costs a customer their work. Failing to
 * destroy one costs the platform money per second. Every uncertainty therefore resolves
 * towards leaving the machine alone: an unreadable list throws rather than reporting an
 * empty account, an unreadable row stops the pass, and an adoption that loses a race
 * waits for the next pass.
 */

import { ID_PREFIXES } from '../ledger/ids.ts';
import type { Pool } from '../ledger/db.ts';
import { UNCONFIGURED_PROVIDER_SLUG, type MachineProvider, type ProviderMachine } from './ports.ts';
import { LIVE_STATES, liveElsewhere, pgInstanceStore } from './store.ts';

/** One pass. Every number is a count of machines the provider reported. */
export type MachineReconciliation = {
  /** Everything the provider says it is holding, before any filtering. */
  readonly listed: number;
  /** Of those, ones whose name is one of this platform's instance ids. */
  readonly ours: number;
  /** Ones this platform did not name. Never touched; counted so that they are visible. */
  readonly foreign: number;
  /** Named here, with a live row claiming them. The ordinary case. */
  readonly expected: number;
  /** `requested` rows whose provider id had been lost and has now been written back. */
  readonly adopted: readonly string[];
  /** Machines no row claims, which were destroyed. */
  readonly destroyed: readonly string[];
  /** Machines that should have been destroyed and could not be. These are still costing money. */
  readonly undestroyed: readonly { readonly providerInstanceId: string; readonly error: string }[];
};

export type ReconcileDeps = {
  readonly pool: Pool;
  readonly provider: MachineProvider;
};

const LIVE = new Set<string>(LIVE_STATES);

/** Instance names are prefixed ULIDs. Anything else was not named by this platform. */
function looksLikeOurs(name: string | null): name is string {
  return name !== null && name.startsWith(`${ID_PREFIXES.instance}_`);
}

export async function reconcileMachines(
  deps: ReconcileDeps,
  args: { readonly nowIso: string; readonly signal?: AbortSignal },
): Promise<MachineReconciliation> {
  const controller = new AbortController();
  const signal = args.signal ?? controller.signal;
  const machines = await deps.provider.list(signal);

  const store = pgInstanceStore(deps.pool);
  const adopted: string[] = [];
  const destroyed: string[] = [];
  const undestroyed: { providerInstanceId: string; error: string }[] = [];
  let ours = 0;
  let foreign = 0;
  let expected = 0;

  for (const machine of machines) {
    /* Already reclaimed by the provider. Nothing is running or billing, so there is
     * nothing to decide and no destroy to send. */
    if (machine.state === 'gone') continue;

    if (!looksLikeOurs(machine.name)) {
      foreign += 1;
      continue;
    }
    ours += 1;

    const row = await store.findById(machine.name);

    if (row !== null && row.providerInstanceId === machine.providerInstanceId && LIVE.has(row.state)) {
      expected += 1;
      continue;
    }

    if (row !== null && row.providerInstanceId === null && row.state === 'requested') {
      /* Case 2: the allocation succeeded and the write that records it did not. The
       * machine is real and the customer is not being billed for it, because the meter
       * starts at `answered_at` and nothing has polled it. Adopting it puts the row back
       * on the path the poller reads, where the deadline and the meter apply.
       *
       * The provider that listed it is recorded too, because every later poll and stop
       * is routed by `provider_id`. */
      const providerId = await providerIdOf(deps);
      const moved = await store.transition({
        instanceId: row.id,
        from: ['requested'],
        patch: {
          state: 'provisioning',
          providerInstanceId: machine.providerInstanceId,
          ...(providerId === null ? {} : { providerId }),
        },
      });
      /* `null` means the row moved during the pass, most likely a stop. The next pass
       * sees a terminal row and destroys the machine then. Acting now could destroy a
       * customer's running machine. */
      if (moved !== null) adopted.push(row.id);
      continue;
    }

    await destroyMachine(deps, machine, destroyed, undestroyed, signal);
  }

  return {
    listed: machines.length,
    ours,
    foreign,
    expected,
    adopted,
    destroyed,
    undestroyed,
  };
}

/**
 * Refuses a deployment that rents from one provider while machines are live at another.
 *
 * A deployment asks only the providers it configures. After a configuration change, the
 * previous provider's machines would be out of reach: a customer's stop would close the
 * meter while its destroy went to the wrong provider, and the reconciler would never
 * list them. Each would run until deleted by hand. Refusing at boot leaves the previous
 * deployment serving.
 */
export async function refuseMachinesElsewhere(
  pool: Pool,
  providerSlugs: string | readonly string[],
): Promise<void> {
  const elsewhere = await liveElsewhere(pool, providerSlugs);
  if (elsewhere.length > 0) {
    const here = typeof providerSlugs === 'string' ? providerSlugs : (providerSlugs[0] ?? UNCONFIGURED_PROVIDER_SLUG);
    throw new MachinesLiveElsewhere(here, elsewhere);
  }
}

export class MachinesLiveElsewhere extends Error {
  constructor(
    providerSlug: string,
    elsewhere: readonly { readonly providerSlug: string; readonly instanceIds: readonly string[] }[],
  ) {
    const here = providerSlug === UNCONFIGURED_PROVIDER_SLUG ? 'no supplier' : providerSlug;
    const where = elsewhere
      .map((group) => `${String(group.instanceIds.length)} at ${group.providerSlug} (${group.instanceIds.slice(0, 5).join(', ')})`)
      .join('; ');
    const first = elsewhere[0]?.providerSlug ?? '';
    super(
      `machines are still live elsewhere: ${where}. This deployment rents from ${here}, so it ` +
        'could neither stop nor find them, and each would bill until deleted by hand. Keep ' +
        `renting from ${first} until they have ended; UPDATE providers SET enabled = false ` +
        `WHERE slug = '${first}' stops new rentals there meanwhile.`,
    );
    this.name = 'MachinesLiveElsewhere';
  }
}

/** The `providers` row of the adapter being reconciled, or null if it has none. */
async function providerIdOf(deps: ReconcileDeps): Promise<string | null> {
  const row = await deps.pool.one('SELECT id FROM providers WHERE slug = $1', [deps.provider.slug]);
  return row === null ? null : String(row['id']);
}

async function destroyMachine(
  deps: ReconcileDeps,
  machine: ProviderMachine,
  destroyed: string[],
  undestroyed: { providerInstanceId: string; error: string }[],
  signal: AbortSignal,
): Promise<void> {
  try {
    await deps.provider.destroy(machine.providerInstanceId, signal);
    destroyed.push(machine.providerInstanceId);
  } catch (error: unknown) {
    /* Collected rather than thrown, so one failed destroy does not prevent the others.
     * The next pass will see this machine again. */
    undestroyed.push({
      providerInstanceId: machine.providerInstanceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
