# ROPES options book: test report

Run on 1 Dec 2026 at commit `9b117b8`, forge 1.8.3, solc 0.8.28 (optimizer on, 200 runs).
The contracts tested are byte-for-byte the ones deployed: none of the files under
`contracts/src/book/` has changed since the deploys, and each deployed contract is
verified on the Elysium explorer from this source (links below).

```
forge test --match-path 'contracts/test/book/*' --summary --detailed
```

**90 tests, 90 passed, 0 failed, 0 skipped.** 75 cover the deployed contracts; 15 cover the precompile oracle that is written but not deployed yet (see `PRECOMPILE.md`).

| Suite | Kind | Passed | Time |
|---|---|---|---|
| `OptionsBookTest` | unit | 46 | 0.63 s |
| `BackstopVaultTest` | unit + 1 fuzz (256 runs) | 16 | 0.16 s |
| `KeeperOracleTest` | unit | 4 | 0.01 s |
| `TickBitmapTest` | unit + 2 fuzz (256 runs each) | 4 | 0.63 s |
| `BookPayOrCreditTest` | unit | 2 | 0.01 s |
| `BookGasTest` | gas | 2 | 0.04 s |
| `BookInvariantTest` | invariant: 3 invariants + end-of-run check | 1 | 9.05 s |
| `PrecompileOracleTest` (not deployed yet) | unit + 1 fuzz (256 runs) | 15 | 0.03 s |

## Invariants (the solvency proof)

`contracts/test/book/BookInvariant.t.sol` drives the book with random but valid
traffic from several wallets: limit and market orders, cancels, cancel-replace,
mint, mint-and-sell, burn pairs, ERC-1155 transfers, fee changes, expiry,
settlement and redemption, including settlement exactly at the strike, past the
call cap and deep in the money for puts. Prices are clustered so orders cross
often.

64 runs × 120 calls = **7,680 random calls, 0 reverts** (`fail-on-revert` is on,
so any unexpected revert fails the run). After every call, all three must hold:

1. **`invariant_balance_equals_obligations`**: the tUSDC the book holds equals,
   exactly, what it owes: escrow on open bids + collateral locked for options +
   fees not yet withdrawn. Nothing unaccounted for in either direction.
2. **`invariant_escrow_and_collateral_match_their_parts`**: the totals match a
   recount from the parts: escrow equals the sum of every open bid; LONG held by
   the book equals the open sell size; the book never holds SHORT; LONG and SHORT
   supply match until settlement; locked collateral equals the sum of each
   series' claims; and the book is never crossed (best bid < best ask).
3. **`invariant_payouts_never_exceed_collateral`**: tUSDC paid out by redeem and
   burn never exceeds tUSDC locked by mints, and the difference is exactly what
   is still locked.

At the end of each run (`afterInvariant`) everything is wound down: every order
cancelled, every series settled, every wallet redeemed. The test then requires
0 tUSDC still locked, 0 escrow left, payouts equal to collateral to the last
unit, and the remaining balance equal to the fees.

Calls per action in the run, all with 0 reverts: limit 1,077 · expireAndSettle 543 ·
cancelReplace 537 · cancel 531 · burnPair 523 · cancelExpired 521 · transfer 515 ·
buyAndBurn 512 · mint 510 · market 500 · redeem 484 · withdrawFees 484 ·
setFees 476 · mintAndSell 467.

## Book v2 (capped mainnet beta, not deployed yet)

After this report's v1 run, book v2 was written on top (see BOOK.md, "v2"). Its
suite, compiled with via-IR: **114 book tests pass** (the 90 above plus 24 new:
9 for caps and the guardian, 5 for oracle disputes and the move limit, 2 for the
precompile oracle without a source, 7 for the timelock, 1 for the vault deposit
cap), and the whole repo's 156 tests pass. One more runs against a fork of
Elysium **mainnet** with the real USDC contract
(`FORK_MAINNET=1 forge test --match-path contracts/test/fork/MainnetBeta.t.sol`):
write, trade, hit the wallet and series caps, guardian pause, cancel and burn
while paused, settle through the keeper behind the precompile oracle, redeem
everyone, unpause through the 48-hour timelock, with the book holding exactly
what it owes at every check.

## Fuzz tests

- `BackstopVault: testFuzz_pricing_is_bounded_and_parity_holds` (256 runs): for
  random spot, strike and time, the vault's model price stays within its bounds
  and put-call parity holds for the capped call.
- `TickBitmap: testFuzz_matches_a_sorted_array` (256 runs): the 4-level bitmap
  that finds the best bid and ask agrees with a plain sorted array after random
  inserts and removals.
- `TickBitmap: testFuzz_next_from_arbitrary_points` (256 runs): "next price
  level" lookups from any starting point match the reference.
- `PrecompileOracle: testFuzz_px_scaling` (256 runs): a HyperEVM-style
  precompile price with any `szDecimals` from 0 to 6 converts to the book's
  1e8 scale exactly.

## What the unit tests pin down

**Payoffs and settlement**: a call pays nothing at or below the strike; a call's
payoff is capped at the strike; a put pays in, out and at the money correctly;
holding both legs returns the full collateral; settlement rounding goes to the
SHORT side and the two sides sum exactly; settlement needs a final oracle price;
redeem settles lazily and is idempotent.

