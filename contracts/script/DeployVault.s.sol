// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {BackstopVault} from "../src/book/BackstopVault.sol";

/// Deploy the BackstopVault next to an already-deployed OptionsBook.
///   BOOK=0x… OPERATOR=0x… forge script contracts/script/DeployVault.s.sol --rpc-url <rpc> --broadcast
contract DeployVault is Script {
    function run() external returns (BackstopVault vault) {
        address book = vm.envAddress("BOOK");
        address operator = vm.envAddress("OPERATOR");
        uint256 sigma = vm.envOr("SIGMA_WAD", uint256(142457947723562));
        vm.startBroadcast();
        vault = new BackstopVault(book, bytes32("HYPE"), operator, sigma);
        vm.stopBroadcast();
        console.log("BackstopVault:", address(vault));
    }
}
