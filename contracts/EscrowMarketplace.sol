// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title  SafeTrade Escrow Marketplace
 * @author Md Alamgir
 * @notice A peer-to-peer marketplace where a buyer's payment (ETH or an
 *         ERC-20 token) is locked in escrow until the buyer confirms the
 *         item was delivered. Disputes are settled by a trusted arbiter role.
 * @dev    Uses OpenZeppelin AccessControl (roles), ReentrancyGuard,
 *         Pausable and SafeERC20. Funds are paid out with the
 *         "pull payment" pattern: the contract credits a balance and
 *         each party withdraws it, so one failing receiver can never
 *         block another party's payout.
 */

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract EscrowMarketplace is AccessControl, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------------
    // Roles
    // ---------------------------------------------------------------------

    /// @notice Role allowed to settle disputes between buyers and sellers.
    bytes32 public constant ARBITER_ROLE = keccak256("ARBITER_ROLE");

    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    /// @notice Lifecycle of a single deal.
    enum State {
        Listed,     // 0 - seller posted the item, no buyer yet
        Funded,     // 1 - buyer paid; funds locked in escrow
        Shipped,    // 2 - seller marked the item as shipped
        Completed,  // 3 - buyer confirmed delivery; seller paid
        Disputed,   // 4 - buyer or seller opened a dispute
        Refunded,   // 5 - buyer refunded (timeout or arbiter decision)
        Cancelled   // 6 - seller withdrew the listing before it was sold
    }

    /// @notice All data stored for one listing / deal.
    struct Deal {
        uint256 id;           // unique deal number
        address seller;       // who listed the item and is paid on success
        address buyer;        // who paid (address(0) until purchased)
        address token;        // payment token; address(0) means native ETH
        uint256 price;        // price in wei (ETH) or token base units
        uint256 shipDeadline; // timestamp by which seller must ship
        State state;          // current lifecycle state
        string title;         // short description of the item
    }

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    /// @notice Deal id => deal data. Ids start at 1.
    mapping(uint256 => Deal) public deals;

    /// @notice Number of deals created so far (also the latest id).
    uint256 public dealCount;

    /// @notice Platform fee in basis points (100 = 1%). Taken on completed sales.
    uint256 public feeBps = 100;

    /// @notice Hard upper limit for the fee so the admin can never set an abusive fee (5%).
    uint256 public constant MAX_FEE_BPS = 500;

    /// @notice Seconds the seller has to ship after the buyer pays.
    uint256 public shippingWindow = 7 days;

    /// @notice Withdrawable balance: user => token (address(0) = ETH) => amount.
    mapping(address => mapping(address => uint256)) public pendingWithdrawals;

    /// @notice Platform fees collected and not yet withdrawn: token => amount.
    mapping(address => uint256) public collectedFees;

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------

    event ItemListed(uint256 indexed dealId, address indexed seller, address token, uint256 price, string title);
    event ItemPurchased(uint256 indexed dealId, address indexed buyer, uint256 amount);
    event ItemShipped(uint256 indexed dealId, uint256 timestamp);
    event DeliveryConfirmed(uint256 indexed dealId, uint256 sellerAmount, uint256 fee);
    event DisputeRaised(uint256 indexed dealId, address indexed raisedBy, string reason);
    event DisputeResolved(uint256 indexed dealId, address indexed arbiter, bool refundedBuyer);
    event BuyerRefunded(uint256 indexed dealId, address indexed buyer, uint256 amount);
    event ListingCancelled(uint256 indexed dealId);
    event Withdrawal(address indexed account, address indexed token, uint256 amount);
    event FeeUpdated(uint256 oldFeeBps, uint256 newFeeBps);
    event FeesWithdrawn(address indexed to, address indexed token, uint256 amount);

    // ---------------------------------------------------------------------
    // Custom errors (used with `revert`)
    // ---------------------------------------------------------------------

    error DealNotFound(uint256 dealId);
    error InvalidState(uint256 dealId, State current);
    error NotSeller(uint256 dealId);
    error NotBuyer(uint256 dealId);
    error NotParticipant(uint256 dealId);
    error WrongPaymentAmount(uint256 expected, uint256 sent);
    error NothingToWithdraw();
    error EthTransferFailed();
    error DirectPaymentNotAllowed();

    // ---------------------------------------------------------------------
    // Modifiers
    // ---------------------------------------------------------------------

    /// @dev Reverts if the deal id has never been created.
    modifier dealExists(uint256 dealId) {
        if (dealId == 0 || dealId > dealCount) revert DealNotFound(dealId);
        _;
    }

    /// @dev Reverts unless the deal is currently in `expected` state.
    modifier inState(uint256 dealId, State expected) {
        if (deals[dealId].state != expected) revert InvalidState(dealId, deals[dealId].state);
        _;
    }

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    /// @param arbiter First account trusted to resolve disputes.
    constructor(address arbiter) {
        require(arbiter != address(0), "Arbiter cannot be zero address");
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender); // deployer is the admin/owner
        _grantRole(ARBITER_ROLE, arbiter);
    }

    // ---------------------------------------------------------------------
    // Seller functions
    // ---------------------------------------------------------------------

    /**
     * @notice List an item for sale.
     * @param title Short description of the item.
     * @param price Price in wei (ETH) or token base units.
     * @param token ERC-20 token address, or address(0) to be paid in ETH.
     * @return dealId The id of the new listing.
     */
    function createListing(string calldata title, uint256 price, address token)
        external
        whenNotPaused
        returns (uint256 dealId)
    {
        require(price > 0, "Price must be greater than zero");
        require(bytes(title).length > 0 && bytes(title).length <= 100, "Title must be 1-100 characters");

        dealId = ++dealCount;
        Deal storage d = deals[dealId];
        d.id = dealId;
        d.seller = msg.sender;
        d.token = token;
        d.price = price;
        d.state = State.Listed;
        d.title = title;

        emit ItemListed(dealId, msg.sender, token, price, title);
    }

    /// @notice Seller removes an unsold listing.
    function cancelListing(uint256 dealId) external dealExists(dealId) inState(dealId, State.Listed) {
        if (msg.sender != deals[dealId].seller) revert NotSeller(dealId);
        deals[dealId].state = State.Cancelled;
        emit ListingCancelled(dealId);
    }

    /// @notice Seller confirms the item has been sent to the buyer.
    function markShipped(uint256 dealId) external dealExists(dealId) inState(dealId, State.Funded) {
        if (msg.sender != deals[dealId].seller) revert NotSeller(dealId);
        deals[dealId].state = State.Shipped;
        emit ItemShipped(dealId, block.timestamp);
    }

    // ---------------------------------------------------------------------
    // Buyer functions
    // ---------------------------------------------------------------------

    /**
     * @notice Buy an ETH-priced item. The exact price must be sent with the call;
     *         the ETH stays locked in this contract until the deal ends.
     */
    function purchaseWithETH(uint256 dealId)
        external
        payable
        whenNotPaused
        dealExists(dealId)
        inState(dealId, State.Listed)
    {
        Deal storage d = deals[dealId];
        require(d.token == address(0), "Item is priced in a token");
        require(msg.sender != d.seller, "Seller cannot buy own item");
        if (msg.value != d.price) revert WrongPaymentAmount(d.price, msg.value);

        _markFunded(d);
        emit ItemPurchased(dealId, msg.sender, msg.value);
    }

    /**
     * @notice Buy a token-priced item. The buyer must first call
     *         `approve(escrowAddress, price)` on the ERC-20 token.
     */
    function purchaseWithToken(uint256 dealId)
        external
        nonReentrant
        whenNotPaused
        dealExists(dealId)
        inState(dealId, State.Listed)
    {
        Deal storage d = deals[dealId];
        require(d.token != address(0), "Item is priced in ETH");
        require(msg.sender != d.seller, "Seller cannot buy own item");

        _markFunded(d);
        IERC20(d.token).safeTransferFrom(msg.sender, address(this), d.price);
        emit ItemPurchased(dealId, msg.sender, d.price);
    }

    /**
     * @notice Buyer confirms delivery. The seller is credited the price minus
     *         the platform fee and can then call `withdraw`.
     */
    function confirmDelivery(uint256 dealId) external dealExists(dealId) inState(dealId, State.Shipped) {
        Deal storage d = deals[dealId];
        if (msg.sender != d.buyer) revert NotBuyer(dealId);

        d.state = State.Completed;
        uint256 fee = (d.price * feeBps) / 10_000;
        uint256 sellerAmount = d.price - fee;

        collectedFees[d.token] += fee;
        pendingWithdrawals[d.seller][d.token] += sellerAmount;

        emit DeliveryConfirmed(dealId, sellerAmount, fee);
    }

    /**
     * @notice Buyer reclaims the payment if the seller did not ship before the
     *         shipping deadline.
     */
    function refundAfterTimeout(uint256 dealId) external dealExists(dealId) inState(dealId, State.Funded) {
        Deal storage d = deals[dealId];
        if (msg.sender != d.buyer) revert NotBuyer(dealId);
        require(block.timestamp > d.shipDeadline, "Shipping deadline not reached");

        _refundBuyer(d);
    }

    // ---------------------------------------------------------------------
    // Disputes
    // ---------------------------------------------------------------------

    /// @notice Buyer or seller freezes the deal and asks the arbiter to decide.
    function raiseDispute(uint256 dealId, string calldata reason) external dealExists(dealId) {
        Deal storage d = deals[dealId];
        if (msg.sender != d.buyer && msg.sender != d.seller) revert NotParticipant(dealId);
        require(d.state == State.Funded || d.state == State.Shipped, "Deal cannot be disputed now");

        d.state = State.Disputed;
        emit DisputeRaised(dealId, msg.sender, reason);
    }

    /**
     * @notice Arbiter settles a dispute.
     * @param refundBuyer true = full refund to buyer; false = pay seller (minus fee).
     */
    function resolveDispute(uint256 dealId, bool refundBuyer)
        external
        onlyRole(ARBITER_ROLE)
        dealExists(dealId)
        inState(dealId, State.Disputed)
    {
        Deal storage d = deals[dealId];
        if (refundBuyer) {
            _refundBuyer(d);
        } else {
            d.state = State.Completed;
            uint256 fee = (d.price * feeBps) / 10_000;
            collectedFees[d.token] += fee;
            pendingWithdrawals[d.seller][d.token] += d.price - fee;
            emit DeliveryConfirmed(dealId, d.price - fee, fee);
        }
        emit DisputeResolved(dealId, msg.sender, refundBuyer);
    }

    // ---------------------------------------------------------------------
    // Withdrawals (pull payments)
    // ---------------------------------------------------------------------

    /**
     * @notice Withdraw everything you are owed in one currency.
     * @param token address(0) for ETH, otherwise the ERC-20 token address.
     */
    function withdraw(address token) external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender][token];
        if (amount == 0) revert NothingToWithdraw();

        pendingWithdrawals[msg.sender][token] = 0; // effects before interaction
        _payout(payable(msg.sender), token, amount);
        emit Withdrawal(msg.sender, token, amount);
    }

    // ---------------------------------------------------------------------
    // Admin-only functions
    // ---------------------------------------------------------------------

    /// @notice Change the platform fee (max 5%).
    function setFee(uint256 newFeeBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(newFeeBps <= MAX_FEE_BPS, "Fee above maximum");
        emit FeeUpdated(feeBps, newFeeBps);
        feeBps = newFeeBps;
    }

    /// @notice Change how long sellers have to ship (1 to 30 days).
    function setShippingWindow(uint256 newWindow) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(newWindow >= 1 days && newWindow <= 30 days, "Window must be 1-30 days");
        shippingWindow = newWindow;
    }

    /// @notice Send collected platform fees to a treasury address.
    function withdrawFees(address token, address payable to)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        require(to != address(0), "Invalid recipient");
        uint256 amount = collectedFees[token];
        if (amount == 0) revert NothingToWithdraw();

        collectedFees[token] = 0;
        _payout(to, token, amount);
        emit FeesWithdrawn(to, token, amount);
    }

    /// @notice Emergency stop: blocks new listings and purchases.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /// @notice Resume normal operation.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ---------------------------------------------------------------------
    // View helpers (used by the front end)
    // ---------------------------------------------------------------------

    /// @notice Return a full deal record.
    function getDeal(uint256 dealId) external view dealExists(dealId) returns (Deal memory) {
        return deals[dealId];
    }

    /// @notice ETH currently held by the contract (escrowed + owed + fees).
    function contractEthBalance() external view returns (uint256) {
        return address(this).balance;
    }

    // ---------------------------------------------------------------------
    // Receiving ETH
    // ---------------------------------------------------------------------

    /// @dev Plain ETH transfers are rejected so no funds get stuck without a deal.
    receive() external payable {
        revert DirectPaymentNotAllowed();
    }

    // ---------------------------------------------------------------------
    // Internal helpers
    // ---------------------------------------------------------------------

    /// @dev Record the buyer and start the shipping clock.
    function _markFunded(Deal storage d) private {
        d.buyer = msg.sender;
        d.state = State.Funded;
        d.shipDeadline = block.timestamp + shippingWindow;
    }

    /// @dev Credit the full price back to the buyer.
    function _refundBuyer(Deal storage d) private {
        d.state = State.Refunded;
        pendingWithdrawals[d.buyer][d.token] += d.price;
        emit BuyerRefunded(d.id, d.buyer, d.price);
    }

    /// @dev Send ETH with `call` or tokens with SafeERC20.
    function _payout(address payable to, address token, uint256 amount) private {
        if (token == address(0)) {
            (bool ok, ) = to.call{value: amount}("");
            if (!ok) revert EthTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}
