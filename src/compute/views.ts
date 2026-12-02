/**
 * The wire shapes, from `openapi.yaml`'s `MachineClass`, `Instance` and `InstanceAccess`.
 *
 * Built field by field rather than spread from the row. An `instances` row carries
 * `provider_id`, `provider_instance_id`, `provider_cost_uc` and the raw `access` blob,
 * and the first three must never reach a customer:
 *
 *   - `provider_id` and `provider_instance_id` name the supplier and the handle the
 *     machine is rented under. (A supplier's SSH hostname can still reveal it; hiding
 *     that would need a proxy.)
 *   - `provider_cost_uc` is the margin on this customer's rental. `spec/ledger.md` §4.3
 *     publishes margin in aggregate from the ledger, not per rental.
 *
 * A spread would start serving any column added later, so there is none.
 * `routes.test.ts` asserts that no key of a response matches /provider/, over a row
 * that has every such column set.
 *
 * Nothing here reads a clock or a database. Every figure arrives as an argument, so
 * `seconds_of_balance_remaining` is a function of the balance the caller looked up.
 */

import { SECONDS_PER_HOUR } from '../ledger/money.ts';
import type { InstanceAccess, InstanceRow, InstanceState } from './store.ts';

/* ------------------------------------------------------------ the catalog */

/**
 * A `machine_classes` row plus `available`.
 *
 * `available` is not a column. It is computed from `machine_offers` with a freshness
 * window: `openapi.yaml` counts an offer not re-observed for ten minutes as unavailable,
 * so a dead catalog sync fails closed. The reader computes it and passes it in.
 */
export type MachineClassDetail = {
  readonly slug: string;
  readonly displayName: string;
  readonly memoryGb: number;
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskGb: number;
  readonly rateUcPerHour: number;
  readonly available: boolean;
  /**
   * When availability for this class was last observed, or null if it never has been:
   * the newest `observed_at` across its offers, whatever they reported.
   *
   * `available: false` alone cannot distinguish "sold out a minute ago" from "the sync
   * has not run since yesterday". This field does, and a client can render it as
   * "checked 20s ago".
   */
  readonly availabilityObservedAt: string | null;
  /** Whether a request with `hosting: "community"` could rent one (`docs/marketplace.md` §10.4). */
  readonly communityAvailable: boolean;
  /** Community GPUs of the class free at the last sync. */
  readonly communityAvailableCount: number;
  readonly communityAvailabilityObservedAt: string | null;
  readonly updatedAt: string;
};

export type MachineClassView = {
  slug: string;
  display_name: string;
  memory_gb: number;
  vcpus: number;
  ram_gb: number;
  disk_gb: number;
  rate_uc_per_hour: number;
  rate_uc_per_second_display: string;
  available: boolean;
  availability_observed_at: string | null;
  community_available: boolean;
  community_available_count: number;
  community_availability_observed_at: string | null;
  updated_at: string;
};

/**
 * How many decimal places the per-second price is printed to.
 *
 * Seven, as in the published figures: `0.0000583` for the rtx 4090 and `0.0002000` for
 * the l40s, trailing zeros included. `test/harness/site.ts` compares the landing page's
 * per-second price against this exact string, so the width is part of the contract.
 */
const DISPLAY_PLACES = 7;
const DISPLAY_SCALE = 10_000_000;

/**
 * `rate_uc_per_hour` as dollars per second, truncated, for the price table.
 *
 * The value is in dollars although the field is named `rate_uc_per_second_display`.
 * `openapi.yaml` gives `0.0000583` as the example for the rtx 4090, which is
 * `$0.21/hour ÷ 3600`. `test/harness/fixtures/catalog.json` carries the same figures and
 * `site.ts` renders them with a `$`. This function follows the published examples.
 *
 * It uses integer arithmetic, not `toFixed`. The value is display only and the meter
 * never uses it, but a float here would still violate `spec/ledger.md` §2.2.
 * `rate_uc_per_hour × 10 / 3600` is the price in units of 10⁻⁷ dollars per second,
 * floored once, and `padStart` inserts the decimal point.
 *
 * Truncated rather than rounded, so the printed price is never higher than the price
 * charged.
 */
export function perSecondDisplay(rateUcPerHour: number): string {
  // × 10 converts micro-credits per hour into ten-millionths of a dollar per hour, the
  // unit the display needs once divided by the seconds in an hour.
  const tenMillionths = Math.floor((rateUcPerHour * 10) / SECONDS_PER_HOUR);
  const whole = Math.floor(tenMillionths / DISPLAY_SCALE);
  const fraction = tenMillionths - whole * DISPLAY_SCALE;
  return `${String(whole)}.${String(fraction).padStart(DISPLAY_PLACES, '0')}`;
}

export function machineClassView(machineClass: MachineClassDetail): MachineClassView {
  return {
    slug: machineClass.slug,
    display_name: machineClass.displayName,
    memory_gb: machineClass.memoryGb,
    vcpus: machineClass.vcpus,
    ram_gb: machineClass.ramGb,
    disk_gb: machineClass.diskGb,
    rate_uc_per_hour: machineClass.rateUcPerHour,
    rate_uc_per_second_display: perSecondDisplay(machineClass.rateUcPerHour),
    available: machineClass.available,
    availability_observed_at: machineClass.availabilityObservedAt,
    community_available: machineClass.communityAvailable,
    community_available_count: machineClass.communityAvailableCount,
    community_availability_observed_at: machineClass.communityAvailabilityObservedAt,
    updated_at: machineClass.updatedAt,
    /* `provider_cost_uc_per_hour` is on the source row and deliberately absent here. The
     * catalog endpoint is unauthenticated, so including it would publish the cost base. */
  };
}

