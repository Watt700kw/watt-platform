/**
 * The seam between renting a machine and the party that owns it.
 *
 * WATT owns no hardware. A machine class in the catalog, such as `rtx4090-24` at
 * 210,000 uc an hour, is resold from a provider whose cost is recorded in
 * `machine_offers` beside the SKU it is bought under. The customer is not told who the
 * provider is.
 *
 * The lifecycle, the meter, the hold and the receipts are written against this
 * interface, so the choice of provider can differ per deployment, machine class or
 * region without changing them.
 *
 * ## Two failure shapes
 *
 * `MachineProviderUnreachable` means the provider could not be asked: the API did not
 * answer, the token was refused, the region timed out. Nothing was allocated, nothing is
 * running and nothing may be charged. A caller that cannot tell "no machine" from "no
 * answer" would either bill for a machine nobody got or leave one running unbilled.
 *
 * A `refused` allocation means the provider answered and said no: no capacity in that
 * region, the class is sold out, the account is over quota. The customer is told,
 * nothing is charged, and another provider may be tried for the same class.
 *
 * ## The meter starts when the machine answers
 *
 * Under `spec/ledger.md`, a machine that never answered has no meter, and the
 * `instances` table enforces it: `ins_never_answered_never_charged` refuses any row with
 * `answered_at IS NULL` and a non-zero charge. Billing starts when `poll` reports
 * `running`, not when `allocate` returns. Provisioning time is not billed.
 */

/** What a customer asked for, resolved against the catalog. */
export type AllocationRequest = {
  /** The platform's instance id, so a provider that supports tagging can carry it. */
  readonly instanceId: string;
  /** The provider's own name for this machine, from `machine_offers.provider_sku`. */
  readonly providerSku: string;
  readonly region: string | null;
  /**
   * The customer's public keys, in `authorized_keys` form.
   *
   * Injected at allocation rather than afterwards: a machine that boots reachable with
   * no key on it could be reached by anyone first. An empty list is allowed, since a
   * provider may offer another way in, and a provider that cannot inject keys refuses.
   */
  readonly publicKeys: readonly string[];
  /**
   * The most this machine may cost the platform per hour, in integer micro-credits.
   *
   * A marketplace prices every host separately and changes prices without notice, so an
   * allocation with no ceiling could buy a machine for more than its hour sells for. An
   * adapter that rents from a marketplace refuses without one. An adapter with a fixed
   * price list may ignore it.
   */
  readonly maxCostUcPerHour?: number;
  /**
   * An opaque tag for the customer this machine is for, for a supplier that reports per
   * end customer. Never a wallet address, an email or anything else that names a person,
   * because the value is stored by a third party.
   */
  readonly customerRef?: string;
};

export type MachineAccess = {
  readonly host: string;
  readonly port: number;
  readonly username: string;
};

export type AllocationResult =
  | { readonly kind: 'allocated'; readonly providerInstanceId: string }
  | { readonly kind: 'refused'; readonly reason: string };

/**
 * Where a machine is, as the provider sees it.
 *
 * `gone` covers every way a machine stops existing without being asked to: the host took
 * it back, a spot bid lost, the provider reclaimed it. A marketplace provider produces
 * it regularly, and `spec/ledger.md` has a refund kind `instance_dropped` for it.
 */
export type MachineState = 'provisioning' | 'running' | 'gone';

export type MachineStatus = {
  readonly state: MachineState;
  /** Present once the machine is reachable. */
  readonly access: MachineAccess | null;
  /**
   * What the provider says this machine has cost so far, if it reports one.
   *
   * Recorded beside the charge so that the margin on a rental is measured rather than
   * assumed. Null when the provider does not report it, which is the usual case.
   */
  readonly providerCostUc: number | null;
};

export class MachineProviderUnreachable extends Error {
  readonly providerSlug: string;
  constructor(providerSlug: string, message: string) {
    super(message);
    this.name = 'MachineProviderUnreachable';
    this.providerSlug = providerSlug;
  }
}

