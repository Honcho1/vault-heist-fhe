// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, euint64, externalEuint64 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
import { HeistLootToken } from "../HeistLootToken.sol";

/**
 * @title MockGameMinter
 * @notice Test helper mimicking the VaultHeist game contract calling HeistLootToken
 *         with both plaintext-wrapped and encrypted FHE reward payouts.
 */
contract MockGameMinter is ZamaEthereumConfig {
    HeistLootToken public immutable lootToken;

    constructor(address lootTokenAddress) {
        lootToken = HeistLootToken(lootTokenAddress);
    }

    function rewardPlaintext(address to, uint64 amount) external returns (euint64) {
        return lootToken.mintPlaintextReward(to, amount);
    }

    function rewardEncryptedFromExternal(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowThis(amount);
        FHE.allowTransient(amount, address(lootToken));
        return lootToken.mintEncryptedReward(to, amount);
    }

    function rewardComputedEncrypted(address to, uint64 baseAmount, uint64 bonusAmount) external returns (euint64) {
        euint64 total = FHE.add(FHE.asEuint64(baseAmount), FHE.asEuint64(bonusAmount));
        FHE.allowThis(total);
        FHE.allowTransient(total, address(lootToken));
        return lootToken.mintEncryptedReward(to, total);
    }

    function rewardEncryptedWithoutTokenAllow(address to, uint64 amount) external returns (euint64) {
        euint64 secretAmount = FHE.asEuint64(amount);
        FHE.allowThis(secretAmount);
        // Intentionally omit FHE.allowTransient(secretAmount, address(lootToken))
        return lootToken.mintEncryptedReward(to, secretAmount);
    }
}
