/**
 * Which supplier a deployment gets from its environment.
 *
 * This tree ships no supplier, so every supplier here is registered by the test. The
 * rule under test: a deployment rents from the supplier it names, or does not boot.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import type { MachineProvider } from '../compute/ports.ts';
import {
  forgetMachineSuppliers,
  loadSupplierModules,
  readMachineProviderFromEnv,
  registerMachineSupplier,
} from './machines.ts';

const provider = (slug: string) => ({ slug }) as unknown as MachineProvider;

/** A supplier that is configured when its key is set. */
function register(name: string): void {
  registerMachineSupplier(name, (env) => {
    const key = (env[`${name.toUpperCase()}_API_KEY`] ?? '').trim();
    return key === '' ? null : { provider: provider(name), where: `${name} (test)` };
  });
}

beforeEach(() => forgetMachineSuppliers());

describe('choosing a machine supplier from the environment', () => {
  test('nothing chosen is null, not a guess, even with suppliers registered and configured', () => {
    assert.equal(readMachineProviderFromEnv({}), null);
    register('alpha');
    assert.equal(readMachineProviderFromEnv({ ALPHA_API_KEY: 'k' }), null);
    assert.equal(readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: '  ', ALPHA_API_KEY: 'k' }), null);
  });

  test('the named supplier answers, whatever else is registered', () => {
    register('alpha');
    register('beta');
    const env = { ALPHA_API_KEY: 'a', BETA_API_KEY: 'b' };
    assert.equal(readMachineProviderFromEnv({ ...env, WATT_MACHINE_PROVIDER: 'beta' })?.provider.slug, 'beta');
    assert.equal(readMachineProviderFromEnv({ ...env, WATT_MACHINE_PROVIDER: ' Alpha ' })?.where, 'alpha (test)');
  });

  test('a name nothing answers to refuses the boot and lists the ones that do', () => {
    register('alpha');
    register('beta');
    assert.throws(
      () => readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: 'gamma' }),
      /WATT_MACHINE_PROVIDER is "gamma", and the registered suppliers are alpha, beta\./,
    );
  });

  test('with no supplier registered, the refusal says where one comes from', () => {
    assert.throws(
      () => readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: 'alpha' }),
      /no supplier is registered\. Name the modules that provide one in WATT_SUPPLIER_MODULES\./,
    );
  });

  test('a key pasted into the wrong variable is not echoed', () => {
    register('alpha');
    assert.throws(
      () => readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: 'sk_live_Abc123+/secret==' }),
      (error: unknown) => error instanceof Error && !error.message.includes('secret') && /is set, and/.test(error.message),
    );
  });

  test('a supplier that is named and not configured refuses the boot', () => {
    register('alpha');
    assert.throws(
      () => readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: 'alpha' }),
      /WATT_MACHINE_PROVIDER is alpha and it is not configured/,
    );
  });

  test('a supplier whose own setting is wrong stops the boot with its message', () => {
    registerMachineSupplier('alpha', () => {
      throw new Error('ALPHA_TIER is not set');
    });
    assert.throws(() => readMachineProviderFromEnv({ WATT_MACHINE_PROVIDER: 'alpha' }), /ALPHA_TIER is not set/);
  });

  test('refuses a second supplier registered under the same name', () => {
    register('alpha');
    assert.throws(() => register('alpha'), /already registered/);
    assert.throws(() => registerMachineSupplier('Not A Name', () => null), /lowercase word/);
  });
});

describe('WATT_SUPPLIER_MODULES', () => {
  test('imports each module named, in order, and nothing when unset', async () => {
    const loaded: string[] = [];
    const load = (specifier: string) => {
      loaded.push(specifier);
      return Promise.resolve();
    };
    assert.deepEqual(await loadSupplierModules({}, load), []);
    assert.deepEqual(await loadSupplierModules({ WATT_SUPPLIER_MODULES: ' ./a.ts, @scope/b ,' }, load), ['./a.ts', '@scope/b']);
    assert.deepEqual(loaded, ['./a.ts', '@scope/b']);
  });

  test('a module that does not load stops the boot and names it', async () => {
    await assert.rejects(
      () => loadSupplierModules({ WATT_SUPPLIER_MODULES: './missing.ts' }, () => Promise.reject(new Error('not found'))),
      /WATT_SUPPLIER_MODULES: \.\/missing\.ts did not load \(not found\)/,
    );
  });
});
