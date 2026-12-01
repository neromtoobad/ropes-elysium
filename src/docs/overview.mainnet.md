# Overview
> The onchain options exchange for Hyperliquid, in mainnet beta. What ROPES is, what works today, and what doesn't yet.

ROPES is an **options exchange for HYPE and KNTQ** (Kinetiq's token), built on **Elysium**, Kinetiq's Hyperliquid L2. You buy or sell calls and puts that expire anywhere from five minutes to one day out, and get paid on Hyperliquid's own price at expiry.

Everything that touches money happens inside the contracts: the order book matches, the collateral is locked, and every expiry settles there. Nobody runs a matching engine on a server.

## Mainnet beta

The book runs on Elysium mainnet (chain 99901) with **real USDC**, before an outside audit. To keep that risk small, the contracts enforce caps:

| Cap | Limit |
|---|---|
| One wallet, net of what it took out | $500 |
| One series | $2,000 |
| The whole book | $10,000 |
| One backstop vault | $5,000 |

Every owner action (caps, fees, listings, a new owner) is queued in public and can only run 48 hours later, so you see it coming. A guardian can pause new business at once; exits keep working while paused. Nobody can move funds out of the book: no such function exists. [Read the risks](/risk) before you trade.

## What works today

- **The trade screen** lists HYPE and KNTQ options on the onchain book (KNTQ as 100KNTQ: one option is 100 KNTQ, priced from Hyperliquid's KNTQ/USDC spot pair), with a model price on the live Hyperliquid price and the payoff of any order before you place it.
- **The backstop vault** for HYPE quotes both sides once depositors fund it; KNTQ has no vault. They start empty: until then, the book is traders' own orders.
- **Settlement**: the keeper posts Hyperliquid's 1-minute candle open at expiry; it is final 10 minutes later. A post more than 20% from the last one is refused by the contract, and a guardian can dispute a price inside its window.
- **/proof** reads the chain: every settlement checked against Hyperliquid's candle, the caps and how much of them is used, who can do what, and a log of every admin action.

## What's coming

- **When Elysium's HyperCore precompile goes live**: expiries settle from Hyperliquid's oracle read inside the contract, with no keeper in the price path. The switch waits a public 2-day delay. [The plan](/docs/hypercore-precompile).
- **After an outside audit**: higher caps.
- **Then**: more markets, chosen by holder vote.

## Read next

- [Quickstart](/docs/quickstart)
- [What an option is](/docs/options-101)
- [Collateral & payouts](/docs/collateral)
- [Settlement](/docs/settlement)
