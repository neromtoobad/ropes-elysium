// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISettlementOracle} from "./ISettlementOracle.sol";

/**
 * Settlement prices for the ROPES options book, posted by a keeper and
 * watched by guardians.
 *
 * The price an expiry settles at is the OPEN of the Hyperliquid one-minute
 * candle that starts at the expiry time (a public, after-the-fact number that
 * anyone can check against Hyperliquid's candle history). The operator posts
 * it once, after the expiry. It becomes final CORRECTION_WINDOW after the post.
 *
 * Inside that window:
 *   - the owner may correct it (the window is not extended);
 *   - any GUARDIAN may dispute it. A disputed price is not final until the
 *     owner resolves it, which sets the final price at once.
 * The operator's post may not move more than maxMoveBps from its own last post
 * for the same underlying (within a day); a bigger move needs the owner, so a
 * stolen keeper key cannot post an absurd price.
 *
 * v2 (book v2): guardians, disputes and the move limit. In production the owner
 * is a multi-sig, and this oracle is the fallback behind PrecompileOracle until
 * Elysium's HyperCore read precompile is live.
 */
contract KeeperOracle is ISettlementOracle {
    uint64 public constant CORRECTION_WINDOW = 10 minutes;
    /// The move limit compares with the last post only if it is this recent.
    uint64 public constant MOVE_LOOKBACK = 1 days;

    struct Post {
        uint128 price; // 1e8
        uint64 postedAt; // block time of the first post
        bool corrected;
        bool disputed; // open dispute: not final until resolved
        bool resolved; // the owner resolved a dispute: final at once
    }

    struct Last {
        uint128 price;
        uint64 at;
    }

    address public owner;
    address public operator;
    mapping(address => bool) public isGuardian;
    /// Largest move an operator post may make from the last one, in bps.
    uint16 public maxMoveBps = 2_000;

    /// keccak256(underlying, expiry) => post
    mapping(bytes32 => Post) internal _posts;
    mapping(bytes32 => Last) public lastPost; // underlying => the operator's latest post

    event OwnerSet(address owner);
    event OperatorSet(address operator);
    event GuardianSet(address indexed guardian, bool allowed);
    event MaxMoveSet(uint16 bps);
    event PricePosted(bytes32 indexed underlying, uint64 indexed expiry, uint128 price, uint64 finalAt);
    event PriceCorrected(bytes32 indexed underlying, uint64 indexed expiry, uint128 oldPrice, uint128 newPrice);
    event PriceDisputed(bytes32 indexed underlying, uint64 indexed expiry, uint128 price, address guardian);
    event PriceResolved(bytes32 indexed underlying, uint64 indexed expiry, uint128 oldPrice, uint128 newPrice);

    error NotOwner();
    error NotOperator();
    error NotGuardian();
    error TooEarly();
    error AlreadyPosted();
    error NotPosted();
    error WindowClosed();
    error BadPrice();
    error BadParam();
    error MoveTooLarge();
    error AlreadyDisputed();
    error NotDisputed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _operator) {
        owner = msg.sender;
        operator = _operator;
        emit OwnerSet(msg.sender);
        emit OperatorSet(_operator);
    }

    function setOwner(address next) external onlyOwner {
        if (next == address(0)) revert BadParam();
        owner = next;
        emit OwnerSet(next);
    }

    function setOperator(address next) external onlyOwner {
        operator = next;
        emit OperatorSet(next);
    }

    function setGuardian(address guardian, bool allowed) external onlyOwner {
        if (guardian == address(0)) revert BadParam();
        isGuardian[guardian] = allowed;
        emit GuardianSet(guardian, allowed);
    }

    function setMaxMove(uint16 bps) external onlyOwner {
        if (bps == 0 || bps > 10_000) revert BadParam();
        maxMoveBps = bps;
        emit MaxMoveSet(bps);
    }

    function _id(bytes32 underlying, uint64 expiry) internal pure returns (bytes32) {
        return keccak256(abi.encode(underlying, expiry));
    }

    /// Post the settlement price for (underlying, expiry). Once only, and only
    /// after the expiry. The operator posts, within the move limit; the owner
    /// may too, without the limit, as a fallback when the keeper is down.
    function post(bytes32 underlying, uint64 expiry, uint128 price) external {
        bool isOwner = msg.sender == owner;
        if (msg.sender != operator && !isOwner) revert NotOperator();
        if (block.timestamp < expiry) revert TooEarly();
        if (price == 0) revert BadPrice();
        Post storage p = _posts[_id(underlying, expiry)];
        if (p.postedAt != 0) revert AlreadyPosted();
        if (!isOwner) {
            Last memory l = lastPost[underlying];
            if (l.at != 0 && block.timestamp <= uint256(l.at) + MOVE_LOOKBACK) {
                uint256 diff = price > l.price ? price - l.price : l.price - price;
                if (diff * 10_000 > uint256(l.price) * maxMoveBps) revert MoveTooLarge();
            }
        }
        p.price = price;
        p.postedAt = uint64(block.timestamp);
        lastPost[underlying] = Last(price, uint64(block.timestamp));
        emit PricePosted(underlying, expiry, price, uint64(block.timestamp) + CORRECTION_WINDOW);
    }

    /// Owner-only fix of a bad post, inside the correction window. The window
    /// is NOT extended: the price is final CORRECTION_WINDOW after the first post.
    function correct(bytes32 underlying, uint64 expiry, uint128 price) external onlyOwner {
        if (price == 0) revert BadPrice();
        Post storage p = _posts[_id(underlying, expiry)];
        if (p.postedAt == 0) revert NotPosted();
        if (p.resolved || block.timestamp >= uint256(p.postedAt) + CORRECTION_WINDOW) revert WindowClosed();
        uint128 old = p.price;
        p.price = price;
        p.corrected = true;
        emit PriceCorrected(underlying, expiry, old, price);
    }

    /// A guardian stops a posted price from becoming final. Only inside the
    /// correction window; the owner then resolves it.
    function dispute(bytes32 underlying, uint64 expiry) external {
        if (!isGuardian[msg.sender]) revert NotGuardian();
        Post storage p = _posts[_id(underlying, expiry)];
        if (p.postedAt == 0) revert NotPosted();
        if (block.timestamp >= uint256(p.postedAt) + CORRECTION_WINDOW) revert WindowClosed();
        if (p.disputed || p.resolved) revert AlreadyDisputed();
        p.disputed = true;
        emit PriceDisputed(underlying, expiry, p.price, msg.sender);
    }

    /// The owner settles a dispute: the price it sets is final at once.
    function resolve(bytes32 underlying, uint64 expiry, uint128 price) external onlyOwner {
        if (price == 0) revert BadPrice();
        Post storage p = _posts[_id(underlying, expiry)];
        if (!p.disputed) revert NotDisputed();
        uint128 old = p.price;
        p.price = price;
        p.disputed = false;
        p.resolved = true;
        if (price != old) p.corrected = true;
        emit PriceResolved(underlying, expiry, old, price);
    }

    /// The final price. `ready` only after the correction window has closed
    /// and while no dispute is open.
    function settlementPrice(bytes32 underlying, uint64 expiry) external view returns (uint128 price, bool ready) {
        Post storage p = _posts[_id(underlying, expiry)];
        if (p.postedAt == 0) return (0, false);
        return (p.price, p.resolved || (!p.disputed && block.timestamp >= uint256(p.postedAt) + CORRECTION_WINDOW));
    }

    /// The posted (possibly not yet final) price and when it becomes final.
    function pending(bytes32 underlying, uint64 expiry)
        external
        view
        returns (uint128 price, uint64 postedAt, uint64 finalAt, bool corrected)
    {
        Post storage p = _posts[_id(underlying, expiry)];
        if (p.postedAt == 0) return (0, 0, 0, false);
        return (p.price, p.postedAt, p.postedAt + CORRECTION_WINDOW, p.corrected);
    }

    function isDisputed(bytes32 underlying, uint64 expiry) external view returns (bool) {
        return _posts[_id(underlying, expiry)].disputed;
    }
}
