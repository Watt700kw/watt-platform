/**
 * A machine supplier for the boot tests: registered under `beta`, configured when
 * `BETA_API_KEY` is set, and never asked for a machine. `WATT_SUPPLIER_MODULES` names
 * this file, which is how a deployment's own adapters are loaded.
 */

import type { MachineProvider } from '../../src/compute/ports.ts';
import { registerMachineSupplier } from '../../src/providers/machines.ts';

registerMachineSupplier('beta', (env) =>
  (env['BETA_API_KEY'] ?? '').trim() === ''
    ? null
    : { provider: { slug: 'beta' } as unknown as MachineProvider, where: 'beta (fixture)' },
);
