// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISettlementOracle} from "./ISettlementOracle.sol";

interface IERC20Duel {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/**
 * ROPES duels: one person against one person on where a Hyperliquid price ends.
 *
 * The maker says "HYPE ends ABOVE (or BELOW) $66.00 at 14:45 UTC", puts up their
 * stake and names the stake the other side must match (even money or any odds).
 * Anyone, or only the address the maker names, can take the other side until
 * `takeBy`. At expiry the duel settles on the SAME price the options book
 * settles on: the book's ISettlementOracle, which today is the keeper-posted
 * open of Hyperliquid's 1-minute candle (final 10 minutes after posting,
 * disputable by guardians) and, once Elysium's HyperCore read is live, a price
 * captured onchain.
 *
 * No market maker and no vault: every duel is fully funded by its two sides,
 * so there is nothing for anyone else to provide.
 *
 * RULES
 *   - ABOVE wins if price > strike, BELOW wins if price < strike. An exact tie
 *     refunds both stakes in full (no fee).
 *   - The winner receives both stakes minus `feeBps` of the pot.
 *   - `takeBy` must be at least MIN_GAP before expiry, so nobody can take a
 *     duel when the answer is already obvious.
 *   - An untaken duel can be cancelled by its maker at any time, and by anyone
 *     once `takeBy` has passed (the stake always goes back to the maker).
 *   - If the oracle has no final price VOID_AFTER past expiry, anyone can void
 *     the duel and both stakes are refunded in full.
 *   - Settlement and refunds pay the parties directly; anyone may call them.
 *
 * TRUST
 *   The owner can only change the fee (capped at MAX_FEE_BPS), the per-side
 *   stake cap, which underlyings are open for new duels, and pause NEW duels.
 *   Nothing the owner can do moves a stake anywhere but to its maker, its
 *   taker or (the fee) the fee recipient; settle, cancel and void work while
 *   paused. In production the owner is the same 48-hour timelock that owns the
 *   book.
 */
contract Duels {
    uint64 public constant MIN_GAP = 60; // takeBy at least 1 minute before expiry
    uint64 public constant MIN_LEAD = 120; // expiry at least 2 minutes after creation
    uint64 public constant MAX_LEAD = 7 days;
    uint64 public constant VOID_AFTER = 3 days;
    uint16 public constant MAX_FEE_BPS = 300; // 3%

    enum State {
        None,
        Open,
        Taken,
        Settled,
        Cancelled,
        Voided
    }

    struct Duel {
        address maker;
        uint64 expiry;
        uint64 takeBy;
        bool makerAbove;
        State state;
        address taker; // 0 until taken; if `only` is set, only that address may take
        address only;
        bytes32 underlying;
        uint128 strike; // 1e8
        uint128 settlePrice; // 1e8, set at settlement
        uint96 makerStake; // collateral units
        uint96 takerStake;
    }

    IERC20Duel public immutable usdc;
    ISettlementOracle public immutable oracle;

    address public owner;
    address public guardian;
    address public feeRecipient;
    uint16 public feeBps;
    uint96 public maxStake; // per side
    bool public paused;
    mapping(bytes32 => bool) public underlyingAllowed;

    Duel[] internal _duels;

    event DuelCreated(
        uint256 indexed id,
        address indexed maker,
        bytes32 indexed underlying,
        uint64 expiry,
        uint128 strike,
        bool makerAbove,
        uint96 makerStake,
        uint96 takerStake,
        uint64 takeBy,
        address only
    );
    event DuelTaken(uint256 indexed id, address indexed taker);
    event DuelSettled(uint256 indexed id, address indexed winner, uint128 price, uint256 payout, uint256 fee);
    event DuelCancelled(uint256 indexed id);
    event DuelVoided(uint256 indexed id);
    event OwnerSet(address owner);
    event GuardianSet(address guardian);
    event FeeSet(uint16 feeBps, address recipient);
    event MaxStakeSet(uint96 maxStake);
    event UnderlyingSet(bytes32 indexed underlying, bool allowed);
    event PausedSet(bool paused);

    error NotOwner();
    error NotGuardian();
    error Paused();
    error BadParam();
    error NotAllowed();
    error BadState();
    error TooLate();
    error TooEarly();
    error NotYours();
    error NotReady();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _usdc, address _oracle, address _feeRecipient, uint16 _feeBps, uint96 _maxStake) {
        if (_usdc == address(0) || _oracle == address(0) || _feeRecipient == address(0)) revert BadParam();
        if (_feeBps > MAX_FEE_BPS || _maxStake == 0) revert BadParam();
        usdc = IERC20Duel(_usdc);
        oracle = ISettlementOracle(_oracle);
        owner = msg.sender;
        guardian = msg.sender;
        feeRecipient = _feeRecipient;
        feeBps = _feeBps;
        maxStake = _maxStake;
        emit OwnerSet(msg.sender);
        emit GuardianSet(msg.sender);
        emit FeeSet(_feeBps, _feeRecipient);
        emit MaxStakeSet(_maxStake);
    }

    /* ---------------------------------------------------------------- duels */

