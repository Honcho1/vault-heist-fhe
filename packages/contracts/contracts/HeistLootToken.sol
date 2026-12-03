// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, euint64 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
import { ERC7984 } from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

/**
 * @title HeistLootToken
 * @notice Confidential ERC-7984 reward token ("Confidential Heist Loot" / "cLOOT")
 *         minted to Vault Heist match winners by the authorized gameMinter contract.
 */
contract HeistLootToken is ERC7984, Ownable2Step, ZamaEthereumConfig {
    /// @notice Authorized game contract (e.g., VaultHeist) allowed to mint match rewards.
    address public gameMinter;

    /// @notice Emitted when the authorized game minter address is updated.
    event GameMinterUpdated(address indexed previousMinter, address indexed newMinter);

    /// @notice Thrown when a caller other than `gameMinter` attempts to mint rewards.
    error UnauthorizedMinter(address caller);

    /// @notice Thrown when attempting to configure the zero address as `gameMinter`.
    error InvalidGameMinter(address minter);

    modifier onlyGameMinter() {
        if (msg.sender != gameMinter) {
            revert UnauthorizedMinter(msg.sender);
        }
        _;
    }

    /**
     * @param initialOwner Owner address authorized to configure `gameMinter` and transfer ownership.
     */
    constructor(address initialOwner)
        ERC7984("Confidential Heist Loot", "cLOOT", "")
        Ownable(initialOwner)
    {}

    /**
     * @notice Sets the authorized `gameMinter` contract address.
     * @param newGameMinter Address of the VaultHeist game contract.
     */
    function setGameMinter(address newGameMinter) external onlyOwner {
        if (newGameMinter == address(0)) {
            revert InvalidGameMinter(address(0));
        }

        address previousMinter = gameMinter;
        gameMinter = newGameMinter;
        emit GameMinterUpdated(previousMinter, newGameMinter);
    }

    /**
     * @notice Wraps a plaintext reward amount into an encrypted `euint64` and mints confidentially to `to`.
     * @param to Recipient address.
     * @param amount Plaintext token reward amount (6 decimals by default per ERC-7984).
     * @return minted The encrypted minted amount handle.
     */
    function mintPlaintextReward(address to, uint64 amount) external onlyGameMinter returns (euint64 minted) {
        euint64 encryptedAmount = FHE.asEuint64(amount);
        FHE.allowThis(encryptedAmount);

        minted = _mint(to, encryptedAmount);
        FHE.allowTransient(minted, msg.sender);
    }

    /**
     * @notice Mints an already-encrypted `euint64` reward directly to `to`.
     * @dev Caller (`gameMinter`) must have ACL access to `encryptedAmount` and must grant this token contract
     *      access (via `FHE.allowTransient(encryptedAmount, address(token))` or `FHE.allow`) before calling.
     * @param to Recipient address.
     * @param encryptedAmount Encrypted token reward handle.
     * @return minted The encrypted minted amount handle.
     */
    function mintEncryptedReward(address to, euint64 encryptedAmount) external onlyGameMinter returns (euint64 minted) {
        if (!FHE.isAllowed(encryptedAmount, msg.sender)) {
            revert ERC7984UnauthorizedUseOfEncryptedAmount(encryptedAmount, msg.sender);
        }
        if (!FHE.isAllowed(encryptedAmount, address(this))) {
            revert ERC7984UnauthorizedUseOfEncryptedAmount(encryptedAmount, address(this));
        }

        FHE.allowThis(encryptedAmount);

        minted = _mint(to, encryptedAmount);
        FHE.allowTransient(minted, msg.sender);
    }
}
