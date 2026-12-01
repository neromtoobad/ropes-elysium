# Quickstart
> Trade your first option on the mainnet beta: a wallet, a little HYPE for gas, and USDC on Elysium.

> **Beta.** Real USDC, not yet audited, capped at $500 per wallet. Only put in what you can lose. [Read the risks](/risk).

## 1. A wallet on Elysium

Any EVM wallet works (MetaMask, Rabby, Coinbase Wallet). Tap **Connect** on [/trade](/trade) and the site offers to add the network. To add it by hand:

| Field | Value |
|---|---|
| Network name | Elysium |
| RPC | `https://rpc.elysium.kinetiq.xyz` |
| Chain ID | `99901` |
| Currency | HYPE |
| Explorer | `https://elysium.kinetiq.xyz/explorer` |

## 2. HYPE for gas, USDC to trade

- **HYPE** pays gas on Elysium. A trade costs well under a cent, so a few cents of HYPE lasts a long time. Bring HYPE to HyperEVM, then bridge it to Elysium through Kinetiq's official bridge (it arrives as gas). Check the bridge address on Kinetiq's own channels: copycat bridges exist.
- **USDC** is the only collateral. ROPES uses one contract: `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`. A token that calls itself USDC at any other address is not accepted.

## 3. Trade

1. Open [/trade](/trade). Pick HYPE or 100KNTQ (Kinetiq's token; one option is 100 KNTQ), an expiry (5 minutes to 1 day) and a strike on the rope.
2. **Buy** a call if you think the price ends above the strike, a put if below. The most you can lose is what you paid.
3. **Sell (write)** an option to collect the premium: the book locks the strike in USDC until expiry, and you keep whatever the buyer is not owed.
4. Your wallet asks to approve the exact USDC this order needs (never an unlimited allowance), then to place the order.
5. After expiry, the settlement price is posted and final 10 minutes later. Tap **Redeem** to collect.

## What to expect in the beta

- **A thin book.** The backstop vaults start empty, so at first the prices you see are resting orders from other traders, and a market order may not fill. A limit order rests until someone takes it, and you can cancel it any time.
- **Caps.** $500 net per wallet, $2,000 in one series, $10,000 in the whole book. A trade that would pass a cap is refused before it costs you anything.
- **Exits always work.** Cancels, burns, settlement and redemption work even if the book is paused or full.
