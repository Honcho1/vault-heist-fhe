// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, ebool, euint8, euint16 } from "@fhevm/solidity/lib/FHE.sol";

/**
 * @title HeistMath
 * @notice Homomorphic validation, clamping, Smoke Bomb tracking, Shadow Bot move generation,
 *         and branchless vault resolution helpers for `VaultHeist`.
 * @dev Confidentiality & Gas Design:
 *      - All routines operate obliviously via `FHE.select` and `FHE.min` without branching on `ebool`.
 *      - Scalar overloads (`FHE.lt(cipher, plaintext)`, `FHE.eq(cipher, plaintext)`, etc.) are used
 *        instead of `FHE.asEuint*` trivial encryptions wherever supported by `FHE.sol`.
 *      - Bit-widths stay minimal (`ebool`, `euint8`, `euint16`); 32-bit and 64-bit types are never
 *        touched inside move validation or per-vault resolution loops.
 */
library HeistMath {
    uint8 internal constant MIN_VAULT_ID = 1;
    uint8 internal constant MAX_VAULT_ID = 3;

    uint8 internal constant SHADOW_BOT_VAULT_SPAN = 3;
    uint8 internal constant SHADOW_BOT_MIN_BID = 5;
    uint8 internal constant SHADOW_BOT_BID_SPAN = 36; // 5..40 fits in uint8
    uint8 internal constant SHADOW_BOT_SMOKE_THRESHOLD = 32; // 32 / 256 = 12.5%

    /**
     * @notice Clamps an encrypted vault choice into `{1, 2, 3}`, defaulting out-of-bounds values to `1`.
     * @dev Uses 8-bit scalar comparisons (`FHE.lt`, `FHE.gt`) against plaintext bounds to avoid trivial encryptions.
     * @param rawVault Encrypted raw target vault submitted by the player.
     * @return validVault Homomorphically clamped vault identifier in `[1, 3]`.
     */
    function clampTargetVault(euint8 rawVault) internal returns (euint8 validVault) {
        ebool tooLow = FHE.lt(rawVault, MIN_VAULT_ID);
        ebool tooHigh = FHE.gt(rawVault, MAX_VAULT_ID);
        ebool outOfBounds = FHE.or(tooLow, tooHigh);
        validVault = FHE.select(outOfBounds, FHE.asEuint8(MIN_VAULT_ID), rawVault);
    }

    /**
     * @notice Clamps an encrypted energy bid so it never exceeds the player's current encrypted energy.
     * @dev Uses the single native `FHE.min` gate instead of `FHE.le` + `FHE.select` to halve FHE gate cost.
     * @param rawBid Encrypted raw bid submitted by the player.
     * @param currentEnergy Player's current encrypted energy balance.
     * @return validBid `min(rawBid, currentEnergy)` computed obliviously in 16 bits.
     */
    function clampBidAmount(euint16 rawBid, euint16 currentEnergy) internal returns (euint16 validBid) {
        validBid = FHE.min(rawBid, currentEnergy);
    }

    /**
     * @notice Evaluates a one-time Smoke Bomb request against the player's encrypted `alreadyUsed` flag.
     * @dev Uses 8-bit scalar equality (`FHE.eq(rawSmoke, 1)`) and boolean logic so Smoke Bomb usage stays
     *      private to the player while preventing double-use across turns.
     * @param rawSmoke Encrypted smoke bomb request (`1` means request smoke bomb).
     * @param alreadyUsed Player's encrypted flag indicating whether they already spent their Smoke Bomb.
     * @return validSmoke Encrypted boolean true iff the player requested smoke (`== 1`) and had not used it yet.
     * @return updatedHasUsed Updated encrypted `hasUsedSmoke` flag (`alreadyUsed || validSmoke`).
     */
    function evaluateSmokeBomb(
        euint8 rawSmoke,
        ebool alreadyUsed
    ) internal returns (ebool validSmoke, ebool updatedHasUsed) {
        ebool wantsSmoke = FHE.eq(rawSmoke, 1);
        validSmoke = FHE.and(wantsSmoke, FHE.not(alreadyUsed));
        updatedHasUsed = FHE.or(alreadyUsed, validSmoke);
    }

    /**
     * @notice Generates a fully encrypted automated turn move for the Shadow Bot using on-chain FHE randomness.
     * @dev Computes both the vault ID (`1..3`) and raw bid (`5..40`) in 8-bit scalar FHE arithmetic before a
     *      single `FHE.asEuint16(rawBid8)` cast prior to `clampBidAmount`.
     * @param botEnergy Shadow Bot's current encrypted energy balance.
     * @param botHasUsedSmoke Shadow Bot's encrypted flag indicating whether it already spent its Smoke Bomb.
     * @return targetVault Encrypted target vault in `[1, 3]`.
     * @return validBid Encrypted bid in `[5, 40]` clamped to `botEnergy`.
     * @return validSmoke Encrypted Smoke Bomb trigger (~12.5% chance if unused).
     * @return updatedHasUsed Updated encrypted `hasUsedSmoke` flag for the Shadow Bot.
     */
    function generateShadowBotMove(
        euint16 botEnergy,
        ebool botHasUsedSmoke
    ) internal returns (euint8 targetVault, euint16 validBid, ebool validSmoke, ebool updatedHasUsed) {
        targetVault = FHE.add(FHE.rem(FHE.randEuint8(), SHADOW_BOT_VAULT_SPAN), MIN_VAULT_ID);

        euint8 rawBid8 = FHE.add(FHE.rem(FHE.randEuint8(), SHADOW_BOT_BID_SPAN), SHADOW_BOT_MIN_BID);
        validBid = clampBidAmount(FHE.asEuint16(rawBid8), botEnergy);

        validSmoke = FHE.and(
            FHE.lt(FHE.randEuint8(), SHADOW_BOT_SMOKE_THRESHOLD),
            FHE.not(botHasUsedSmoke)
        );
        updatedHasUsed = FHE.or(botHasUsedSmoke, validSmoke);
    }

    /**
     * @notice Evaluates whether a player uniquely wins a vault without smoke cancellation.
     * @dev Uses 8-bit scalar equality (`FHE.eq(maxBidTieCount, 1)`) for unique top-bid detection.
     * @param atVault True iff the player targeted this vault.
     * @param bidHere Player's bid at this vault (`validBid` if `atVault`, else `0`).
     * @param maxBid Highest bid among all visitors at this vault.
     * @param maxBidTieCount Count of visitors at this vault whose bid equals `maxBid`.
     * @param heistCancelledBySmoke True iff the vault was contested and at least one visitor used Smoke Bomb.
     * @return isVaultWinner True iff all four win conditions hold.
     */
    function computeIsVaultWinner(
        ebool atVault,
        euint16 bidHere,
        euint16 maxBid,
        euint8 maxBidTieCount,
        ebool heistCancelledBySmoke
    ) internal returns (ebool isVaultWinner) {
        ebool canWin = FHE.and(atVault, FHE.not(heistCancelledBySmoke));
        ebool uniqueTopBid = FHE.and(FHE.eq(bidHere, maxBid), FHE.eq(maxBidTieCount, 1));
        isVaultWinner = FHE.and(canWin, uniqueTopBid);
    }

    /**
     * @notice Computes the encrypted Energy deducted for a player at a single vault.
     * @dev Reuses the caller-hoisted `zero16` ciphertext handle to avoid redundant trivial `0` encryptions
     *      inside the inner `(vault x player)` resolution loop.
     * @param atVault True iff the player targeted this vault.
     * @param isContested True iff more than one player visited this vault.
     * @param heistCancelledBySmoke True iff the vault was contested and smoked.
     * @param isVaultWinner True iff the player uniquely won this vault.
     * @param bidHere Player's bid at this vault (`validBid` if `atVault`, else `0`).
     * @param zero16 Pre-allocated encrypted zero (`euint16(0)`) hoisted once per turn.
     * @return energyCost `0` if absent/smoked, full `bidHere` if winner or uncontested, or `bidHere >> 1` if contested loss/tie.
     */
    function computeEnergyCost(
        ebool atVault,
        ebool isContested,
        ebool heistCancelledBySmoke,
        ebool isVaultWinner,
        euint16 bidHere,
        euint16 zero16
    ) internal returns (euint16 energyCost) {
        ebool payZero = FHE.or(FHE.not(atVault), heistCancelledBySmoke);
        ebool payFull = FHE.or(isVaultWinner, FHE.not(isContested));
        euint16 activeCost = FHE.select(payFull, bidHere, FHE.shr(bidHere, 1));
        energyCost = FHE.select(payZero, zero16, activeCost);
    }
}
