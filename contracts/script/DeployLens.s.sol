// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {BookLens} from "../src/book/BookLens.sol";

contract DeployLens is Script {
    function run() external returns (BookLens lens) {
        vm.startBroadcast();
        lens = new BookLens();
        vm.stopBroadcast();
        console.log("BookLens:", address(lens));
    }
}
