// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {Duels} from "../src/book/Duels.sol";

/**
 * Deploy Duels next to an existing book.
 *
 *   COLLATERAL=0x… ORACLE=0x… FEE_RECIPIENT=0x… [OWNER=0x…] [GUARDIAN=0x…] \
 *   [FEE_BPS=100] [MAX_STAKE=100000000] [UNDERLYINGS=HYPE,BTC] \
 *   forge script contracts/script/DeployDuels.s.sol --rpc-url … --broadcast
 *
 * ORACLE is the book's `oracle()` (v2: the PrecompileOracle), so duels and
 * options settle on the very same price. MAX_STAKE is per side, in collateral
 * units (100000000 = $100). OWNER, when set, receives ownership last (on
 * mainnet: the book's timelock), so the deployer ends with no role.
 */
contract DeployDuels is Script {
    function run() external returns (Duels d) {
        address usdc = vm.envAddress("COLLATERAL");
        address oracle = vm.envAddress("ORACLE");
        address feeTo = vm.envAddress("FEE_RECIPIENT");
        uint16 feeBps = uint16(vm.envOr("FEE_BPS", uint256(100)));
        uint96 maxStake = uint96(vm.envOr("MAX_STAKE", uint256(100e6)));
        string[] memory syms = vm.envOr("UNDERLYINGS", ",", _default());
        address owner = vm.envOr("OWNER", address(0));
        address guardian = vm.envOr("GUARDIAN", address(0));

        vm.startBroadcast();
        d = new Duels(usdc, oracle, feeTo, feeBps, maxStake);
        for (uint256 i; i < syms.length; ++i) {
            d.setUnderlying(bytes32(bytes(syms[i])), true);
            console.log("underlying:", syms[i]);
        }
        if (guardian != address(0)) d.setGuardian(guardian);
        if (owner != address(0)) d.setOwner(owner);
        vm.stopBroadcast();

        console.log("Duels:", address(d));
        console.log("fee bps:", feeBps, "max stake per side:", maxStake);
    }

    function _default() internal pure returns (string[] memory s) {
        s = new string[](1);
        s[0] = "HYPE";
    }
}