/**
 * A machine as the provider sees it.
 *
 * `name` is what `allocate` asked the provider to call it, and it decides what a
 * reconciler may destroy. A machine whose name this platform did not choose belongs to
 * someone else, most likely started by hand in the provider's console, and must not be
 * destroyed.
 */
export type ProviderMachine = {
  readonly providerInstanceId: string;
  /** Null when the provider does not name machines, in which case it cannot be claimed. */
  readonly name: string | null;
  readonly state: MachineState;
};

/**
 * One card a provider is selling, as its catalog describes it now.
 *
 * `available` is the provider's statement that one is free. It is not a reservation: a
 * card listed as available can refuse a create a minute later. A price table may show
 * it, but a caller may not rely on it.
 */
export type ProviderCatalogEntry = {
  /** The provider's own id for the card, which is what `providerSku` holds. */
  readonly providerSku: string;
  readonly memoryGb: number;
  /** Integer micro-credits an hour, all in: the card plus whatever disk it must carry. */
  readonly costUcPerHour: number;
  readonly available: boolean;
  /**
   * How many are free, from a provider that reports a count. A supplier that reports
   * only whether it has any leaves this absent, and the sync then writes one or zero
   * rather than an invented count.
   */
  readonly availableCount?: number;
};

/**
 * A place machines can be rented from.
 *
 * Every method may throw `MachineProviderUnreachable` and nothing else. A provider that
 * lets its HTTP client's error escape forces the caller to guess between billing for
 * nothing and leaking a running machine.
 */
export type MachineProvider = {
  readonly slug: string;
  /**
   * Set by a provider that rents only at or under `maxCostUcPerHour`: how far over a
   * host's listed cost the rental may still land, in micro-credits an hour.
   *
   * The sync reads it, because only the sync knows the class rate the ceiling comes
   * from. A card whose cheapest free host plus this exceeds the ceiling cannot be rented
   * by any allocation, so it is not offered. Absent on a provider with a fixed price
   * list, which ignores the ceiling.
   */
  readonly priceSlackUc?: number;
  /** Asks for a machine. Returns as soon as the provider accepts, not when it boots. */
  allocate: (request: AllocationRequest, signal: AbortSignal) => Promise<AllocationResult>;
  /** Where the machine is now. Called on a loop until `running`, then while it runs. */
  poll: (providerInstanceId: string, signal: AbortSignal) => Promise<MachineStatus>;
  /**
   * Stops the machine and the provider's billing for it.
   *
   * Must be idempotent: destroying a machine that is already gone is a success. The stop
   * path retries, and a second call that threw would be reported as a machine still
   * running.
   */
  destroy: (providerInstanceId: string, signal: AbortSignal) => Promise<void>;
  /**
   * Every machine this account has that the provider has not reclaimed.
   *
   * This is the only way to find a lost machine. A machine can be lost in ways no
   * database row records: a `destroy` that failed while the caller was committing the
   * row terminal, an allocation whose id never reached the database because the process
   * died after the provider answered, and anything a previous deployment left behind.
   *
   * It costs one request per pass, and a lost machine costs money every second.
   */
  list: (signal: AbortSignal) => Promise<readonly ProviderMachine[]>;
  /**
   * What the provider is selling and what it costs, now.
   *
   * Optional, because `machine_offers` can be maintained by hand for a provider with no
   * readable catalog. The sync reports such a provider rather than silently skipping it,
   * so a price table that has stopped updating is noticed.
   */
  catalog?: (signal: AbortSignal) => Promise<readonly ProviderCatalogEntry[]>;
};

/**
 * The slug of the provider a deployment has when none is configured. Defined here, in
 * the lowest layer, so the lifecycle can recognise it without importing the context
 * that builds it.
 */
export const UNCONFIGURED_PROVIDER_SLUG = 'unconfigured';

/**
 * The slug of the community network, the provider a rental asks for with
 * `hosting: "community"` (`docs/marketplace.md` §10). Defined here for the same reason.
 */
export const COMMUNITY_PROVIDER_SLUG = 'community';