    function create(
        bytes32 underlying,
        uint64 expiry,
        uint128 strike,
        bool makerAbove,
        uint96 makerStake,
        uint96 takerStake,
        uint64 takeBy,
        address only
    ) external returns (uint256 id) {
        if (paused) revert Paused();
        if (!underlyingAllowed[underlying]) revert NotAllowed();
        uint64 nowT = uint64(block.timestamp);
        // Expiries are whole minutes: each one is a Hyperliquid 1-minute candle open.
        if (expiry % 60 != 0 || expiry < nowT + MIN_LEAD || expiry > nowT + MAX_LEAD) revert BadParam();
        if (takeBy <= nowT || takeBy + MIN_GAP > expiry) revert BadParam();
        if (strike == 0) revert BadParam();
        if (makerStake == 0 || takerStake == 0 || makerStake > maxStake || takerStake > maxStake) revert BadParam();
        if (only == msg.sender) revert BadParam();

        id = _duels.length;
        _duels.push(
            Duel({
                maker: msg.sender,
                expiry: expiry,
                takeBy: takeBy,
                makerAbove: makerAbove,
                state: State.Open,
                taker: address(0),
                only: only,
                underlying: underlying,
                strike: strike,
                settlePrice: 0,
                makerStake: makerStake,
                takerStake: takerStake
            })
        );
        _pull(msg.sender, makerStake);
        emit DuelCreated(id, msg.sender, underlying, expiry, strike, makerAbove, makerStake, takerStake, takeBy, only);
    }

    function take(uint256 id) external {
        if (paused) revert Paused();
        Duel storage d = _get(id);
        if (d.state != State.Open) revert BadState();
        if (block.timestamp > d.takeBy) revert TooLate();
        if (msg.sender == d.maker) revert NotYours();
        if (d.only != address(0) && msg.sender != d.only) revert NotYours();
        d.taker = msg.sender;
        d.state = State.Taken;
        _pull(msg.sender, d.takerStake);
        emit DuelTaken(id, msg.sender);
    }

    /// Untaken duels: the maker any time, anyone once takeBy has passed. The stake goes back to the maker.
    function cancel(uint256 id) external {
        Duel storage d = _get(id);
        if (d.state != State.Open) revert BadState();
        if (msg.sender != d.maker && block.timestamp <= d.takeBy) revert NotYours();
        d.state = State.Cancelled;
        _push(d.maker, d.makerStake);
        emit DuelCancelled(id);
    }

    /// Pay the winner (or refund both on an exact tie) once the oracle's price is final. Anyone may call.
    function settle(uint256 id) external {
        Duel storage d = _get(id);
        if (d.state != State.Taken) revert BadState();
        (uint128 price, bool ready) = oracle.settlementPrice(d.underlying, d.expiry);
        if (!ready || price == 0) revert NotReady();
        d.state = State.Settled;
        d.settlePrice = price;

        if (price == d.strike) {
            _push(d.maker, d.makerStake);
            _push(d.taker, d.takerStake);
            emit DuelSettled(id, address(0), price, 0, 0);
            return;
        }
        bool aboveWon = price > d.strike;
        address winner = aboveWon == d.makerAbove ? d.maker : d.taker;
        uint256 pot = uint256(d.makerStake) + uint256(d.takerStake);
        uint256 fee = (pot * feeBps) / 10_000;
        if (fee > 0) _push(feeRecipient, fee);
        _push(winner, pot - fee);
        emit DuelSettled(id, winner, price, pot - fee, fee);
    }

    /// The oracle never produced a final price: refund both sides in full. Anyone may call.
    function voidDuel(uint256 id) external {
        Duel storage d = _get(id);
        if (d.state != State.Taken) revert BadState();
        if (block.timestamp < uint256(d.expiry) + VOID_AFTER) revert TooEarly();
        (, bool ready) = oracle.settlementPrice(d.underlying, d.expiry);
        if (ready) revert BadState();
        d.state = State.Voided;
        _push(d.maker, d.makerStake);
        _push(d.taker, d.takerStake);
        emit DuelVoided(id);
    }

    /* ---------------------------------------------------------------- views */

    function duelCount() external view returns (uint256) {
        return _duels.length;
    }

    function getDuel(uint256 id) external view returns (Duel memory) {
        return _get(id);
    }

    /* ---------------------------------------------------------------- admin */

    function setOwner(address next) external onlyOwner {
        if (next == address(0)) revert BadParam();
        owner = next;
        emit OwnerSet(next);
    }

    function setGuardian(address next) external onlyOwner {
        if (next == address(0)) revert BadParam();
        guardian = next;
        emit GuardianSet(next);
    }

    function setFee(uint16 bps, address recipient) external onlyOwner {
        if (bps > MAX_FEE_BPS || recipient == address(0)) revert BadParam();
        feeBps = bps;
        feeRecipient = recipient;
        emit FeeSet(bps, recipient);
    }

    function setMaxStake(uint96 amount) external onlyOwner {
        if (amount == 0) revert BadParam();
        maxStake = amount;
        emit MaxStakeSet(amount);
    }

    function setUnderlying(bytes32 underlying, bool allowed) external onlyOwner {
        if (underlying == bytes32(0)) revert BadParam();
        underlyingAllowed[underlying] = allowed;
        emit UnderlyingSet(underlying, allowed);
    }

    /// The guardian (or owner) can pause NEW duels at once; only the owner unpauses.
    function setPaused(bool p) external {
        if (p) {
            if (msg.sender != guardian && msg.sender != owner) revert NotGuardian();
        } else if (msg.sender != owner) {
            revert NotOwner();
        }
        paused = p;
        emit PausedSet(p);
    }

    /* ------------------------------------------------------------- internal */

    function _get(uint256 id) internal view returns (Duel storage d) {
        if (id >= _duels.length) revert BadParam();
        d = _duels[id];
    }

    function _pull(address from, uint256 amount) internal {
        if (!usdc.transferFrom(from, address(this), amount)) revert TransferFailed();
    }

    function _push(address to, uint256 amount) internal {
        if (!usdc.transfer(to, amount)) revert TransferFailed();
    }
}
