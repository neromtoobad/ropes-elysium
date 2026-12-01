// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPriceSource} from "./IPriceSource.sol";

/**
 * IPriceSource for a HyperEVM-style price precompile: `staticcall(abi.encode(uint32 asset))`
 * returns `abi.encode(uint64 px)`, where px carries (6 − szDecimals) decimals.
 * On HyperEVM, 0x…0807 is the oracle price and 0x…0806 the mark price.
 *
 * The HyperEVM precompile does not return a HyperCore time: its answer is the
 * HyperCore state the current EVM block was built on, so the read is stamped
 * with this block's time. Elysium's own precompile stamps each answer with the
 * HyperCore block and time; its adapter returns that time instead, and the
 * oracle's staleness check then measures real HyperCore lag.
 *
 * The precompile address and each market's index and szDecimals are fixed at
 * deploy, so this contract has no owner. A different address or index means a
 * new source, which the oracle can only switch to through its delay.
 */
contract HyperCorePxSource is IPriceSource {
    struct Market {
        uint32 index;
        uint8 szDecimals;
        bool listed;
    }

    address public immutable precompile;
    mapping(bytes32 => Market) public markets;

    error BadParam();
    error Unlisted();
    error ReadFailed();

    constructor(address _precompile, bytes32[] memory underlyings, uint32[] memory indexes, uint8[] memory szDecimals) {
        if (_precompile == address(0)) revert BadParam();
        if (underlyings.length != indexes.length || underlyings.length != szDecimals.length) revert BadParam();
        precompile = _precompile;
        for (uint256 i; i < underlyings.length; ++i) {
            if (szDecimals[i] > 6 || markets[underlyings[i]].listed) revert BadParam();
            markets[underlyings[i]] = Market(indexes[i], szDecimals[i], true);
        }
    }

    /// @inheritdoc IPriceSource
    function read(bytes32 underlying) external view returns (uint128 price, uint64 coreTimeMs) {
        Market memory m = markets[underlying];
        if (!m.listed) revert Unlisted();
        (bool ok, bytes memory out) = precompile.staticcall(abi.encode(m.index));
        if (!ok || out.length < 32) revert ReadFailed();
        uint64 px = abi.decode(out, (uint64));
        // px has (6 − szDecimals) decimals; ROPES prices have 8.
        price = uint128(uint256(px) * 10 ** (2 + uint256(m.szDecimals)));
        coreTimeMs = uint64(block.timestamp * 1000);
    }
}
