// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KeeperOracle} from "../../src/book/KeeperOracle.sol";

contract KeeperOracleTest is Test {
    KeeperOracle o;
    address constant OP = address(0x0FE);
    bytes32 constant HYPE = "HYPE";
    uint64 expiry;

    function setUp() public {
        vm.warp(1_800_000_000);
        expiry = uint64(block.timestamp) + 60;
        o = new KeeperOracle(OP);
    }

    function test_post_once_after_expiry_final_after_the_window() public {
        vm.prank(OP);
        vm.expectRevert(KeeperOracle.TooEarly.selector);
        o.post(HYPE, expiry, 40e8);

        vm.warp(expiry);
        vm.prank(address(0xBAD));
        vm.expectRevert(KeeperOracle.NotOperator.selector);
        o.post(HYPE, expiry, 40e8);

        vm.prank(OP);
        vm.expectRevert(KeeperOracle.BadPrice.selector);
        o.post(HYPE, expiry, 0);

        vm.prank(OP);
        o.post(HYPE, expiry, 40e8);
        (uint128 p, bool ready) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 40e8);
        assertFalse(ready);
        (uint128 pp, uint64 postedAt, uint64 finalAt, bool corrected) = o.pending(HYPE, expiry);
        assertEq(pp, 40e8);
        assertEq(postedAt, expiry);
        assertEq(finalAt, expiry + 600);
        assertFalse(corrected);

        vm.prank(OP);
        vm.expectRevert(KeeperOracle.AlreadyPosted.selector);
        o.post(HYPE, expiry, 41e8);

        vm.warp(expiry + 599);
        (, ready) = o.settlementPrice(HYPE, expiry);
        assertFalse(ready);
        vm.warp(expiry + 600);
        (p, ready) = o.settlementPrice(HYPE, expiry);
        assertTrue(ready);
        assertEq(p, 40e8);

        // other keys are independent
        (p, ready) = o.settlementPrice(HYPE, expiry + 60);
        assertEq(p, 0);
        assertFalse(ready);
        (p, ready) = o.settlementPrice("BTC", expiry);
        assertFalse(ready);
    }

    function test_owner_corrects_only_inside_the_window() public {
        vm.warp(expiry);
        vm.expectRevert(KeeperOracle.NotPosted.selector);
        o.correct(HYPE, expiry, 41e8);

        vm.prank(OP);
        o.post(HYPE, expiry, 40e8);

        vm.prank(OP);
        vm.expectRevert(KeeperOracle.NotOwner.selector);
        o.correct(HYPE, expiry, 41e8);

        vm.warp(expiry + 300);
        o.correct(HYPE, expiry, 41e8);
        (uint128 p, bool ready) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 41e8);
        assertFalse(ready);

        // the window is not extended by a correction
        vm.warp(expiry + 600);
        vm.expectRevert(KeeperOracle.WindowClosed.selector);
        o.correct(HYPE, expiry, 42e8);
        (p, ready) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 41e8);
        assertTrue(ready);
    }

    function test_owner_can_post_as_a_fallback() public {
        vm.warp(expiry + 3600);
        o.post(HYPE, expiry, 40e8);
        (uint128 p,) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 40e8);
    }

    function test_roles() public {
        vm.prank(OP);
        vm.expectRevert(KeeperOracle.NotOwner.selector);
        o.setOperator(OP);
        o.setOperator(address(0x1234));
        assertEq(o.operator(), address(0x1234));
        vm.expectRevert(KeeperOracle.BadParam.selector);
        o.setOwner(address(0));
        o.setOwner(OP);
        assertEq(o.owner(), OP);
    }

    /* ------------------------------------------------- v2: guardians, limit */

    address constant GUARD = address(0x6A2D);

    function _posted(uint128 price) internal {
        vm.warp(expiry);
        vm.prank(OP);
        o.post(HYPE, expiry, price);
    }

    function test_guardian_dispute_holds_the_price_until_the_owner_resolves() public {
        o.setGuardian(GUARD, true);
        _posted(40e8);
        vm.prank(address(0xBAD));
        vm.expectRevert(KeeperOracle.NotGuardian.selector);
        o.dispute(HYPE, expiry);

        vm.prank(GUARD);
        o.dispute(HYPE, expiry);
        assertTrue(o.isDisputed(HYPE, expiry));
        vm.prank(GUARD);
        vm.expectRevert(KeeperOracle.AlreadyDisputed.selector);
        o.dispute(HYPE, expiry);

        // past the window, still not final while disputed
        vm.warp(expiry + 1 days);
        (, bool ready) = o.settlementPrice(HYPE, expiry);
        assertFalse(ready);

        vm.prank(GUARD);
        vm.expectRevert(KeeperOracle.NotOwner.selector);
        o.resolve(HYPE, expiry, 41e8);
        o.resolve(HYPE, expiry, 41e8);
        (uint128 p, bool r) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 41e8);
        assertTrue(r);
        vm.expectRevert(KeeperOracle.NotDisputed.selector);
        o.resolve(HYPE, expiry, 42e8);
    }

    function test_resolved_price_is_final_at_once_and_cannot_be_corrected() public {
        o.setGuardian(GUARD, true);
        _posted(40e8);
        vm.prank(GUARD);
        o.dispute(HYPE, expiry);
        o.resolve(HYPE, expiry, 40e8); // dispute rejected: same price
        (uint128 p, bool ready) = o.settlementPrice(HYPE, expiry);
        assertEq(p, 40e8);
        assertTrue(ready); // inside the original window, final anyway
        vm.expectRevert(KeeperOracle.WindowClosed.selector);
        o.correct(HYPE, expiry, 45e8);
        vm.prank(GUARD);
        vm.expectRevert(KeeperOracle.AlreadyDisputed.selector);
        o.dispute(HYPE, expiry);
    }

    function test_dispute_only_inside_the_window() public {
        o.setGuardian(GUARD, true);
        vm.prank(GUARD);
        vm.expectRevert(KeeperOracle.NotPosted.selector);
        o.dispute(HYPE, expiry);
        _posted(40e8);
        vm.warp(expiry + o.CORRECTION_WINDOW());
        vm.prank(GUARD);
        vm.expectRevert(KeeperOracle.WindowClosed.selector);
        o.dispute(HYPE, expiry);
        o.setGuardian(GUARD, false);
        assertFalse(o.isGuardian(GUARD));
    }

    function test_operator_post_cannot_jump_past_the_move_limit() public {
        _posted(40e8);
        uint64 e2 = expiry + 300;
        vm.warp(e2);
        vm.prank(OP);
        vm.expectRevert(KeeperOracle.MoveTooLarge.selector);
        o.post(HYPE, e2, 48_00000001); // +20% and a bit
        vm.prank(OP);
        o.post(HYPE, e2, 48e8); // exactly +20%: allowed
        // other underlyings have their own reference
        vm.prank(OP);
        o.post("BTC", e2, 60_000e8);
        // the owner may post past the limit (fallback)
        uint64 e3 = e2 + 300;
        vm.warp(e3);
        o.post(HYPE, e3, 10e8);
        // after a day without posts there is no reference
        uint64 e4 = e3 + 2 days;
        vm.warp(e4);
        vm.prank(OP);
        o.post(HYPE, e4, 100e8);
    }

    function test_move_limit_setter() public {
        vm.expectRevert(KeeperOracle.BadParam.selector);
        o.setMaxMove(0);
        vm.prank(OP);
        vm.expectRevert(KeeperOracle.NotOwner.selector);
        o.setMaxMove(500);
        o.setMaxMove(500);
        _posted(40e8);
        uint64 e2 = expiry + 300;
        vm.warp(e2);
        vm.prank(OP);
        vm.expectRevert(KeeperOracle.MoveTooLarge.selector);
        o.post(HYPE, e2, 43e8); // +7.5% > 5%
    }
}
