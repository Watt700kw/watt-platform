# Providers

The adapters between this platform and the companies it buys from.

## Machine suppliers

The seam is `MachineProvider` in `src/compute/ports.ts`. This tree ships **no supplier
adapter**: which companies a deployment rents from is the deployment's business, and its
adapters live beside it.

| file | what it is |
|---|---|
| `machines.ts` | The registry. An adapter calls `registerMachineSupplier(name, factory)`; `WATT_SUPPLIER_MODULES` names the modules to import at boot and `WATT_MACHINE_PROVIDER` names the supplier that answers. |
| `money.ts` | A supplier's dollar price as integer micro-credits, rounded up. |

**Which one answers.** `WATT_MACHINE_PROVIDER` names it. Unset, the deployment rents
nothing from a supplier and refuses rental requests. A name nothing is registered under, or a
supplier with no credentials, refuses the boot and says which variable.

**The price ceiling.** Every allocation carries `maxCostUcPerHour`, the class rate less
`MARGIN_FLOOR_BPS` (a tenth) from `src/compute/instances.ts`. An adapter that honours it
declares `priceSlackUc`, and the catalog sync applies the same rule, so a class with no
host under its ceiling is written unavailable rather than sold and refused.

**A machine the supplier took away.** Every two minutes up to twenty running machines
are polled, longest unasked first, and one that reads `gone` on two polls fifteen seconds
apart is stopped as `provider_dropped`: meter closed at the first, row stopped, whatever
is left deleted.

**The customer tag.** `customerRefFor` in `src/compute/instances.ts` gives an adapter an
HMAC of the wallet id, keyed with `IP_DIGEST_SALT` under its own label: the same tag on
every rental the wallet makes, and nothing that leads back to the wallet or its address.

Machines offered by community hosts (`docs/marketplace.md`) are a provider of their own,
`src/marketplace/provider.ts`, and need no supplier.

## Models and screening

| file | what it is |
|---|---|
| `placeholder.ts` | Draws a labelled picture locally, for demos. Refused under a production `WATT_ENV`. |
| `screening/` | The vendors that screen prompts and results. See `src/safety/GATES.md`. |
