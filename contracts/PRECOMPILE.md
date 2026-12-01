# Day one of the HyperCore precompile

Elysium's HyperCore read precompile and its CoreWriter are announced but not live
on testnet yet (checked 1 Dec 2026: no code at the HyperEVM addresses
`0x…0800`–`0x…0813` or `0x3333…3333`, and Kinetiq's docs publish no address or
ABI). This is what ROPES has ready, and what happens the hour they land.

## 1. Settlement with no keeper in the price path

Today the KeeperOracle settles each expiry from a price our keeper posts: the
open of Hyperliquid's 1-minute candle at expiry. It is checked against
Hyperliquid on [/proof](https://playropes.xyz/proof), but the keeper is still in
the path. With the precompile, the contract reads Hyperliquid itself.

**Written and tested now** (`contracts/src/book/oracle/`, 15 tests in
`contracts/test/book/PrecompileOracle.t.sol`):

- `PrecompileOracle`: implements the same `ISettlementOracle` the book already
  uses. At an expiry, anyone calls `capture(underlying, expiry)`; the contract
  reads the price in that call and records it if the read is from HyperCore time
  in `[expiry, expiry + captureWindow)` and no more than `maxStalenessMs` behind
  the block. The first valid capture is final at once. The caller picks nothing
  but the moment, and only inside the first seconds after expiry.
  - Nobody captured in the window? After a 5-minute grace the expiry falls back to
    the KeeperOracle, and that shows onchain (`captured()` stays empty).
  - The owner cannot post, edit or veto a price. It can only switch the price
    source, behind a 2-day public delay, and a captured price never changes.
- `IPriceSource`: the one-function adapter the oracle reads
  (`read(underlying) → (price 1e8, HyperCore time ms)`). The precompile's
  address, ABI and time stamp stay inside it.
- `HyperCorePxSource`: the adapter for a HyperEVM-style price precompile
  (`abi.encode(uint32 asset)` in, `uint64 px` with `6 − szDecimals` decimals out),
  tested against a mock precompile at `0x…0807`, including a fuzz test of the
  decimal scaling.

**The hour it lands:**

1. Read Kinetiq's published address and ABI. If it matches the HyperEVM shape,
   `HyperCorePxSource` is used as is. If it is Elysium's own interface (Kinetiq
   says each answer is stamped with the HyperCore block and time), write its
   adapter: about 30 lines, returning that stamp as `coreTimeMs` so the
   staleness check measures real HyperCore lag.
2. Read each market's asset index and `szDecimals` from Hyperliquid's `meta`
   (mainnet: BTC 0, ETH 1, HYPE 159; Hyperliquid testnet uses other indexes).
   Compare one read with Hyperliquid's API before deploying.
3. Deploy the source adapter.
4. Book v2 (the capped mainnet beta, see BOOK.md) already settles through a
   PrecompileOracle that starts with no source and reads the KeeperOracle. On
   precompile day the Safe calls `proposeSource(adapter)` and, 2 days later,
   `acceptSource()`; expiries from then on are captured onchain. No new book.
   (v1 on testnet has the KeeperOracle fixed in it and stays as it is.)
5. The executor calls `capture` in the first block after every expiry (anyone
   else can too). /proof shows each captured price next to Hyperliquid's.

**What changes for traders:** v1 settles on the 1-minute candle *open*, a number
anyone can look up afterwards. v2 settles on the price the precompile reports in
the first seconds after expiry. We will use the **oracle price** (Hyperliquid's
index of spot prices, the 0x…0807 analogue), not the mark: trades on Hyperliquid
alone cannot move it as easily. The two definitions differ by cents, so v2 lists
new series rather than changing the rule under open ones.

## 2. Vaults that hedge on Hyperliquid (designed, not yet written)

Each BackstopVault sells options and carries the risk unhedged. With
ElysiumCoreWriter, the vault can hedge its delta with a perp on Hyperliquid.

ElysiumCoreWriter is not HyperEVM's raw `sendRawAction`. From Kinetiq's docs it
works on intents:
- a contract binds a HyperCore account through a registrar;
- trading goes through a trade-only API agent, and a keeper signs and submits;
- an optional callback reports the result, paid from a HYPE gas escrow;
- requests are de-duplicated by nonce.

The design that fits:

1. **Delta onchain.** The vault already prices every position with
   `BlackScholes.sol`. Add `netDelta()`: the sum over open series of position ×
   option delta, in coins.
2. **Band, not every tick.** When |netDelta − hedge| is above a band (for example
   5% of the cap), anyone may call `rebalance()`. It sends a CoreWriter intent to
   the vault's bound HyperCore account: an IOC perp order for the difference,
   with a limit at the oracle price ± a set slippage. The order can only reduce
   the gap, and its size is capped per call.
3. **Fills come back by callback.** The vault records the hedge size from the
   callback, not from what it asked for. A callback that never arrives leaves
   `pendingNonce` set, and the next `rebalance` re-reads the perp position with
   the read precompile before sending more.
4. **NAV includes the hedge.** Value = cash + options at the model price + the
   HyperCore account's equity, read through the precompile. Deposits and
   withdrawals price on that, so depositors own the hedge too.
5. **Risk limits stay in the contract:** maximum perp position, maximum order
   size, slippage, and a pause that only allows reducing. The keeper submits
   orders but cannot choose size or direction; those come from the contract.

**Open questions before writing it**, to be settled with Kinetiq's docs and testnet:
- Collateral. Vault deposits are tUSDC on Elysium, but a HyperCore account
  needs real (testnet) USDC on Hyperliquid. Either the vault bridges part of its
  cash, or the hedge account is funded separately and reported apart on /proof.
- Whether a callback carries the fill size and price, or only success.
- Gas escrow sizing for one callback per rebalance.
