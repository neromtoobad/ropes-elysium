// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BookBase} from "./BookBase.sol";
import {OptionsBook} from "../../src/book/OptionsBook.sol";
import {KeeperOracle} from "../../src/book/KeeperOracle.sol";
import {ISettlementOracle} from "../../src/book/ISettlementOracle.sol";
import {IPriceSource} from "../../src/book/oracle/IPriceSource.sol";
import {PrecompileOracle} from "../../src/book/oracle/PrecompileOracle.sol";
import {HyperCorePxSource} from "../../src/book/oracle/HyperCorePxSource.sol";

/// A price source the test controls: price and HyperCore time per read.
contract MockSource is IPriceSource {
    mapping(bytes32 => uint128) public px;
    int64 public lagMs; // core time = block time − lag
    bool public broken;

    function set(bytes32 u, uint128 p) external {
        px[u] = p;
    }

    function setLag(int64 l) external {
        lagMs = l;
    }

    function setBroken(bool b) external {
        broken = b;
    }

    function read(bytes32 u) external view returns (uint128, uint64) {
        require(!broken, "down");
        return (px[u], uint64(uint256(int256(block.timestamp * 1000) - lagMs)));
    }
}

/// Stands in for a HyperEVM price precompile: abi.encode(uint32 index) → abi.encode(uint64 px).
contract MockPxPrecompile {
    mapping(uint32 => uint64) public px;

    function set(uint32 index, uint64 p) external {
        px[index] = p;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        uint32 index = abi.decode(data, (uint32));
        require(px[index] != 0, "no market");
        return abi.encode(px[index]);
    }
}

