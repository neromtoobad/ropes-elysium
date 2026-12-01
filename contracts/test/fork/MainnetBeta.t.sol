// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KeeperOracle} from "../../src/book/KeeperOracle.sol";
import {OptionsBook} from "../../src/book/OptionsBook.sol";
import {BackstopVault} from "../../src/book/BackstopVault.sol";
import {Timelock} from "../../src/book/Timelock.sol";
import {PrecompileOracle} from "../../src/book/oracle/PrecompileOracle.sol";
import {IPriceSource} from "../../src/book/oracle/IPriceSource.sol";
import {ISettlementOracle} from "../../src/book/ISettlementOracle.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function decimals() external view returns (uint8);
}

/**
 * The beta, end to end, against Elysium MAINNET state (real USDC contract):
 * deploy as DeployBookV2 does, then write, trade, hit each cap, settle through
 * the keeper behind the precompile oracle, redeem, and run an owner action
 * through the timelock. Nothing is broadcast: this runs on a local fork.
 *
 *   FORK_MAINNET=1 forge test --match-path contracts/test/fork/MainnetBeta.t.sol -vv
 */
contract MainnetBetaForkTest is Test {
    string constant RPC = "https://rpc.elysium.kinetiq.xyz";
    IERC20 constant USDC = IERC20(0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65);
    address constant OP = address(0x0FE);
    address constant FEES = address(0xFEE5);
    address constant SAFE = address(0x5AFE);
    address constant GUARD = address(0x6A2D);
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    bytes32 constant HYPE = "HYPE";

    KeeperOracle keeper;
    PrecompileOracle oracle;
    OptionsBook book;
    BackstopVault vault;
    Timelock tl;
    bool on;

    function setUp() public {
        on = vm.envOr("FORK_MAINNET", false);
        if (!on) return;
        vm.createSelectFork(RPC);
        assertEq(block.chainid, 99901, "not Elysium mainnet");
        assertEq(USDC.decimals(), 6);

        keeper = new KeeperOracle(OP);
        oracle = new PrecompileOracle(IPriceSource(address(0)), ISettlementOracle(address(keeper)), 10, 2_000);
        book = new OptionsBook(address(USDC), address(oracle), OP, FEES);
        book.setFees(5, 30);
        book.setCaps(10_000e6, 2_000e6, 500e6);
        book.setGuardian(GUARD);
        keeper.setGuardian(GUARD, true);
        vault = new BackstopVault(address(book), HYPE, OP, 142457947723562);
        vault.setParams(150, 100, 500, 3_000e6, 10, 60);
        vault.setDepositCap(5_000e6);
        book.setCapExempt(address(vault), true);
        tl = new Timelock(SAFE, 48 hours);
        book.setOwner(address(tl));
        vault.setOwner(address(tl));
        keeper.setOwner(SAFE);
        oracle.setOwner(SAFE);

        _fund(ALICE, 2_000e6);
        _fund(BOB, 2_000e6);
    }

    /// Real USDC on the fork: `deal` writes the balance slot of the live token.
    function _fund(address who, uint256 amount) internal {
        deal(address(USDC), who, amount);
        assertEq(USDC.balanceOf(who), amount, "deal failed on mainnet USDC");
        vm.prank(who);
        USDC.approve(address(book), type(uint256).max);
    }

    function test_beta_end_to_end_on_mainnet_usdc() public {
        if (!on) return;
        uint64 expiry = uint64(((block.timestamp / 300) + 2) * 300);
        uint64 k = 70_00000000; // $70 strike: one option locks $70
        vm.prank(OP);
        uint256 id = book.createSeries(HYPE, expiry, k, true);

        // Bob writes 3 calls and offers them; Alice buys 2
        vm.prank(BOB);
        (uint256 bobOrder,) = book.mintAndSell(id, 300, 2_000_000, true); // $2.00
        vm.prank(ALICE);
        book.placeMarket(id, true, 200, 2_000_000);
        assertEq(book.balanceOf(ALICE, id << 1), 200);
        assertEq(USDC.balanceOf(address(book)), book.requiredBalance(), "book holds exactly what it owes");

        // wallet cap: Bob has ~$210 in, writing 5 more ($350) would pass $500
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapWalletReached.selector);
        book.mint(id, 500);
        // series cap: $2,000 = 28 options at $70; the exempt vault still hits it
        deal(address(USDC), address(vault), 10_000e6);
        vm.prank(address(vault));
        USDC.approve(address(book), type(uint256).max);
        vm.prank(address(vault));
        vm.expectRevert(OptionsBook.CapSeriesReached.selector);
        book.mint(id, 2_600); // + the 3 Bob wrote = 29 options = $2,030
        vm.prank(address(vault));
        book.mint(id, 2_500); // 28 options = $1,960: fits

        // the guardian pauses at once; exits keep working while paused
        vm.prank(GUARD);
        book.pause();
        vm.prank(BOB);
        book.cancel(bobOrder); // his last unsold call comes back
        vm.prank(BOB);
        book.burnPair(id, 100);

        // settle: keeper posts after expiry, final after the window, read through the precompile oracle
        vm.warp(expiry);
        vm.prank(OP);
        keeper.post(HYPE, expiry, 72_50000000); // $72.50: each call pays $2.50
        (, bool ready) = oracle.settlementPrice(HYPE, expiry);
        assertFalse(ready);
        vm.warp(expiry + keeper.CORRECTION_WINDOW());
        uint256 a0 = USDC.balanceOf(ALICE);
        vm.prank(ALICE);
        book.redeem(id);
        assertEq(USDC.balanceOf(ALICE) - a0, 5e6, "2 calls x $2.50");
        vm.prank(BOB);
        book.redeem(id);
        vm.prank(address(vault));
        book.redeem(id);
        assertEq(book.totalLocked(), 0);

        // unpausing waits for the timelock
        bytes memory unpause = abi.encodeCall(OptionsBook.setPaused, (false));
        uint256 eta = block.timestamp + 48 hours;
        vm.prank(SAFE);
        tl.queue(address(book), 0, unpause, eta);
        vm.warp(eta);
        vm.prank(SAFE);
        tl.execute(address(book), 0, unpause, eta);
        assertFalse(book.paused());
        assertEq(USDC.balanceOf(address(book)), book.requiredBalance(), "still exact after everything");
    }
}
