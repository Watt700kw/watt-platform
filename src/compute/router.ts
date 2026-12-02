/**
 * Which provider an instance belongs to, resolved per instance.
 *
 * A deployment can rent from a machine supplier and from the community network at the
 * same time (`docs/marketplace.md` §10.1), so the provider is a property of the
 * instance, not of the deployment: `instances.provider_id` → `providers.slug` → adapter.
 *
 * ## Two routers
 *
 * `singleProviderRouter` answers every instance with its one adapter. `ComputeDeps`
 * falls back to it when no router is passed, which suits a deployment with no community
 * provider and tests that build `{ pool, provider, meter }`.
 *
 * `multiProviderRouter` is strict: an instance whose provider this deployment does not
 * configure is an error, never a fallback. A guessed provider would send a stop to a
 * supplier that does not have the machine. The meter would close and the real machine
 * would keep running unbilled.
 */

import type { Queryable } from '../ledger/db.ts';
import { str } from '../ledger/rows.ts';
import type { MachineProvider } from './ports.ts';

/** What the lifecycle needs to know about an instance to route it. */
export type RoutableInstance = {
  readonly id: string;
  readonly providerId: string | null;
};

export type ProviderRouter = {
  /** The deployment's machine supplier: where a request without `hosting` goes. */
  readonly supplier: MachineProvider;
  /** Every adapter this deployment can reach, the supplier first. */
  readonly all: readonly MachineProvider[];
  /** Their slugs, in the same order. */
  readonly slugs: readonly string[];
  /** The adapter with this slug, or null when the deployment does not have it. */
  bySlug(slug: string): MachineProvider | null;
  /**
   * The adapter that rented this instance.
   *
   * @throws when the instance names a provider this deployment does not configure, or no
   *   provider at all. Callers only ask about an instance that has a provider instance.
   */
  forInstance(db: Queryable, instance: RoutableInstance): Promise<MachineProvider>;
};

/** Routes every instance to one adapter. */
export function singleProviderRouter(provider: MachineProvider): ProviderRouter {
  return {
    supplier: provider,
    all: [provider],
    slugs: [provider.slug],
    bySlug: (slug) => (slug === provider.slug ? provider : null),
    forInstance: () => Promise.resolve(provider),
  };
}

/**
 * The supplier plus the providers that run beside it, each instance routed to its own.
 *
 * Slugs must be unique across the set. A duplicate would make `bySlug` ambiguous, so it
 * is refused when the router is built.
 */
export function multiProviderRouter(
  supplier: MachineProvider,
  others: readonly MachineProvider[],
): ProviderRouter {
  const all = [supplier, ...others];
  const bySlug = new Map<string, MachineProvider>();
  for (const provider of all) {
    if (bySlug.has(provider.slug)) {
      throw new Error(`two machine providers share the slug ${provider.slug}; each must be unique`);
    }
    bySlug.set(provider.slug, provider);
  }
  return {
    supplier,
    all,
    slugs: all.map((provider) => provider.slug),
    bySlug: (slug) => bySlug.get(slug) ?? null,
    forInstance: async (db, instance) => {
      if (instance.providerId === null) {
        throw new Error(
          `instance ${instance.id} has no provider, so there is nothing to route it to; ` +
            'a caller asks only about an instance it allocated',
        );
      }
      const row = await db.one('SELECT slug FROM providers WHERE id = $1', [instance.providerId]);
      if (row === null) {
        throw new Error(`instance ${instance.id} names provider ${instance.providerId}, which does not exist`);
      }
      const slug = str(row, 'slug');
      const provider = bySlug.get(slug);
      if (provider === undefined) {
        throw new Error(
          `instance ${instance.id} was rented from ${slug}, which this deployment does not configure; ` +
            'refusing to guess where to send it',
        );
      }
      return provider;
    },
  };
}
