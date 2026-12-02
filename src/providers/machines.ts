/**
 * Which machine supplier a deployment has, from its environment.
 *
 * The module that rents machines does not know which company it is renting from, and
 * neither does this repository. A supplier is an adapter that implements
 * `MachineProvider` (`src/compute/ports.ts`) and registers itself here under a name. This
 * tree ships none: the adapters a deployment uses live beside it, are loaded at boot from
 * `WATT_SUPPLIER_MODULES`, and are chosen by `WATT_MACHINE_PROVIDER`.
 *
 * With nothing registered or nothing chosen the answer is `null`, and the caller falls
 * back to `unconfiguredMachineProvider()`: the deployment answers the operation with a
 * refusal and charges nothing. Machines offered by community hosts
 * (`docs/marketplace.md`) need no supplier and are unaffected.
 *
 * ## Writing an adapter
 *
 * ```ts
 * import { registerMachineSupplier } from '<this tree>/src/providers/machines.ts';
 *
 * registerMachineSupplier('example', (env) => {
 *   const apiKey = (env['EXAMPLE_API_KEY'] ?? '').trim();
 *   if (apiKey === '') return null;            // not configured: say so, do not guess
 *   return { provider: exampleProvider({ apiKey }), where: 'example' };
 * });
 * ```
 *
 * A factory that returns `null` is a supplier with no credentials. One that throws stops
 * the boot with its message, which is the right outcome for a setting that would
 * otherwise rent at the wrong price.
 */

import type { MachineProvider } from '../compute/ports.ts';

export type MachineProviderChoice = {
  readonly provider: MachineProvider;
  /** For the boot banner, so an operator can see which one answered. */
  readonly where: string;
};

export type MachineSupplierFactory = (
  env: Record<string, string | undefined>,
) => MachineProviderChoice | null;

/** Names the supplier a deployment rents from. */
export const MACHINE_PROVIDER_VARIABLE = 'WATT_MACHINE_PROVIDER';
/** Module specifiers to import at boot, comma separated. Each registers its suppliers. */
export const SUPPLIER_MODULES_VARIABLE = 'WATT_SUPPLIER_MODULES';

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const suppliers = new Map<string, MachineSupplierFactory>();

/**
 * Makes a supplier choosable by name.
 *
 * A name registered twice is refused: two adapters answering to one name would make
 * `WATT_MACHINE_PROVIDER` mean whichever loaded last.
 */
export function registerMachineSupplier(name: string, factory: MachineSupplierFactory): void {
  if (!NAME.test(name)) throw new Error(`a supplier's name is a lowercase word, not ${JSON.stringify(name)}`);
  if (suppliers.has(name)) throw new Error(`a machine supplier called ${name} is already registered`);
  suppliers.set(name, factory);
}

/** For tests, which register suppliers of their own. */
export function forgetMachineSuppliers(): void {
  suppliers.clear();
}

/** Imports every module `WATT_SUPPLIER_MODULES` names, in order. Called once, at boot. */
export async function loadSupplierModules(
  env: Record<string, string | undefined> = process.env,
  load: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<readonly string[]> {
  const specifiers = (env[SUPPLIER_MODULES_VARIABLE] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  for (const specifier of specifiers) {
    try {
      await load(specifier);
    } catch (error: unknown) {
      throw new Error(
        `${SUPPLIER_MODULES_VARIABLE}: ${specifier} did not load (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
  }
  return specifiers;
}

/**
 * Builds the supplier `WATT_MACHINE_PROVIDER` names, or returns null when it names none.
 *
 * A value that names nothing registered refuses the boot: a typo that fell back to
 * another supplier would rent from the one the operator just tried to leave. So does a
 * supplier that is named and has no credentials.
 */
export function readMachineProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
): MachineProviderChoice | null {
  const raw = (env[MACHINE_PROVIDER_VARIABLE] ?? '').trim();
  if (raw === '') return null;

  const named = raw.toLowerCase();
  const factory = suppliers.get(named);
  if (factory === undefined) {
    /* Echoed only when it looks like a name: a key pasted into the wrong variable must
     * not end up in the boot log. */
    const value = NAME.test(named) ? `is ${JSON.stringify(raw)}` : 'is set';
    const known = [...suppliers.keys()].sort();
    throw new Error(
      `${MACHINE_PROVIDER_VARIABLE} ${value}, and ` +
        (known.length === 0
          ? `no supplier is registered. Name the modules that provide one in ${SUPPLIER_MODULES_VARIABLE}.`
          : `the registered suppliers are ${known.join(', ')}.`),
    );
  }

  const choice = factory(env);
  if (choice === null) {
    throw new Error(`${MACHINE_PROVIDER_VARIABLE} is ${named} and it is not configured, so there is nothing to rent from.`);
  }
  return choice;
}
