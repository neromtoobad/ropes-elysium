// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISettlementOracle} from "../ISettlementOracle.sol";
import {IPriceSource} from "./IPriceSource.sol";

/**
 * Settlement prices read from Hyperliquid inside the contract.
 *
 * At an expiry, ANYONE calls `capture(underlying, expiry)`. The oracle reads the
 * price from its IPriceSource (on Elysium, the HyperCore read precompile) in
 * that same call and records it, if and only if:
 *   - the read is from HyperCore time at or after the expiry, and before
 *     expiry + captureWindow (the first seconds after expiry, nothing later);
 *   - the read is fresh: its HyperCore time is at most maxStaleness behind this
 *     block (the precompile reports how old its answer is, and a stale answer
 *     is refused rather than settled on).
 * The first valid capture is final at once. Nobody chooses the number: the
 * caller only chooses to call, the price comes from Hyperliquid. ROPES's own
 * executor calls it in the first block after each expiry; if it is down, any
 * holder can.
 *
 * If nobody captures inside the window, the expiry falls back to the KeeperOracle
 * (keeper post + 10-minute correction window), and that is visible onchain:
 * `capturedAt` stays zero and `settlementPrice` reads through to the fallback.
 *
 * The owner can swap the price source only through a delay (SOURCE_DELAY), so a
 * new source is public for that long before it can price anything. A captured
 * price never changes. The owner cannot post, edit or veto a price.
 *
 * It may start with NO source (before the precompile is live): every expiry
 * then reads straight through to the fallback oracle. Once a source is
 * accepted, expiries from that moment on are captured; earlier ones keep
 * reading the fallback, so no price ever flips from one oracle to the other.
 */
contract PrecompileOracle is ISettlementOracle {
    uint64 public constant SOURCE_DELAY = 2 days;
    /// After expiry + captureWindow + FALLBACK_GRACE with no capture, the
    /// fallback oracle's price is used.
    uint64 public constant FALLBACK_GRACE = 5 minutes;

    struct Capture {
        uint128 price; // 1e8
        uint64 coreTimeMs; // HyperCore time of the read
        uint64 capturedAt; // block time of the capture
    }

    address public owner;
    IPriceSource public source;
    ISettlementOracle public immutable fallbackOracle;
    uint64 public immutable captureWindow; // seconds after expiry a read may come from
    uint64 public immutable maxStalenessMs; // how far behind the block a read may be

    /// Expiries at or after this time are priced by `source`; earlier ones by the fallback.
    uint64 public sourceSince;

    IPriceSource public pendingSource;
    uint64 public pendingSourceAt; // when it may be accepted

    mapping(bytes32 => Capture) internal _captures; // keccak(underlying, expiry)

    event OwnerSet(address owner);
    event SourceProposed(address source, uint64 activeFrom);
    event SourceSet(address source);
    event PriceCaptured(
        bytes32 indexed underlying, uint64 indexed expiry, uint128 price, uint64 coreTimeMs, address by
    );

    error NotOwner();
    error BadParam();
    error TooEarly();
    error AlreadyCaptured();
    error WindowMissed();
    error ReadBeforeExpiry();
    error StaleRead();
    error BadPrice();
    error NothingPending();
    error NoSource();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPriceSource _source, ISettlementOracle _fallback, uint64 _captureWindow, uint64 _maxStalenessMs) {
        // No source needs a fallback, or nothing could ever settle.
        if (address(_source) == address(0) && address(_fallback) == address(0)) revert BadParam();
        if (_captureWindow == 0 || _captureWindow > 5 minutes) revert BadParam();
        if (_maxStalenessMs == 0 || _maxStalenessMs > 60_000) revert BadParam();
        owner = msg.sender;
        source = _source;
        if (address(_source) != address(0)) sourceSince = uint64(block.timestamp);
        fallbackOracle = _fallback;
        captureWindow = _captureWindow;
        maxStalenessMs = _maxStalenessMs;
        emit OwnerSet(msg.sender);
        emit SourceSet(address(_source));
    }

    /* ================================================================ admin */

    function setOwner(address next) external onlyOwner {
        if (next == address(0)) revert BadParam();
        owner = next;
        emit OwnerSet(next);
    }

    /// Announce a new price source. It can be switched in after SOURCE_DELAY.
    function proposeSource(IPriceSource next) external onlyOwner {
        if (address(next) == address(0)) revert BadParam();
        pendingSource = next;
        pendingSourceAt = uint64(block.timestamp) + SOURCE_DELAY;
        emit SourceProposed(address(next), pendingSourceAt);
    }

    function acceptSource() external onlyOwner {
        if (address(pendingSource) == address(0)) revert NothingPending();
        if (block.timestamp < pendingSourceAt) revert TooEarly();
        source = pendingSource;
        sourceSince = uint64(block.timestamp);
        pendingSource = IPriceSource(address(0));
        pendingSourceAt = 0;
        emit SourceSet(address(source));
    }

    /* ============================================================== capture */

    /// Read Hyperliquid's price now and record it as the settlement price of
    /// (`underlying`, `expiry`). Anyone may call. See the contract comment for
    /// when a read is accepted.
    function capture(bytes32 underlying, uint64 expiry) external returns (uint128 price) {
        if (block.timestamp < expiry) revert TooEarly();
        if (address(source) == address(0) || expiry < sourceSince) revert NoSource();
        bytes32 key = _key(underlying, expiry);
        if (_captures[key].capturedAt != 0) revert AlreadyCaptured();

        uint64 coreTimeMs;
        (price, coreTimeMs) = source.read(underlying);
        if (price == 0) revert BadPrice();

        uint256 expiryMs = uint256(expiry) * 1000;
        if (coreTimeMs < expiryMs) revert ReadBeforeExpiry();
        if (coreTimeMs >= expiryMs + uint256(captureWindow) * 1000) revert WindowMissed();
        uint256 nowMs = block.timestamp * 1000;
        // The read may sit up to one block ahead of the EVM timestamp (block
        // time has 1-second resolution), never further.
        if (coreTimeMs > nowMs + 1000) revert StaleRead();
        if (coreTimeMs + maxStalenessMs < nowMs) revert StaleRead();

        _captures[key] = Capture(price, coreTimeMs, uint64(block.timestamp));
        emit PriceCaptured(underlying, expiry, price, coreTimeMs, msg.sender);
    }

    /* ================================================================ reads */

    /// @inheritdoc ISettlementOracle
    function settlementPrice(bytes32 underlying, uint64 expiry) external view returns (uint128 price, bool ready) {
        Capture memory c = _captures[_key(underlying, expiry)];
        if (c.capturedAt != 0) return (c.price, true);
        if (address(fallbackOracle) == address(0)) return (0, false);
        if (address(source) == address(0) || expiry < sourceSince || block.timestamp >= fallbackFrom(expiry)) {
            return fallbackOracle.settlementPrice(underlying, expiry);
        }
        return (0, false);
    }

    /// When an uncaptured expiry starts reading through to the fallback oracle.
    function fallbackFrom(uint64 expiry) public view returns (uint256) {
        return uint256(expiry) + captureWindow + FALLBACK_GRACE;
    }

    function captured(bytes32 underlying, uint64 expiry)
        external
        view
        returns (uint128 price, uint64 coreTimeMs, uint64 capturedAt)
    {
        Capture memory c = _captures[_key(underlying, expiry)];
        return (c.price, c.coreTimeMs, c.capturedAt);
    }

    function _key(bytes32 underlying, uint64 expiry) internal pure returns (bytes32) {
        return keccak256(abi.encode(underlying, expiry));
    }
}
