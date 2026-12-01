// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {KeeperOracle} from "../src/book/KeeperOracle.sol";
import {OptionsBook} from "../src/book/OptionsBook.sol";
import {BackstopVault} from "../src/book/BackstopVault.sol";
import {Timelock} from "../src/book/Timelock.sol";
import {BookLens} from "../src/book/BookLens.sol";
import {PrecompileOracle} from "../src/book/oracle/PrecompileOracle.sol";
import {IPriceSource} from "../src/book/oracle/IPriceSource.sol";
import {ISettlementOracle} from "../src/book/ISettlementOracle.sol";

/**
 * Book v2: the capped beta (mainnet) or its rehearsal (testnet / a mainnet fork).
 *
 *   COLLATERAL=0x… OPERATOR=0x… FEE_RECIPIENT=0x… [SAFE=0x… | ADMIN=0x…] [GUARDIANS=0x…,0x…] \
 *   forge script contracts/script/DeployBookV2.s.sol --rpc-url <rpc> --broadcast --account <keystore>
 *
 * Deploys, in one go:
 *   KeeperOracle      keeper posts; guardians can dispute; owner resolves
 *   PrecompileOracle  no source yet: reads the KeeperOracle until Elysium's
 *                     read precompile is live, then switches (2-day delay)
 *   OptionsBook       settles from the PrecompileOracle; caps set; guardian set
 *   BackstopVault     one per underlying, capped, exempt from the wallet cap
 *   Timelock          (with SAFE or ADMIN) owns the book and vaults
 *   BookLens          read-only views for the site (no owner, no state)
 *
 * With SAFE (a multi-sig) or ADMIN (one wallet, for a solo beta) set, ownership
 * ends up: book + vaults → Timelock(admin, TIMELOCK_DELAY); both oracles →
 * admin (dispute resolution must not wait days; the precompile oracle has its
 * own 2-day source delay). Without either (testnet), the deployer keeps every
 * role. ADMIN may be the deployer itself: owner actions still wait the delay.
 *
 * Env (defaults are the beta):
 *   UNDERLYINGS            "HYPE,ETH"   (BTC's smallest option, 0.1 BTC, locks thousands: above the beta caps)
 *   CAP_TOTAL              10000e6      escrow + collateral in the whole book
 *   CAP_SERIES             2000e6       collateral in one series
 *   CAP_WALLET             500e6        one wallet's net deposit
 *   MAKER_FEE_BPS / TAKER_FEE_BPS  5 / 30
 *   GUARDIANS              comma list; may pause the book and dispute prices
 *   TIMELOCK_DELAY         172800 (48 h)
 *   VAULT_MAX_COMMITTED    3000e6 per vault
 *   VAULT_DEPOSIT_CAP      5000e6 per vault
 *   CAPTURE_WINDOW_SECS    10;  MAX_STALENESS_MS 2000   (precompile oracle)
 *
 * The script reads no key material: signing is whatever the forge CLI was given.
 */
