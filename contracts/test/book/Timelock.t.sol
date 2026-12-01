// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BookBase} from "./BookBase.sol";
import {OptionsBook} from "../../src/book/OptionsBook.sol";
import {Timelock} from "../../src/book/Timelock.sol";

/// The book owned by a timelock whose admin is the multi-sig.
contract TimelockTest is BookBase {
    Timelock tl;
    address constant SAFE = address(0x5AFE);
    address constant GUARD = address(0x6A2D);
    uint256 constant DELAY = 2 days;

    function setUp() public override {
        super.setUp();
        tl = new Timelock(SAFE, DELAY);
        book.setGuardian(GUARD);
        book.setOwner(address(tl));
    }

    function _call(bytes memory data) internal returns (uint256 eta) {
        eta = vm.getBlockTimestamp() + DELAY;
        vm.prank(SAFE);
        tl.queue(address(book), 0, data, eta);
    }

    function test_owner_actions_wait_out_the_delay() public {
        bytes memory data = abi.encodeCall(OptionsBook.setCaps, (10_000e6, 2_000e6, 500e6));
        vm.prank(SAFE);
        vm.expectRevert(Timelock.EtaTooSoon.selector);
        tl.queue(address(book), 0, data, vm.getBlockTimestamp() + DELAY - 1);
        uint256 eta = _call(data);

        vm.prank(SAFE);
        vm.expectRevert(Timelock.NotReady.selector);
        tl.execute(address(book), 0, data, eta);
        vm.warp(eta);
        vm.prank(ALICE);
        vm.expectRevert(Timelock.NotAdmin.selector);
        tl.execute(address(book), 0, data, eta);
        vm.prank(SAFE);
        tl.execute(address(book), 0, data, eta);
        assertEq(book.capWallet(), 500e6);
        // once only
        vm.prank(SAFE);
        vm.expectRevert(Timelock.NotQueued.selector);
        tl.execute(address(book), 0, data, eta);
    }

    function test_nobody_but_the_timelock_owns_the_book() public {
        vm.prank(SAFE);
        vm.expectRevert(OptionsBook.NotOwner.selector);
        book.setCaps(1, 1, 1);
    }

    function test_guardian_pauses_at_once_unpause_waits() public {
        vm.prank(GUARD);
        book.pause();
        assertTrue(book.paused());
        uint256 eta = _call(abi.encodeCall(OptionsBook.setPaused, (false)));
        vm.warp(eta);
        vm.prank(SAFE);
        tl.execute(address(book), 0, abi.encodeCall(OptionsBook.setPaused, (false)), eta);
        assertFalse(book.paused());
    }

    function test_cancel_and_stale() public {
        bytes memory data = abi.encodeCall(OptionsBook.setMinQty, (20));
        uint256 eta = _call(data);
        vm.prank(SAFE);
        tl.cancel(address(book), 0, data, eta);
        vm.warp(eta);
        vm.prank(SAFE);
        vm.expectRevert(Timelock.NotQueued.selector);
        tl.execute(address(book), 0, data, eta);

        eta = _call(data);
        vm.warp(eta + tl.GRACE() + 1);
        vm.prank(SAFE);
        vm.expectRevert(Timelock.Stale.selector);
        tl.execute(address(book), 0, data, eta);
    }

    function test_a_failing_call_reverts_and_stays_queued() public {
        bytes memory data = abi.encodeCall(OptionsBook.setCaps, (0, 1, 1)); // BadParam
        uint256 eta = _call(data);
        vm.warp(eta);
        vm.prank(SAFE);
        vm.expectRevert();
        tl.execute(address(book), 0, data, eta);
        assertTrue(tl.queued(tl.id(address(book), 0, data, eta)));
    }

    function test_delay_and_admin_change_only_through_the_timelock() public {
        vm.prank(SAFE);
        vm.expectRevert(Timelock.NotSelf.selector);
        tl.setDelay(1 days);

        bytes memory d1 = abi.encodeCall(Timelock.setDelay, (1 days));
        uint256 eta = vm.getBlockTimestamp() + DELAY;
        vm.prank(SAFE);
        tl.queue(address(tl), 0, d1, eta);
        vm.warp(eta);
        vm.prank(SAFE);
        tl.execute(address(tl), 0, d1, eta);
        assertEq(tl.delay(), 1 days);

        address next = address(0xBEEF);
        bytes memory d2 = abi.encodeCall(Timelock.setPendingAdmin, (next));
        eta = vm.getBlockTimestamp() + 1 days;
        vm.prank(SAFE);
        tl.queue(address(tl), 0, d2, eta);
        vm.warp(eta);
        vm.prank(SAFE);
        tl.execute(address(tl), 0, d2, eta);
        vm.prank(ALICE);
        vm.expectRevert(Timelock.NotPendingAdmin.selector);
        tl.acceptAdmin();
        vm.prank(next);
        tl.acceptAdmin();
        assertEq(tl.admin(), next);
    }

    function test_constructor_bounds() public {
        vm.expectRevert(Timelock.BadParam.selector);
        new Timelock(address(0), DELAY);
        vm.expectRevert(Timelock.BadParam.selector);
        new Timelock(SAFE, 59 minutes);
        vm.expectRevert(Timelock.BadParam.selector);
        new Timelock(SAFE, 31 days);
    }
}
