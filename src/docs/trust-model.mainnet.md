# Trust model & admin keys
> Who can do what in the mainnet beta, what nobody can do, and what changes next.

## Keys

| Key | Address | Can | Can't |
|---|---|---|---|
| **Owner** (through the Timelock) | Timelock [`0x355a…a311`](https://elysium.kinetiq.xyz/explorer/address/0x355a6060ca56432479b45c57722ddc6c26b0a311), admin `0xe7aa…9b40` | change caps, fees, listed markets, operator, guardian, fee recipient, vault limits; unpause | do any of it without a public 48-hour wait; move funds out of the book or a vault (no such function exists) |
| **Oracle owner** | `0xe7aa…9b40` | post a price itself after expiry (without the 20% limit) when the keeper hasn't; correct a price inside its 10-minute window; resolve a disputed price; change the keeper, guardians and move limit; propose the HyperCore price source (2-day delay) | change a price once it is final; post a price before expiry |
| **Guardian** | `0xe7aa…9b40` | pause new business at once; dispute a keeper price inside its window | unpause; stop exits; move funds |
| **Operator** (keeper) | `0x1fAB…dD60` | list series; post each expiry's price once; run the vaults' quotes within their limits | post before expiry; post a price more than 20% from the last one; settle a disputed price; withdraw from a vault |
| **Anyone** | | trade, mint, burn, cancel, redeem; deposit to or withdraw from a vault; call `settle` once a price is final | go past the caps |

The contracts are **not upgradeable**. The keeper's key was generated inside the hosting environment and has never been in the repo. The owner can replace it (through the timelock).

## The honest part

- **One wallet holds the admin roles in the beta**, not a multi-sig. The 48-hour timelock is what protects you from it on the book and vaults: you can see any change coming and leave first.
- **The oracle owner acts without the timelock**, because a wrong price has to be fixed inside 10 minutes. That means the owner can change a price during its window. Every post, correction, dispute and resolution is an onchain event, and [/proof](/proof) checks each final price against Hyperliquid's candle.
- **The code has not had an outside audit.** That is why the caps are small.

## Custody

Every dollar sits in the contracts, never in a wallet we run. Your collateral and orders are held by `OptionsBook`; vault deposits by each `BackstopVault`. You can always take your money out: cancel, burn a pair, withdraw, or redeem after expiry, even while paused.

## Price trust

Until Elysium's HyperCore precompile is live, the keeper posts Hyperliquid's 1-minute candle open at each expiry. That trust is bounded by the 20% move limit, the 10-minute dispute window, and [/proof](/proof). When the precompile ships, the contract reads Hyperliquid itself. See [Day one of the HyperCore precompile](/docs/hypercore-precompile).
