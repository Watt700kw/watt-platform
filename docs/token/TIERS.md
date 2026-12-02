# $WATT tiers

What holding $WATT does on the platform today.

## What a tier is

A wallet signs in to WATT. The platform reads how much $WATT that wallet holds on
Robinhood Chain and gives it a tier. A tier raises one limit: **how many machines the
wallet may run at once.**

| Tier | $WATT in the wallet | Machines at once |
|---|---|---|
| none | under 100,000 | 1 |
| bronze | 100,000 | 2 |
| silver | 500,000 | 3 |
| gold | 2,000,000 | 5 |

Nothing is sent to WATT and nothing is locked. The tokens stay in the holder's wallet and
the platform holds no $WATT for anybody. Rentals are still paid in USDG, by the second, at
the same rate for every wallet.

## How it is decided

- The balance is `balanceOf` on the token contract
  (`0xe7f2fd9c17ec5488358d41b44e5526f748e0063a`), for the address the wallet signed in
  with. Whole tokens count; a fraction of a token does not.
- It is read when a machine is requested, and an answer is kept for at most one minute.
- A wallet that moves its tokens out keeps the machines it already has. It starts no new
  one beyond what its new balance allows.
- If the chain cannot be read, the last answer stands for ten minutes. After that the
  wallet has one machine, like any other. A slow chain never refuses anybody their one
  machine.

## What a tier is not

- Not a discount: every wallet pays the same rate.
- Not a yield: holding pays nothing.
- Not a lock: a later version may ask holders to lock $WATT in a reviewed contract. This
  version does not, and a balance can be bought, used and sold. That is a known weakness
  of reading a balance.

## For the operator

`WATT_TOKEN_TIERS` sets the table, as `name:min_tokens:machines` separated by commas,
lowest first:

```
WATT_TOKEN_TIERS=bronze:100000:2,silver:500000:3,gold:2000000:5
```

Unset, the table above is used. `off` turns tiers off: every wallet has one machine and
the chain is never asked. A table that does not parse stops the service at boot, with the
reason. No tier may allow more than 8 machines; the database refuses a ninth.

`GET /v1/token` tells a signed-in wallet its balance, its tier and the whole table.

## How the limit is enforced

Each live machine takes a numbered slot, 1 to the wallet's limit, and a unique index
refuses two live machines of one wallet in one slot (`spec/data-model.md`, migration
`0004`). Every machine has its own hold and its own meter. If the balance cannot pay for
all of a wallet's machines, the ones it cannot pay for are stopped and the wallet is
never charged more than it has.
