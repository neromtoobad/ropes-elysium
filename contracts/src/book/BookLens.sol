// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OptionsBook} from "./OptionsBook.sol";
import {ISettlementOracle} from "./ISettlementOracle.sol";

/// Read-only. Batches the book's views into one eth_call, because Elysium has
/// no multicall and its public RPC rate-limits every call in a JSON-RPC batch.
/// Holds no state and no funds; anyone can deploy their own.
contract BookLens {
    struct Row {
        uint256 id;
        OptionsBook.Series s;
        uint128 posted; // settlement price posted for the expiry (0 = none yet)
        bool ready; // posted price is final
    }

    /// Terms and state of each series, with any posted settlement price.
    function series(OptionsBook book, uint256[] calldata ids) external view returns (Row[] memory rows) {
        ISettlementOracle oracle = book.oracle();
        rows = new Row[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            OptionsBook.Series memory s = book.getSeries(ids[i]);
            rows[i].id = ids[i];
            rows[i].s = s;
            if (s.expiry <= block.timestamp && s.state == 1) {
                (rows[i].posted, rows[i].ready) = oracle.settlementPrice(s.underlying, s.expiry);
            }
        }
    }

    /// `n` levels per side for each series, concatenated: entries [i*n, i*n+n) belong to ids[i].
    function depths(OptionsBook book, uint256[] calldata ids, uint256 n)
        external
        view
        returns (uint256[] memory bidPx, uint256[] memory bidQty, uint256[] memory askPx, uint256[] memory askQty)
    {
        bidPx = new uint256[](ids.length * n);
        bidQty = new uint256[](ids.length * n);
        askPx = new uint256[](ids.length * n);
        askQty = new uint256[](ids.length * n);
        for (uint256 i; i < ids.length; ++i) {
            (uint256[] memory bp, uint256[] memory bq, uint256[] memory ap, uint256[] memory aq) = book.depth(ids[i], n);
            // the book trims each side to the levels that exist; empty slots stay 0
            for (uint256 j; j < bp.length && j < n; ++j) {
                bidPx[i * n + j] = bp[j];
                bidQty[i * n + j] = bq[j];
            }
            for (uint256 j; j < ap.length && j < n; ++j) {
                askPx[i * n + j] = ap[j];
                askQty[i * n + j] = aq[j];
            }
        }
    }

    /// Orders by id.
    function orders(OptionsBook book, uint256[] calldata oids) external view returns (OptionsBook.OrderView[] memory out) {
        out = new OptionsBook.OrderView[](oids.length);
        for (uint256 i; i < oids.length; ++i) {
            out[i] = book.getOrder(oids[i]);
        }
    }
}