**Order book**: FIFO at one price level, including after cancelling from the
middle of the queue; sweeps go best price first and the rest rests; a full fill
pays the maker's price; partial fills leave the rest resting and never overdraw
the maker's fee; IOC fills what it can and rests nothing; post-only rejects a
crossing order; self-trade cancels the resting order and refunds escrow;
cancel-replace nets escrow and loses priority; the matching loop is bounded;
trading stops at expiry; anyone can cancel after expiry and the funds go to the
order's owner.

**Safety**: an ERC-1155 receiver hook cannot re-enter the book; a contract
without receiver hooks cannot mint or buy; a maker that blocks transfers cannot
block takers (it is credited instead); pause stops new business only, never
cancels, settlement or redemption; fees are capped at 5% (`MAX_FEE_BPS = 500`)
by the contract.

**Oracle**: the keeper posts once per expiry and only after it; the price is
final 10 minutes later; the owner can correct only inside that window, and the
window is not extended by a correction; the owner can post as a fallback.

**Precompile oracle (ready for when Elysium's read precompile ships)**: a
capture reads the source and is final at once; a read from before expiry, a
stale read, a read from the future, a read after the capture window, a zero
price and a failing source are each refused; a missed window falls back to the
keeper only after the grace; a capture always beats the fallback; the source can
only be swapped after a 2-day delay and captured prices survive the swap; a book
pointed at it settles and pays out from a captured price; the HyperEVM-style
adapter scales BTC, ETH and HYPE prices correctly.

**Backstop vault**: only the operator quotes; it quotes both sides around the
model price and replaces old quotes; a stale mark is refused; position and
commitment caps stop it from taking on more risk; nobody can push tokens into
it; deposits and withdrawals price at NAV; it harvests after expiry.

## Gas (Elysium testnet, from `BookGasTest`)

| Action | Gas |
|---|---|
| mint (first write of a series) | 189,816 |
| limit sell, new price level / existing level | 303,188 / 133,475 |
| limit buy, new price level | 308,734 |
| cancel a buy (refunds tUSDC) | 97,352 |
| taker buy filling 1 order | 173,065 |
| taker buy filling 10 orders across 10 levels | 643,676 |
| taker buy filling 32 orders across 32 levels (worst case) | 1,797,677 |
| cancel-replace | 179,073 |
| mint-and-sell into a resting bid | 205,347 |
| burn a pair | 78,959 |
| settle a series | 42,996 |
| redeem LONG / LONG + SHORT | 71,537 / 80,185 |

## Deployed and verified

| Contract | Address |
|---|---|
| OptionsBook | [0xCB6d85D69c2011D9A0c76496f3fdDCa89bab8616](https://elysium.kinetiq.xyz/testnet-explorer/address/0xCB6d85D69c2011D9A0c76496f3fdDCa89bab8616) |
| KeeperOracle | [0xFdEA1f8729F4b6f365F5D141A96183881eD8405c](https://elysium.kinetiq.xyz/testnet-explorer/address/0xFdEA1f8729F4b6f365F5D141A96183881eD8405c) |
| BackstopVault (HYPE) | [0xA8450c95A5FF20DF40e64d3A1458A624B050D55F](https://elysium.kinetiq.xyz/testnet-explorer/address/0xA8450c95A5FF20DF40e64d3A1458A624B050D55F) |
| BackstopVault (BTC) | [0x8E3Ff91a22a16Ddb03D7ffA58ec02D675f03C89f](https://elysium.kinetiq.xyz/testnet-explorer/address/0x8E3Ff91a22a16Ddb03D7ffA58ec02D675f03C89f) |
| BackstopVault (ETH) | [0xaD44Ebe6d67e90ff8f6af9409049eff9B4730Ac6](https://elysium.kinetiq.xyz/testnet-explorer/address/0xaD44Ebe6d67e90ff8f6af9409049eff9B4730Ac6) |
| BookLens | [0x5666069b38dAA9393503Dd4473150bAC632A0444](https://elysium.kinetiq.xyz/testnet-explorer/address/0x5666069b38dAA9393503Dd4473150bAC632A0444) |
| tUSDC (test collateral) | [0x46397dA50c05AfA43cBfcA712215eD1E02A9F57d](https://elysium.kinetiq.xyz/testnet-explorer/address/0x46397dA50c05AfA43cBfcA712215eD1E02A9F57d) |

## What this does not cover

- **No external audit.** These are our own tests.
- **The settlement price is posted by a keeper**, not read onchain. The live
  record on [playropes.xyz/proof](https://playropes.xyz/proof) checks every
  posted price against Hyperliquid's 1-minute candle. A precompile-based oracle
  that reads Hyperliquid's price inside the contract is written and tested
  (`contracts/src/book/oracle/`, plan in `PRECOMPILE.md`) and deploys when
  Elysium's read precompile is live.
- **The owner key can** change fees (capped at 5%), the minimum size, the
  listed underlyings, the operator and the fee recipient, pause new business,
  and correct a settlement price inside its 10-minute window. It cannot move
  collateral, cancel a settlement or block a redemption. The owner is one key
  today.
