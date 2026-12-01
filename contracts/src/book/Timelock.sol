// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * The owner of the ROPES book and vaults on mainnet. Every owner action
 * (caps, fees, listings, vault limits, a new owner) is queued here in public
 * and can only run `delay` seconds later, so users see it coming and can leave
 * first. The admin is the team's multi-sig.
 *
 * Pausing does not wait: the book has a guardian who can pause at once. Only
 * unpausing goes through here.
 *
 * Compound-style queue / execute / cancel. An action expires GRACE after it
 * becomes executable. The delay itself can only change through the timelock.
 */
contract Timelock {
    uint256 public constant MIN_DELAY = 1 hours;
    uint256 public constant MAX_DELAY = 30 days;
    uint256 public constant GRACE = 14 days;

    address public admin;
    address public pendingAdmin;
    uint256 public delay;
    mapping(bytes32 => bool) public queued;

    event AdminSet(address admin);
    event PendingAdminSet(address pendingAdmin);
    event DelaySet(uint256 delay);
    event Queued(bytes32 indexed id, address indexed target, uint256 value, bytes data, uint256 eta);
    event Executed(bytes32 indexed id, address indexed target, uint256 value, bytes data, uint256 eta);
    event Cancelled(bytes32 indexed id);

    error NotAdmin();
    error NotSelf();
    error NotPendingAdmin();
    error BadParam();
    error EtaTooSoon();
    error NotQueued();
    error NotReady();
    error Stale();
    error CallFailed(bytes reason);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor(address _admin, uint256 _delay) {
        if (_admin == address(0) || _delay < MIN_DELAY || _delay > MAX_DELAY) revert BadParam();
        admin = _admin;
        delay = _delay;
        emit AdminSet(_admin);
        emit DelaySet(_delay);
    }

    receive() external payable {}

    function id(address target, uint256 value, bytes calldata data, uint256 eta) public pure returns (bytes32) {
        return keccak256(abi.encode(target, value, data, eta));
    }

    function queue(address target, uint256 value, bytes calldata data, uint256 eta)
        external
        onlyAdmin
        returns (bytes32 h)
    {
        if (eta < block.timestamp + delay) revert EtaTooSoon();
        h = id(target, value, data, eta);
        queued[h] = true;
        emit Queued(h, target, value, data, eta);
    }

    function cancel(address target, uint256 value, bytes calldata data, uint256 eta) external onlyAdmin {
        bytes32 h = id(target, value, data, eta);
        if (!queued[h]) revert NotQueued();
        queued[h] = false;
        emit Cancelled(h);
    }

    function execute(address target, uint256 value, bytes calldata data, uint256 eta)
        external
        payable
        onlyAdmin
        returns (bytes memory ret)
    {
        bytes32 h = id(target, value, data, eta);
        if (!queued[h]) revert NotQueued();
        if (block.timestamp < eta) revert NotReady();
        if (block.timestamp > eta + GRACE) revert Stale();
        queued[h] = false;
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
        emit Executed(h, target, value, data, eta);
    }

    /* ------------------------------------- changes to the timelock itself */

    /// Only through a queued call to itself.
    function setDelay(uint256 next) external {
        if (msg.sender != address(this)) revert NotSelf();
        if (next < MIN_DELAY || next > MAX_DELAY) revert BadParam();
        delay = next;
        emit DelaySet(next);
    }

    /// Only through a queued call to itself; the new admin must accept.
    function setPendingAdmin(address next) external {
        if (msg.sender != address(this)) revert NotSelf();
        pendingAdmin = next;
        emit PendingAdminSet(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        admin = pendingAdmin;
        pendingAdmin = address(0);
        emit AdminSet(admin);
    }
}
