// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BookBase} from "./BookBase.sol";
import {OptionsBook} from "../../src/book/OptionsBook.sol";

/// Book v2 beta controls: total, per-series and per-wallet caps, and the guardian.
/// One option at K = $40 locks $40 (qty 100 = 40e6).
contract BookCapsTest is BookBase {
    address constant GUARD = address(0x6A2D);
    uint256 constant MAX = type(uint256).max;

    function test_caps_are_off_until_set() public view {
        assertEq(book.capTotal(), MAX);
        assertEq(book.capSeries(), MAX);
        assertEq(book.capWallet(), MAX);
    }

    function test_cap_setters_are_owner_only_and_reject_zero() public {
        vm.prank(ALICE);
        vm.expectRevert(OptionsBook.NotOwner.selector);
        book.setCaps(1, 1, 1);
        vm.expectRevert(OptionsBook.BadParam.selector);
        book.setCaps(0, 1, 1);
        vm.expectRevert(OptionsBook.BadParam.selector);
        book.setCaps(1, 0, 1);
        vm.expectRevert(OptionsBook.BadParam.selector);
        book.setCaps(1, 1, 0);
        vm.prank(ALICE);
        vm.expectRevert(OptionsBook.NotOwner.selector);
        book.setCapExempt(ALICE, true);
        book.setCaps(10_000e6, 2_000e6, 500e6);
        assertEq(book.capTotal(), 10_000e6);
        assertEq(book.capSeries(), 2_000e6);
        assertEq(book.capWallet(), 500e6);
    }

    /* ---------------------------------------------------------- total cap */

    function test_total_cap_stops_new_money_never_exits() public {
        book.setCaps(100e6, MAX, MAX);
        _mint(ALICE, callId, 200); // $80
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapTotalReached.selector);
        book.mint(putId, 100); // +$40 → $120
        // a resting bid's escrow counts too
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapTotalReached.selector);
        book.placeLimit(callId, true, 30_000_000, 100, true); // $30 escrow → $110

        // exits always work, and free room again
        vm.prank(ALICE);
        book.burnPair(callId, 100);
        assertEq(book.totalLocked(), 40e6);
        _mint(BOB, putId, 100); // $80 now: fine

        // at the cap, cancels, settlement and redemption still work
        (uint256 oid,) = _limit(CAROL, callId, true, 10_000_000, 100); // $10 escrow → $90 total
        vm.prank(CAROL);
        book.cancel(oid);
        vm.warp(expiry);
        vm.prank(OP);
        oracle.post(HYPE, expiry, 45e8);
        vm.warp(vm.getBlockTimestamp() + oracle.CORRECTION_WINDOW());
        vm.prank(ALICE);
        book.redeem(callId);
        vm.prank(BOB);
        book.redeem(putId);
        assertEq(book.totalLocked(), 0);
    }

    function test_total_cap_lets_trades_that_shrink_the_book_through() public {
        _mint(ALICE, callId, 200); // $80
        book.setCaps(50e6, MAX, MAX); // already above the cap
        // selling LONG she holds adds no money: allowed
        vm.prank(ALICE);
        book.placeLimit(callId, false, 2_000_000, 100, true);
        // burning shrinks the book: allowed
        vm.prank(ALICE);
        book.burnPair(callId, 100);
        // anything that adds money is refused while above the cap
        assertEq(book.totalLocked(), 40e6);
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapTotalReached.selector);
        book.placeLimit(callId, true, 1_000_000, 2_000, true); // $20 escrow → $60
    }

    /* --------------------------------------------------------- series cap */

    function test_series_cap_limits_one_series() public {
        book.setCaps(MAX, 60e6, MAX);
        _mint(ALICE, callId, 100); // $40 in the call
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapSeriesReached.selector);
        book.mint(callId, 100); // $80 in the call
        _mint(BOB, putId, 100); // the put has its own room
        vm.prank(BOB);
        vm.expectRevert(OptionsBook.CapSeriesReached.selector);
        book.mintAndSell(callId, 100, 2_000_000, true);
    }

    /* --------------------------------------------------------- wallet cap */

    function test_wallet_cap_tracks_net_deposit() public {
        book.setCaps(MAX, MAX, 100e6);
        _mint(ALICE, callId, 200); // in: $80
        assertEq(book.netDeposit(ALICE), 80e6);
        vm.prank(ALICE);
        vm.expectRevert(OptionsBook.CapWalletReached.selector);
        book.mint(putId, 100); // $120
        vm.prank(ALICE);
        book.burnPair(callId, 100); // out: $40
        assertEq(book.netDeposit(ALICE), 40e6);
        _mint(ALICE, putId, 100); // $80 again: fine
        // another wallet has its own allowance
        _mint(BOB, putId, 200);
        assertEq(book.netDeposit(BOB), 80e6);
    }

    function test_wallet_cap_counts_maker_proceeds_as_money_out() public {
        book.setCaps(MAX, MAX, 100e6);
        // Bob writes 2 calls ($80) and offers them at $5
        vm.prank(BOB);
        book.mintAndSell(callId, 200, 5_000_000, true);
        assertEq(book.netDeposit(BOB), 80e6);
        // Alice buys both: Bob is paid $10 (fees are 0 in this base)
        vm.prank(ALICE);
        book.placeMarket(callId, true, 200, 5_000_000);
        assertEq(book.netDeposit(BOB), 70e6);
        assertEq(book.netDeposit(ALICE), 10e6);
    }

    function test_net_deposit_floors_at_zero_and_exempt_wallets_skip_the_cap() public {
        book.setCaps(MAX, MAX, 50e6);
        _mint(ALICE, callId, 100); // $40
        vm.warp(expiry);
        vm.prank(OP);
        oracle.post(HYPE, expiry, 45e8);
        vm.warp(vm.getBlockTimestamp() + oracle.CORRECTION_WINDOW());
        vm.prank(ALICE);
        book.redeem(callId);
        assertEq(book.netDeposit(ALICE), 0);

        // a vault (exempt) can bring in more than the wallet cap
        uint64 e2 = uint64(vm.getBlockTimestamp()) + 1 hours;
        vm.prank(OP);
        uint256 id2 = book.createSeries(HYPE, e2, K, true);
        book.setCapExempt(CAROL, true);
        _mint(CAROL, id2, 1_000); // $400
        assertEq(book.netDeposit(CAROL), 400e6);
        vm.prank(DAVE);
        vm.expectRevert(OptionsBook.CapWalletReached.selector);
        book.mint(id2, 200); // $80 > $50
    }

    /* ----------------------------------------------------------- guardian */

    function test_guardian_pauses_only_the_owner_unpauses() public {
        vm.prank(GUARD);
        vm.expectRevert(OptionsBook.NotGuardian.selector);
        book.pause();
        book.setGuardian(GUARD);
        vm.prank(GUARD);
        book.pause();
        assertTrue(book.paused());
        vm.prank(GUARD);
        vm.expectRevert(OptionsBook.NotOwner.selector);
        book.setPaused(false);
        vm.prank(ALICE);
        vm.expectRevert(OptionsBook.Paused.selector);
        book.mint(callId, 100);
        book.setPaused(false);
        _mint(ALICE, callId, 100);
        // the owner can pause directly too
        book.pause();
        assertTrue(book.paused());
    }
}