contract DeployBookV2 is Script {
    struct Out {
        KeeperOracle keeper;
        PrecompileOracle oracle;
        OptionsBook book;
        BackstopVault[] vaults;
        Timelock timelock;
        BookLens lens;
    }

    function run() external returns (Out memory o) {
        address collateral = vm.envAddress("COLLATERAL");
        address operator = vm.envAddress("OPERATOR");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address safe = vm.envOr("SAFE", address(0));
        address solo = vm.envOr("ADMIN", address(0));
        address[] memory guardians = vm.envOr("GUARDIANS", ",", new address[](0));
        string[] memory syms = vm.envOr("UNDERLYINGS", ",", _defaultSyms());

        require(collateral.code.length > 0, "COLLATERAL has no code");
        require(operator != address(0) && feeRecipient != address(0), "OPERATOR / FEE_RECIPIENT unset");
        require(safe == address(0) || safe.code.length > 0, "SAFE has no code: deploy the Safe first");
        require(safe == address(0) || solo == address(0), "set SAFE or ADMIN, not both");
        address admin = safe != address(0) ? safe : solo;

        vm.startBroadcast();
        o.keeper = new KeeperOracle(operator);
        o.oracle = new PrecompileOracle(
            IPriceSource(address(0)),
            ISettlementOracle(address(o.keeper)),
            uint64(vm.envOr("CAPTURE_WINDOW_SECS", uint256(10))),
            uint64(vm.envOr("MAX_STALENESS_MS", uint256(2_000)))
        );
        o.book = new OptionsBook(collateral, address(o.oracle), operator, feeRecipient);
        o.book.setFees(uint16(vm.envOr("MAKER_FEE_BPS", uint256(5))), uint16(vm.envOr("TAKER_FEE_BPS", uint256(30))));
        o.book.setCaps(
            vm.envOr("CAP_TOTAL", uint256(10_000e6)),
            vm.envOr("CAP_SERIES", uint256(2_000e6)),
            vm.envOr("CAP_WALLET", uint256(500e6))
        );
        if (guardians.length > 0) o.book.setGuardian(guardians[0]);
        for (uint256 i; i < guardians.length; ++i) {
            o.keeper.setGuardian(guardians[i], true);
        }

        o.vaults = new BackstopVault[](syms.length);
        for (uint256 i; i < syms.length; ++i) {
            bytes32 u = bytes32(bytes(syms[i]));
            if (u != bytes32("HYPE")) o.book.setUnderlying(u, true);
            o.vaults[i] = _vault(o.book, u, operator);
            o.book.setCapExempt(address(o.vaults[i]), true);
        }

        if (admin != address(0)) {
            o.timelock = new Timelock(admin, vm.envOr("TIMELOCK_DELAY", uint256(48 hours)));
            o.book.setOwner(address(o.timelock));
            for (uint256 i; i < o.vaults.length; ++i) {
                o.vaults[i].setOwner(address(o.timelock));
            }
            o.keeper.setOwner(admin);
            o.oracle.setOwner(admin);
        }
        o.lens = new BookLens();
        vm.stopBroadcast();

        console.log("KeeperOracle:     ", address(o.keeper));
        console.log("PrecompileOracle: ", address(o.oracle));
        console.log("OptionsBook:      ", address(o.book));
        for (uint256 i; i < o.vaults.length; ++i) {
            console.log(string.concat("BackstopVault ", syms[i], ": "), address(o.vaults[i]));
        }
        console.log("Timelock:         ", address(o.timelock));
        console.log("BookLens:         ", address(o.lens));
    }

    function _defaultSyms() internal pure returns (string[] memory s) {
        s = new string[](2);
        s[0] = "HYPE";
        s[1] = "ETH";
    }

    /// Beta quoting limits by market. One option of HYPE locks ~$70, 0.1 ETH ~$170.
    function _vault(OptionsBook book, bytes32 u, address operator) internal returns (BackstopVault v) {
        uint256 sigma;
        uint256 qty;
        uint256 maxPos;
        if (u == bytes32("HYPE")) (sigma, qty, maxPos) = (142457947723562, 100, 500); // 1 option a side, 5 net
        else if (u == bytes32("ETH")) (sigma, qty, maxPos) = (98000000000000, 10, 50); // 0.1 a side, 0.5 net
        else if (u == bytes32("BTC")) (sigma, qty, maxPos) = (71000000000000, 10, 20); // 0.1 a side, 0.2 net
        else revert("no vault defaults for this underlying");
        v = new BackstopVault(address(book), u, operator, sigma);
        v.setParams(150, qty, maxPos, vm.envOr("VAULT_MAX_COMMITTED", uint256(3_000e6)), 10, 60);
        v.setDepositCap(vm.envOr("VAULT_DEPOSIT_CAP", uint256(5_000e6)));
    }
}
