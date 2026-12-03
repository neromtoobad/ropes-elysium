// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Duels} from "../../src/book/Duels.sol";
import {KeeperOracle} from "../../src/book/KeeperOracle.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";

contract DuelsTest is Test {
    Duels duels;
    KeeperOracle oracle;
    MockUSDC usd;

    address constant OP = address(0x0FE);
    address constant FEES = address(0xFEE5);
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    address constant CAROL = address(0xCA201);

    bytes32 constant HYPE = "HYPE";
    uint128 constant K = 66_00000000; // $66.00
    uint64 t0;
    uint64 expiry;

    function setUp() public {
        vm.warp(1_800_000_000); // a whole minute
        t0 = uint64(block.timestamp);
        expiry = t0 + 15 minutes;
        usd = new MockUSDC();
        oracle = new KeeperOracle(OP);
        duels = new Duels(address(usd), address(oracle), FEES, 100, 100e6); // 1% fee, $100 a side
        duels.setUnderlying(HYPE, true);
        address[3] memory us = [ALICE, BOB, CAROL];
        for (uint256 i; i < us.length; ++i) {
            usd.mint(us[i], 1_000e6);
            vm.prank(us[i]);
            usd.approve(address(duels), type(uint256).max);
        }
    }

    function _create(bool above, uint96 ms, uint96 ts) internal returns (uint256 id) {
        vm.prank(ALICE);
        id = duels.create(HYPE, expiry, K, above, ms, ts, expiry - 5 minutes, address(0));
    }

    function _post(uint128 price) internal {
        vm.warp(expiry + 5);
        vm.prank(OP);
        oracle.post(HYPE, expiry, price);
        vm.warp(expiry + 5 + 10 minutes); // past the correction window: final
    }

    function test_makerAboveWins() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(id);
        assertEq(usd.balanceOf(address(duels)), 40e6);
        _post(66_50000000);
        duels.settle(id);
        // pot 40, fee 1% = 0.40, winner gets 39.60
        assertEq(usd.balanceOf(ALICE), 1_000e6 - 20e6 + 39_600000);
        assertEq(usd.balanceOf(BOB), 1_000e6 - 20e6);
        assertEq(usd.balanceOf(FEES), 400000);
        assertEq(usd.balanceOf(address(duels)), 0);
        assertEq(uint8(duels.getDuel(id).state), uint8(Duels.State.Settled));
        assertEq(duels.getDuel(id).settlePrice, 66_50000000);
    }

    function test_takerWinsWhenBelow() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(id);
        _post(65_99000000);
        duels.settle(id);
        assertEq(usd.balanceOf(BOB), 1_000e6 - 20e6 + 39_600000);
        assertEq(usd.balanceOf(ALICE), 1_000e6 - 20e6);
    }

    function test_makerBelowWins() public {
        uint256 id = _create(false, 10e6, 30e6); // custom odds: Alice risks 10 to win 30
        vm.prank(BOB);
        duels.take(id);
        _post(60_00000000);
        duels.settle(id);
        assertEq(usd.balanceOf(ALICE), 1_000e6 - 10e6 + 39_600000);
        assertEq(usd.balanceOf(BOB), 1_000e6 - 30e6);
    }

    function test_exactTieRefundsBothNoFee() public {
        uint256 id = _create(true, 20e6, 25e6);
        vm.prank(BOB);
        duels.take(id);
        _post(K);
        duels.settle(id);
        assertEq(usd.balanceOf(ALICE), 1_000e6);
        assertEq(usd.balanceOf(BOB), 1_000e6);
        assertEq(usd.balanceOf(FEES), 0);
    }

    function test_settleWaitsForFinalPrice() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(id);
        vm.expectRevert(Duels.NotReady.selector);
        duels.settle(id); // nothing posted
        vm.warp(expiry + 5);
        vm.prank(OP);
        oracle.post(HYPE, expiry, 70_00000000);
        vm.expectRevert(Duels.NotReady.selector);
        duels.settle(id); // posted but inside the correction window
        vm.warp(expiry + 5 + 10 minutes);
        duels.settle(id);
        vm.expectRevert(Duels.BadState.selector);
        duels.settle(id); // only once
    }

    function test_cannotTakeAfterTakeBy() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.warp(expiry - 5 minutes + 1);
        vm.prank(BOB);
        vm.expectRevert(Duels.TooLate.selector);
        duels.take(id);
    }

    function test_cannotTakeOwnOrTwice() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(ALICE);
        vm.expectRevert(Duels.NotYours.selector);
        duels.take(id);
        vm.prank(BOB);
        duels.take(id);
        vm.prank(CAROL);
        vm.expectRevert(Duels.BadState.selector);
        duels.take(id);
    }

    function test_onlyNamedTaker() public {
        vm.prank(ALICE);
        uint256 id = duels.create(HYPE, expiry, K, true, 20e6, 20e6, expiry - 5 minutes, BOB);
        vm.prank(CAROL);
        vm.expectRevert(Duels.NotYours.selector);
        duels.take(id);
        vm.prank(BOB);
        duels.take(id);
        assertEq(duels.getDuel(id).taker, BOB);
    }

    function test_cancelOpenDuel() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        vm.expectRevert(Duels.NotYours.selector);
        duels.cancel(id); // only the maker before takeBy
        vm.prank(ALICE);
        duels.cancel(id);
        assertEq(usd.balanceOf(ALICE), 1_000e6);
        vm.prank(BOB);
        vm.expectRevert(Duels.BadState.selector);
        duels.take(id);
    }

    function test_anyoneRefundsMakerAfterTakeBy() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.warp(expiry - 5 minutes + 1);
        vm.prank(CAROL);
        duels.cancel(id);
        assertEq(usd.balanceOf(ALICE), 1_000e6);
        assertEq(usd.balanceOf(CAROL), 1_000e6);
    }

    function test_cannotCancelTakenDuel() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(id);
        vm.prank(ALICE);
        vm.expectRevert(Duels.BadState.selector);
        duels.cancel(id);
    }

    function test_voidWhenNoPrice() public {
        uint256 id = _create(true, 20e6, 30e6);
        vm.prank(BOB);
        duels.take(id);
        vm.warp(expiry + 3 days - 1);
        vm.expectRevert(Duels.TooEarly.selector);
        duels.voidDuel(id);
        vm.warp(expiry + 3 days);
        duels.voidDuel(id);
        assertEq(usd.balanceOf(ALICE), 1_000e6);
        assertEq(usd.balanceOf(BOB), 1_000e6);
    }

    function test_cannotVoidWhenPriceFinal() public {
        uint256 id = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(id);
        _post(70_00000000);
        vm.warp(expiry + 3 days);
        vm.expectRevert(Duels.BadState.selector);
        duels.voidDuel(id);
        duels.settle(id);
    }

    function test_createChecks() public {
        vm.startPrank(ALICE);
        vm.expectRevert(Duels.NotAllowed.selector);
        duels.create("BTC", expiry, K, true, 1e6, 1e6, expiry - 5 minutes, address(0));
        vm.expectRevert(Duels.BadParam.selector); // not a whole minute
        duels.create(HYPE, expiry + 30, K, true, 1e6, 1e6, expiry - 5 minutes, address(0));
        vm.expectRevert(Duels.BadParam.selector); // too soon
        duels.create(HYPE, t0 + 60, K, true, 1e6, 1e6, t0 + 1, address(0));
        vm.expectRevert(Duels.BadParam.selector); // too far
        duels.create(HYPE, t0 + 8 days, K, true, 1e6, 1e6, t0 + 1 days, address(0));
        vm.expectRevert(Duels.BadParam.selector); // takeBy too close to expiry
        duels.create(HYPE, expiry, K, true, 1e6, 1e6, expiry - 30, address(0));
        vm.expectRevert(Duels.BadParam.selector); // over the stake cap
        duels.create(HYPE, expiry, K, true, 101e6, 1e6, expiry - 5 minutes, address(0));
        vm.expectRevert(Duels.BadParam.selector);
        duels.create(HYPE, expiry, K, true, 1e6, 101e6, expiry - 5 minutes, address(0));
        vm.expectRevert(Duels.BadParam.selector); // zero stake
        duels.create(HYPE, expiry, K, true, 0, 1e6, expiry - 5 minutes, address(0));
        vm.expectRevert(Duels.BadParam.selector); // naming yourself
        duels.create(HYPE, expiry, K, true, 1e6, 1e6, expiry - 5 minutes, ALICE);
        vm.stopPrank();
    }

    function test_pauseStopsNewDuelsNotExits() public {
        uint256 open = _create(true, 20e6, 20e6);
        uint256 taken = _create(true, 20e6, 20e6);
        vm.prank(BOB);
        duels.take(taken);

        vm.prank(BOB);
        vm.expectRevert(Duels.NotGuardian.selector);
        duels.setPaused(true);
        duels.setPaused(true); // test contract is owner and guardian

        vm.prank(ALICE);
        vm.expectRevert(Duels.Paused.selector);
        duels.create(HYPE, expiry, K, true, 1e6, 1e6, expiry - 5 minutes, address(0));
        vm.prank(BOB);
        vm.expectRevert(Duels.Paused.selector);
        duels.take(open);

        vm.prank(ALICE);
        duels.cancel(open); // exits keep working
        _post(70_00000000);
        duels.settle(taken);
        assertEq(usd.balanceOf(address(duels)), 0);
    }

    function test_adminLimits() public {
        vm.prank(BOB);
        vm.expectRevert(Duels.NotOwner.selector);
        duels.setFee(50, BOB);
        vm.expectRevert(Duels.BadParam.selector);
        duels.setFee(301, FEES);
        duels.setFee(300, FEES);
        vm.expectRevert(Duels.BadParam.selector);
        new Duels(address(usd), address(oracle), FEES, 301, 1);
    }

    /// Whatever the price, stakes in = payouts out: nothing is ever left behind or created.
    function testFuzz_conservation(uint128 price, uint96 ms, uint96 ts, bool above, uint16 fee) public {
        ms = uint96(bound(ms, 1, 100e6));
        ts = uint96(bound(ts, 1, 100e6));
        fee = uint16(bound(fee, 0, 300));
        price = uint128(bound(price, 1, 1_000_000_00000000));
        duels.setFee(fee, FEES);
        uint256 id = _create(above, ms, ts);
        vm.prank(BOB);
        duels.take(id);
        _post(price);
        // The keeper's move limit only applies with a recent post; this is the first one.
        duels.settle(id);
        assertEq(usd.balanceOf(address(duels)), 0);
        assertEq(usd.balanceOf(ALICE) + usd.balanceOf(BOB) + usd.balanceOf(FEES), 2_000e6);
    }
}