/* ----------------------------------------------------------- the instance */

export type InstanceView = {
  id: string;
  machine_class: string;
  display_name: string;
  state: InstanceState;
  rate_uc_per_hour: number;
  requested_at: string;
  answered_at: string | null;
  stopped_at: string | null;
  stop_reason: string | null;
  metered_seconds: number;
  charged_uc: number;
  attempt_count: number;
  seconds_of_balance_remaining: number | null;
  notebook_url: string | null;
  /** Where it runs: from a machine supplier, or on a host's GPU (`docs/marketplace.md` D-10). */
  hosting: 'supplier' | 'community';
};

/** The states in which no meter is running, so no runway can be quoted. */
const TERMINAL: readonly InstanceState[] = ['stopped', 'failed'];

/**
 * How long this machine can keep running on the spendable balance.
 *
 * `openapi.yaml`: at the current rate and available balance, null when stopped, with a
 * warning raised at 600. The 600 is `LOW_BALANCE_SECONDS`. `src/ledger/charge.ts`
 * computes the same quantity to decide whether to raise `balance.low`, and this uses the
 * same expression, `Math.floor(available × 3600 / rate)`, so the field and the event
 * report the same number.
 *
 * It uses `available_uc`, not `balance_uc`. A balance reserved by a hold cannot pay for
 * anything, so the gross balance would overstate the runway.
 *
 * Truncated, so the quote is never longer than the machine can run.
 */
export function secondsOfBalanceRemaining(rateUcPerHour: number, availableUc: number): number {
  if (rateUcPerHour <= 0) {
    // `ins_rate_positive` makes this unreachable from a real row. The guard avoids
    // `Infinity` in a field typed as an integer.
    return 0;
  }
  return Math.floor((Math.max(0, availableUc) * SECONDS_PER_HOUR) / rateUcPerHour);
}

/**
 * One instance.
 *
 * `machine_class` is the slug and `display_name` is the human name, so this takes the
 * class: the row holds `machine_class_id`, and `openapi.yaml` defines
 * `Instance.machine_class` as the slug actually allocated.
 *
 * `availableUc` is the wallet's spendable balance at the instant the caller looked, or
 * null when the caller did not look. Null means no runway is quoted on this response. A
 * terminal instance gets null because it has no meter.
 */
export function instanceView(
  instance: InstanceRow,
  machineClass: { readonly slug: string; readonly displayName: string },
  balance: { readonly availableUc: number | null },
): InstanceView {
  const live = !TERMINAL.includes(instance.state);
  return {
    id: instance.id,
    machine_class: machineClass.slug,
    display_name: machineClass.displayName,
    state: instance.state,
    /* The locked rate from the instance row, never the class's current rate. A catalog
     * rate change does not touch a running machine (`openapi.yaml`), so the receipt and
     * this field must both show the locked rate. */
    rate_uc_per_hour: instance.rateUcPerHour,
    requested_at: instance.requestedAt,
    answered_at: instance.answeredAt,
    stopped_at: instance.stoppedAt,
    stop_reason: instance.stopReason,
    metered_seconds: instance.meteredSeconds,
    charged_uc: instance.chargedUc,
    attempt_count: instance.attemptCount,
    seconds_of_balance_remaining:
      live && balance.availableUc !== null
        ? secondsOfBalanceRemaining(instance.rateUcPerHour, balance.availableUc)
        : null,
    /* The notebook tunnel, when there is one. `InstanceCreateRequest.notebook` is
     * accepted and recorded in `instances.requested`, but `MachineProvider` cannot yet
     * request a tunnel, so nothing writes `access.tunnel` and this is null for every
     * instance today. It is read from the blob so that it works once a provider returns
     * one. */
    notebook_url: instance.access?.tunnel?.url ?? null,
    hosting: instance.requested['hosting'] === 'community' ? 'community' : 'supplier',
  };
}

export type InstanceListView = {
  data: InstanceView[];
  page: { next_cursor: string | null; has_more: boolean };
};

/* ------------------------------------------------------------- the access */

export type InstanceAccessView = {
  ssh: { host: string; port: number; user: string; command: string };
  notebook?: { url: string; expires_at: string };
};

/**
 * The connection details, with the `ssh` line written out.
 *
 * `-p` is always present, including for port 22. The line is meant to be copied and
 * pasted, a rented GPU is rarely on port 22, and a missing port fails with only
 * "connection refused".
 *
 * `StrictHostKeyChecking` is not disabled in this line. Disabling it would skip the
 * check that notices a different machine answering on that host and port.
 */
export function instanceAccessView(access: InstanceAccess): InstanceAccessView {
  const ssh = {
    host: access.ssh.host,
    port: access.ssh.port,
    user: access.ssh.user,
    command: `ssh -p ${String(access.ssh.port)} ${access.ssh.user}@${access.ssh.host}`,
  };
  return access.tunnel === undefined
    ? { ssh }
    : { ssh, notebook: { url: access.tunnel.url, expires_at: access.tunnel.expires_at } };
}