contract PrecompileOracleTest is BookBase {
    PrecompileOracle po;
    MockSource src;
    KeeperOracle keeper;
    OptionsBook book2;
    uint256 call2;
    uint256 put2;

    uint64 constant WINDOW = 10; // seconds
    uint64 constant STALE_MS = 2_000;
    address constant ANYONE = address(0xA0E);

    function setUp() public override {
        super.setUp();
        src = new MockSource();
        keeper = new KeeperOracle(OP);
        po = new PrecompileOracle(src, keeper, WINDOW, STALE_MS);
        // A book that settles from the precompile oracle.
        book2 = new OptionsBook(address(usd), address(po), OP, FEES);
        vm.startPrank(OP);
        call2 = book2.createSeries(HYPE, expiry, K, true);
        put2 = book2.createSeries(HYPE, expiry, K, false);
        vm.stopPrank();
        vm.prank(ALICE);
        usd.approve(address(book2), type(uint256).max);
    }

    /* ------------------------------------------------------------- capture */

    function test_capture_reads_the_source_and_is_final_at_once() public {
        src.set(HYPE, 43_21000000);
        vm.prank(ANYONE);
        vm.expectRevert(PrecompileOracle.TooEarly.selector);
        po.capture(HYPE, expiry);

        vm.warp(expiry);
        vm.prank(ANYONE);
        uint128 p = po.capture(HYPE, expiry);
        assertEq(p, 43_21000000);
        (uint128 price, bool ready) = po.settlementPrice(HYPE, expiry);
        assertEq(price, 43_21000000);
        assertTrue(ready);

        // The source moving afterwards changes nothing; a second capture is refused.
        src.set(HYPE, 99_00000000);
        vm.warp(expiry + 1);
        vm.expectRevert(PrecompileOracle.AlreadyCaptured.selector);
        po.capture(HYPE, expiry);
        (price,) = po.settlementPrice(HYPE, expiry);
        assertEq(price, 43_21000000);
        (uint128 cp, uint64 coreMs, uint64 at) = po.captured(HYPE, expiry);
        assertEq(cp, 43_21000000);
        assertEq(coreMs, uint64(expiry) * 1000);
        assertEq(at, expiry);
    }

    function test_a_read_from_before_expiry_is_refused() public {
        src.set(HYPE, 40e8);
        vm.warp(expiry);
        src.setLag(1); // HyperCore 1 ms behind: still the pre-expiry state
        vm.expectRevert(PrecompileOracle.ReadBeforeExpiry.selector);
        po.capture(HYPE, expiry);
    }

    function test_a_stale_read_is_refused() public {
        src.set(HYPE, 40e8);
        vm.warp(expiry + 5);
        src.setLag(int64(STALE_MS) + 1);
        vm.expectRevert(PrecompileOracle.StaleRead.selector);
        po.capture(HYPE, expiry);
        src.setLag(int64(STALE_MS)); // exactly at the bound is fine
        po.capture(HYPE, expiry);
    }

    function test_a_read_from_the_future_is_refused() public {
        src.set(HYPE, 40e8);
        vm.warp(expiry);
        src.setLag(-1001);
        vm.expectRevert(PrecompileOracle.StaleRead.selector);
        po.capture(HYPE, expiry);
    }

    function test_after_the_window_nobody_can_capture() public {
        src.set(HYPE, 40e8);
        vm.warp(expiry + WINDOW);
        vm.expectRevert(PrecompileOracle.WindowMissed.selector);
        po.capture(HYPE, expiry);
    }

    function test_zero_or_failing_source_cannot_settle() public {
        vm.warp(expiry);
        vm.expectRevert(PrecompileOracle.BadPrice.selector);
        po.capture(HYPE, expiry);
        src.setBroken(true);
        vm.expectRevert(bytes("down"));
        po.capture(HYPE, expiry);
        (, bool ready) = po.settlementPrice(HYPE, expiry);
        assertFalse(ready);
    }

    /* ------------------------------------------------------------ fallback */

    function test_missed_window_falls_back_to_the_keeper_after_the_grace() public {
        vm.warp(expiry + WINDOW);
        vm.prank(OP);
        keeper.post(HYPE, expiry, 41e8);
        // inside the grace: nothing yet
        (uint128 price, bool ready) = po.settlementPrice(HYPE, expiry);
        assertFalse(ready);
        assertEq(price, 0);
        // after the grace and the keeper's own correction window: the keeper's price
        vm.warp(po.fallbackFrom(expiry) + keeper.CORRECTION_WINDOW());
        (price, ready) = po.settlementPrice(HYPE, expiry);
        assertTrue(ready);
        assertEq(price, 41e8);
    }

    function test_a_capture_beats_the_fallback() public {
        src.set(HYPE, 42e8);
        vm.warp(expiry);
        po.capture(HYPE, expiry);
        vm.warp(expiry + WINDOW);
        vm.prank(OP);
        keeper.post(HYPE, expiry, 1e8);
        vm.warp(po.fallbackFrom(expiry) + 1 hours);
        (uint128 price,) = po.settlementPrice(HYPE, expiry);
        assertEq(price, 42e8);
    }

    function test_without_a_fallback_a_missed_expiry_never_settles() public {
        PrecompileOracle solo = new PrecompileOracle(src, ISettlementOracle(address(0)), WINDOW, STALE_MS);
        vm.warp(expiry + 1 days);
        (, bool ready) = solo.settlementPrice(HYPE, expiry);
        assertFalse(ready);
    }

    /* ------------------------------------------------------------- admin */

    function test_source_swap_waits_out_the_delay_and_captured_prices_stay() public {
        src.set(HYPE, 40e8);
        vm.warp(expiry);
        po.capture(HYPE, expiry);

        MockSource next = new MockSource();
        vm.prank(ANYONE);
        vm.expectRevert(PrecompileOracle.NotOwner.selector);
        po.proposeSource(next);

        po.proposeSource(next);
        vm.expectRevert(PrecompileOracle.TooEarly.selector);
        po.acceptSource();
        vm.warp(vm.getBlockTimestamp() + po.SOURCE_DELAY());
        po.acceptSource();
        assertEq(address(po.source()), address(next));
        (uint128 price,) = po.settlementPrice(HYPE, expiry);
        assertEq(price, 40e8);
        vm.expectRevert(PrecompileOracle.NothingPending.selector);
        po.acceptSource();
    }

    function test_constructor_bounds() public {
        vm.expectRevert(PrecompileOracle.BadParam.selector);
        new PrecompileOracle(IPriceSource(address(0)), ISettlementOracle(address(0)), WINDOW, STALE_MS);
        vm.expectRevert(PrecompileOracle.BadParam.selector);
        new PrecompileOracle(src, keeper, 0, STALE_MS);
        vm.expectRevert(PrecompileOracle.BadParam.selector);
        new PrecompileOracle(src, keeper, 6 minutes, STALE_MS);
        vm.expectRevert(PrecompileOracle.BadParam.selector);
        new PrecompileOracle(src, keeper, WINDOW, 0);
    }

    /* ------------------------------------------- the book settles from it */

    function test_book_settles_and_pays_from_a_captured_price() public {
        vm.prank(ALICE);
        book2.mint(call2, ONE);
        vm.prank(ALICE);
        book2.mint(put2, ONE);

        vm.warp(expiry);
        vm.expectRevert(OptionsBook.PriceNotReady.selector);
        book2.settle(call2);

        src.set(HYPE, 45_00000000); // $45: call pays $5, put pays 0
        vm.prank(ANYONE);
        po.capture(HYPE, expiry);
        book2.settle(call2);
        book2.settle(put2);
        assertEq(book2.getSeries(call2).payoffUnit, 50_000, "call pays $5 per option: $0.05 per 0.01");
        assertEq(book2.getSeries(put2).payoffUnit, 0);

        uint256 before = usd.balanceOf(ALICE);
        vm.prank(ALICE);
        book2.redeem(call2);
        vm.prank(ALICE);
        book2.redeem(put2);
        // Alice holds both legs of both series: she gets back all she locked.
        assertEq(usd.balanceOf(ALICE) - before, 2 * UNIT * ONE);
        assertEq(book2.totalLocked(), 0);
    }

    /* ------------------------------------- the HyperEVM-style px adapter */

    function test_px_source_scales_by_sz_decimals() public {
        MockPxPrecompile pre = new MockPxPrecompile();
        address at = address(0x0807);
        vm.etch(at, address(pre).code);
        MockPxPrecompile(at).set(0, 606240); // BTC, szDecimals 5: 1 decimal → $60,624.0
        MockPxPrecompile(at).set(1, 169770); // ETH, szDecimals 4: 2 decimals → $1,697.70
        MockPxPrecompile(at).set(159, 688130); // HYPE, szDecimals 2: 4 decimals → $68.8130
        bytes32[] memory u = new bytes32[](3);
        uint32[] memory idx = new uint32[](3);
        uint8[] memory sz = new uint8[](3);
        (u[0], idx[0], sz[0]) = (bytes32("BTC"), 0, 5);
        (u[1], idx[1], sz[1]) = (bytes32("ETH"), 1, 4);
        (u[2], idx[2], sz[2]) = (bytes32("HYPE"), 159, 2);
        HyperCorePxSource s = new HyperCorePxSource(at, u, idx, sz);

        (uint128 p, uint64 t) = s.read("BTC");
        assertEq(p, 60_624_00000000);
        assertEq(t, uint64(block.timestamp) * 1000);
        (p,) = s.read("ETH");
        assertEq(p, 1_697_70000000);
        (p,) = s.read("HYPE");
        assertEq(p, 68_81300000);
        vm.expectRevert(HyperCorePxSource.Unlisted.selector);
        s.read("SOL");
    }

    function test_px_source_end_to_end_through_the_oracle() public {
        MockPxPrecompile pre = new MockPxPrecompile();
        address at = address(0x0807);
        vm.etch(at, address(pre).code);
        MockPxPrecompile(at).set(159, 432100); // szDecimals 2 → $43.21
        bytes32[] memory u = new bytes32[](1);
        uint32[] memory idx = new uint32[](1);
        uint8[] memory sz = new uint8[](1);
        (u[0], idx[0], sz[0]) = (HYPE, 159, 2);
        PrecompileOracle o = new PrecompileOracle(new HyperCorePxSource(at, u, idx, sz), keeper, WINDOW, STALE_MS);
        vm.warp(expiry);
        o.capture(HYPE, expiry);
        (uint128 price, bool ready) = o.settlementPrice(HYPE, expiry);
        assertTrue(ready);
        assertEq(price, 43_21000000);
    }

    function testFuzz_px_scaling(uint64 px, uint8 szDecimals) public {
        szDecimals = uint8(bound(szDecimals, 0, 6));
        px = uint64(bound(px, 1, type(uint64).max));
        MockPxPrecompile pre = new MockPxPrecompile();
        address at = address(0x0807);
        vm.etch(at, address(pre).code);
        MockPxPrecompile(at).set(7, px);
        bytes32[] memory u = new bytes32[](1);
        uint32[] memory idx = new uint32[](1);
        uint8[] memory sz = new uint8[](1);
        (u[0], idx[0], sz[0]) = (bytes32("X"), 7, szDecimals);
        (uint128 p,) = new HyperCorePxSource(at, u, idx, sz).read("X");
        // px / 10^(6 − sz) dollars == p / 1e8 dollars
        assertEq(uint256(p), uint256(px) * 10 ** (8 - (6 - uint256(szDecimals))));
    }

    /* ------------------------- v2: no source yet (before the precompile) */

    function test_without_a_source_every_expiry_reads_the_keeper() public {
        PrecompileOracle o = new PrecompileOracle(IPriceSource(address(0)), keeper, WINDOW, STALE_MS);
        assertEq(o.sourceSince(), 0);
        vm.warp(expiry);
        vm.expectRevert(PrecompileOracle.NoSource.selector);
        o.capture(HYPE, expiry);
        vm.prank(OP);
        keeper.post(HYPE, expiry, 41e8);
        // no grace: as soon as the keeper's price is final, it is the price
        vm.warp(expiry + keeper.CORRECTION_WINDOW());
        (uint128 p, bool ready) = o.settlementPrice(HYPE, expiry);
        assertTrue(ready);
        assertEq(p, 41e8);
    }

    function test_turning_the_precompile_on_never_flips_an_earlier_expiry() public {
        PrecompileOracle o = new PrecompileOracle(IPriceSource(address(0)), keeper, WINDOW, STALE_MS);
        // an expiry settled by the keeper before the source exists
        vm.warp(expiry);
        vm.prank(OP);
        keeper.post(HYPE, expiry, 41e8);
        o.proposeSource(src);
        vm.warp(vm.getBlockTimestamp() + o.SOURCE_DELAY());
        o.acceptSource();
        uint64 since = o.sourceSince();
        assertEq(since, uint64(vm.getBlockTimestamp()));
        // the old expiry still reads the keeper and cannot be captured
        (uint128 p, bool ready) = o.settlementPrice(HYPE, expiry);
        assertTrue(ready);
        assertEq(p, 41e8);
        src.set(HYPE, 99e8);
        vm.expectRevert(PrecompileOracle.NoSource.selector);
        o.capture(HYPE, expiry);

        // a new expiry is captured from the source
        uint64 e2 = since + 60;
        vm.warp(e2);
        assertEq(o.capture(HYPE, e2), 99e8);
        (p, ready) = o.settlementPrice(HYPE, e2);
        assertTrue(ready);
        assertEq(p, 99e8);
    }
}
