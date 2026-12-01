# Contracts & addresses
> Everything the mainnet beta runs on, where it lives, and who controls it.

**Network:** Elysium mainnet · chain ID `99901` · RPC `https://rpc.elysium.kinetiq.xyz` · explorer [elysium.kinetiq.xyz/explorer](https://elysium.kinetiq.xyz/explorer). Deployed 1 Dec 2026 at block `14552851`. All seven contracts have their source verified on the explorer (`contracts/src/book/` in the repo).

| Contract | Address | Role |
|---|---|---|
| `OptionsBook` | [`0xc898c214ca0af151960b3ede70218348debbc6b5`](https://elysium.kinetiq.xyz/explorer/address/0xc898c214ca0af151960b3ede70218348debbc6b5) | the order book: series, orders, collateral, settlement, redemption, caps |
| `PrecompileOracle` | [`0x31b15cbd51c574a25b084702cb8ab01d22ccf49c`](https://elysium.kinetiq.xyz/explorer/address/0x31b15cbd51c574a25b084702cb8ab01d22ccf49c) | the book's settlement oracle; reads the KeeperOracle until Elysium's HyperCore precompile is live |
| `KeeperOracle` | [`0x829f621076bc9491b695364b3f0439c0c1e14b1d`](https://elysium.kinetiq.xyz/explorer/address/0x829f621076bc9491b695364b3f0439c0c1e14b1d) | the keeper posts each expiry's price; final 10 minutes later unless disputed |
| `BackstopVault` (HYPE) | [`0x45731b880924ba334b00d303eb9a5f19d146d3e2`](https://elysium.kinetiq.xyz/explorer/address/0x45731b880924ba334b00d303eb9a5f19d146d3e2) | quotes both sides of HYPE series from depositors' USDC |
| `BackstopVault` (ETH) | [`0x6b39c37440ee3daf6ba330772247d6147372e13e`](https://elysium.kinetiq.xyz/explorer/address/0x6b39c37440ee3daf6ba330772247d6147372e13e) | deployed, not used: ETH is not listed on the site |
| `Timelock` | [`0x355a6060ca56432479b45c57722ddc6c26b0a311`](https://elysium.kinetiq.xyz/explorer/address/0x355a6060ca56432479b45c57722ddc6c26b0a311) | owns the book and both vaults; every owner action waits 48 hours |
| `BookLens` | [`0x224296646456c9f116775808d14adee92ac23793`](https://elysium.kinetiq.xyz/explorer/address/0x224296646456c9f116775808d14adee92ac23793) | read-only views for the site; no owner, no state |
| USDC (collateral) | [`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`](https://elysium.kinetiq.xyz/explorer/address/0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65) | Elysium's USDC, 6 decimals |

## Markets

| Market | Underlying (bytes32) | Price source | One option |
|---|---|---|---|
| HYPE | `HYPE` | Hyperliquid HYPE perp, 1-minute candle open | 1 HYPE |
| Kinetiq | `100KNTQ` | Hyperliquid KNTQ/USDC spot pair (`@334`), 1-minute candle open × 100 | 100 KNTQ |

Adding a market is an owner action on the book (`setUnderlying`), so it waits the 48-hour timelock. Queued and executed actions show in the admin log on [/proof](/proof).

## Roles

| Role | Address |
|---|---|
| Owner of the book and vaults | the Timelock above (48-hour delay) |
| Timelock admin, oracle owner, guardian, fee recipient | [`0xe7aa82bd4659b5af2b16d0af5dcab42fe8089b40`](https://elysium.kinetiq.xyz/explorer/address/0xe7aa82bd4659b5af2b16d0af5dcab42fe8089b40) |
| Operator (keeper): lists series, posts prices, runs the vault quotes | [`0x1fABaEb15bcdf03f87A2821e46f182A401C9dD60`](https://elysium.kinetiq.xyz/explorer/address/0x1fABaEb15bcdf03f87A2821e46f182A401C9dD60) |

The wallet that sent the deploy transactions holds no role in any contract. See [Trust model](/docs/trust-model) for what each role can and can't do.

## Caps (set in the contract)

| Cap | Limit |
|---|---|
| One wallet, net of what it took out | $500 |
| One series | $2,000 |
| The whole book | $10,000 |
| One backstop vault (deposits) | $5,000 |

Exits (cancel, burn a pair, redeem, withdraw) always work, at the cap and while paused.

## Key functions

```solidity
// OptionsBook: anyone
function mint(uint256 seriesId, uint256 qty) external;                       // lock collateral, get one long + one short
function mintAndSell(uint256 seriesId, uint256 qty, uint256 price, bool postOnly) external;
function placeLimit(uint256 seriesId, bool isBuy, uint256 price, uint256 qty, bool postOnly) external;
function placeMarket(uint256 seriesId, bool isBuy, uint256 qty, uint256 limitPrice) external;
function cancel(uint256 orderId) external;
function burnPair(uint256 seriesId, uint256 qty) external;                   // long + short back to collateral
function settle(uint256 seriesId) public;                                     // after the price is final
function redeem(uint256 seriesId) external;

// OptionsBook: operator
function createSeries(bytes32 underlying, uint64 expiry, uint64 strike, bool isCall) external;

// OptionsBook: guardian (pause only; unpausing is the owner, through the timelock)
function pause() external;

// BackstopVault: anyone
function deposit(uint256 assets) external returns (uint256 minted);
function withdraw(uint256 burned) external returns (uint256 assets);

// KeeperOracle
function post(bytes32 underlying, uint64 expiry, uint128 price) external;    // operator, once, after expiry
function dispute(bytes32 underlying, uint64 expiry) external;                 // guardian, inside the window
function resolve(bytes32 underlying, uint64 expiry, uint128 price) external;  // owner, a disputed price
```

## Testnet

The testnet book and the Climb game stay on Elysium testnet (chain `99801`); their addresses are in the repo's `contracts/BOOK.md`.
