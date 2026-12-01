// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title  MockToken (mUSD)
 * @notice Simple ERC-20 test token used to demo token payments in the
 *         EscrowMarketplace. Anyone can mint on a test network.
 */
contract MockToken is ERC20 {
    constructor() ERC20("Mock USD", "mUSD") {
        _mint(msg.sender, 1_000_000 * 10 ** decimals());
    }

    /// @notice Mint test tokens to any address (testnet / Remix only).
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
