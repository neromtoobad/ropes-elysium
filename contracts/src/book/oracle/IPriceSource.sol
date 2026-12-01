// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// A live Hyperliquid price, read inside a contract call.
///
/// The PrecompileOracle settles from whatever source it is pointed at, so the
/// exact HyperCore read precompile (its address, ABI and time stamp) stays a
/// detail of one small adapter. When Elysium publishes the precompile, the only
/// new code is an IPriceSource for it.
interface IPriceSource {
    /// The current price of `underlying`, scaled 1e8 like every price in ROPES,
    /// and the HyperCore time in milliseconds the price is from. Reverts when it
    /// has no price for `underlying`. The oracle, not the source, decides whether
    /// the time is fresh enough to settle on.
    function read(bytes32 underlying) external view returns (uint128 price, uint64 coreTimeMs);
}
