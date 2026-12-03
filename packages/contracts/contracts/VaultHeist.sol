// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {
    FHE,
    ebool,
    euint8,
    euint16,
    euint32,
    externalEuint8,
    externalEuint16
} from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
import { HeistLootToken } from "./HeistLootToken.sol";
import { HeistMath } from "./libraries/HeistMath.sol";

/**
 * @title VaultHeist
 * @notice Vault Heist FHEVM game contract:
 *         Match state structures, multiplayer lobby, ephemeral session key delegation,
 *         solo Shadow Bot initialization, pre-seeded public/mystery vaults, Scanner gadget,
 *         packed encrypted move submission, homomorphic clamping, Smoke Bomb tracking, and Shadow Bot moves.
 */
contract VaultHeist is ZamaEthereumConfig {
    /// @notice Confidential cLOOT token rewarded to match winners.
    HeistLootToken public immutable lootToken;

    /// @notice Total turns per match (1 through 5).
    uint8 public constant MAX_TURNS = 5;

    /// @notice Starting encrypted energy allocated to each player on match start.
    uint16 public constant STARTING_ENERGY = 100;

    /// @notice Minimum and maximum player counts for multiplayer matches.
    uint8 public constant MIN_PLAYERS = 2;
    uint8 public constant MAX_PLAYERS = 4;

    /// @notice Sentinel opponent address used in Solo vs. Shadow Bot matches.
    address public constant SHADOW_BOT_ADDRESS = address(0x000000000000000000000000000000000000B071);

    /// @notice Per-turn timeout safety window.
    uint256 public constant TURN_TIMEOUT = 120 seconds;

    /// @notice Deterministic public vault ranges (Vault 1: 30..49, Vault 2: 50..75).
    uint16 public constant PUBLIC_VAULT_1_MIN = 30;
    uint16 public constant PUBLIC_VAULT_1_SPAN = 20;
    uint16 public constant PUBLIC_VAULT_2_MIN = 50;
    uint16 public constant PUBLIC_VAULT_2_SPAN = 26;

    /// @notice Encrypted Mystery Vault range (20..109 Gold).
    uint16 public constant MYSTERY_VAULT_MIN = 20;
    uint16 public constant MYSTERY_VAULT_SPAN = 90;

    enum MatchStatus {
        Waiting,
        Active,
        Finished
    }

    struct Match {
        uint256 id;
        address creator;
        uint8 currentTurn;
        MatchStatus status;
        bool vsShadowBot;
        uint256 turnDeadline;
        address[] players;
    }

    struct PlayerState {
        euint16 encryptedEnergy;
        euint32 encryptedLoot;
        bool scannerUsed;
        bool smokeBombUsed;
        bool joined;
    }

    struct TurnVaults {
        uint16[2] publicVaults;
        euint16 mysteryVault;
    }

    struct EncryptedMove {
        euint8 targetVault;
        euint16 validBid;
        ebool validSmoke;
    }

    /// @notice Auto-incrementing match ID counter (1-indexed so id == 0 means non-existent).
    uint256 public nextMatchId = 1;

    /// @notice Match metadata indexed by matchId.
    mapping(uint256 => Match) internal _matches;

    /// @notice Per-match, per-player encrypted state and gadget usage flags.
    mapping(uint256 => mapping(address => PlayerState)) internal _playerStates;

    /// @notice Per-match, per-player encrypted Smoke Bomb consumption flag (hides usage from rivals).
    mapping(uint256 => mapping(address => ebool)) public hasUsedSmoke;

    /// @notice Per-match, per-turn (1..MAX_TURNS) public and encrypted mystery vaults.
    mapping(uint256 => mapping(uint8 => TurnVaults)) internal _turnVaults;

    /// @notice Per-match, per-turn, per-player encrypted moves.
    mapping(uint256 => mapping(uint8 => mapping(address => EncryptedMove))) internal _turnMoves;

    /// @notice Tracks whether a player has submitted their move for a given match turn.
    mapping(uint256 => mapping(uint8 => mapping(address => bool))) public hasSubmitted;

    /// @notice Ephemeral session signer delegated by a player wallet.
    mapping(address => address) public sessionKeyOf;

    /// @notice Reverse lookup from ephemeral session signer back to the player wallet.
    mapping(address => address) public playerOfSessionKey;

    event SessionKeyUpdated(address indexed player, address indexed previousSessionKey, address indexed newSessionKey);
    event MatchCreated(uint256 indexed matchId, address indexed creator, bool vsShadowBot);
    event PlayerJoined(uint256 indexed matchId, address indexed player);
    event MatchStarted(uint256 indexed matchId, uint8 currentTurn, uint256 turnDeadline, uint256 playerCount);
    event ScannerActivated(uint256 indexed matchId, address indexed player, uint8 turn);
    event MoveSubmitted(uint256 indexed matchId, uint8 indexed turn, address indexed player);
    event TurnResolved(uint256 indexed matchId, uint8 indexed turn);

    error InvalidLootToken();
    error InvalidSessionKey(address signer);
    error SessionKeyAlreadyAssigned(address signer);
    error MatchNotFound(uint256 matchId);
    error MatchNotWaiting(uint256 matchId, MatchStatus currentStatus);
    error MatchNotActive(uint256 matchId, MatchStatus currentStatus);
    error MatchIsSolo(uint256 matchId);
    error MatchFull(uint256 matchId);
    error AlreadyJoined(uint256 matchId, address player);
    error NotEnoughPlayers(uint256 matchId, uint256 currentCount);
    error UnauthorizedCaller(uint256 matchId, address caller);
    error NotMatchPlayer(uint256 matchId, address caller);
    error ScannerAlreadyUsed(uint256 matchId, address player);
    error MoveAlreadySubmitted(uint256 matchId, uint8 turn, address player);
    error InvalidTurn(uint8 turn);
    error ShadowBotNotAllowed();

    /**
     * @param lootTokenAddress Address of the deployed `HeistLootToken` ERC-7984 contract.
     */
    constructor(address lootTokenAddress) {
        if (lootTokenAddress == address(0)) {
            revert InvalidLootToken();
        }
        lootToken = HeistLootToken(lootTokenAddress);
    }

    /**
     * @notice Registers, rotates, or revokes (`address(0)`) an ephemeral session key for `msg.sender`.
     * @param signer Ephemeral signer address allowed to submit gameplay transactions without wallet popups.
     */
    function setSessionKey(address signer) external {
        if (msg.sender == SHADOW_BOT_ADDRESS) {
            revert ShadowBotNotAllowed();
        }
        _setSessionKey(msg.sender, signer);
    }

    /**
     * @notice Creates a new Solo (vs. Shadow Bot) or Multiplayer match.
     * @param vsShadowBot True to immediately initialize a 2-slot match against `SHADOW_BOT_ADDRESS`.
     * @param sessionKey Optional ephemeral session signer to register for `msg.sender` (pass `address(0)` to skip).
     * @return matchId Newly created match identifier.
     */
    function createMatch(bool vsShadowBot, address sessionKey) external returns (uint256 matchId) {
        if (msg.sender == SHADOW_BOT_ADDRESS) {
            revert ShadowBotNotAllowed();
        }
        if (sessionKey != address(0)) {
            _setSessionKey(msg.sender, sessionKey);
        }

        matchId = nextMatchId++;
        Match storage m = _matches[matchId];
        m.id = matchId;
        m.creator = msg.sender;
        m.currentTurn = 0;
        m.status = MatchStatus.Waiting;
        m.vsShadowBot = vsShadowBot;

        m.players.push(msg.sender);
        _playerStates[matchId][msg.sender].joined = true;

        emit MatchCreated(matchId, msg.sender, vsShadowBot);
        emit PlayerJoined(matchId, msg.sender);

        if (vsShadowBot) {
            m.players.push(SHADOW_BOT_ADDRESS);
            _playerStates[matchId][SHADOW_BOT_ADDRESS].joined = true;
            emit PlayerJoined(matchId, SHADOW_BOT_ADDRESS);

            _startMatch(matchId);
        }
    }

    /**
     * @notice Joins an open multiplayer match and auto-starts when `MAX_PLAYERS` is reached.
     * @param matchId Identifier of the waiting multiplayer match.
     * @param sessionKey Optional ephemeral session signer to register for `msg.sender` (pass `address(0)` to skip).
     */
    function joinMatch(uint256 matchId, address sessionKey) external {
        if (msg.sender == SHADOW_BOT_ADDRESS) {
            revert ShadowBotNotAllowed();
        }

        Match storage m = _getExistingMatch(matchId);
        if (m.status != MatchStatus.Waiting) {
            revert MatchNotWaiting(matchId, m.status);
        }
        if (m.vsShadowBot) {
            revert MatchIsSolo(matchId);
        }
        if (_playerStates[matchId][msg.sender].joined) {
            revert AlreadyJoined(matchId, msg.sender);
        }
        if (m.players.length >= MAX_PLAYERS) {
            revert MatchFull(matchId);
        }

        if (sessionKey != address(0)) {
            _setSessionKey(msg.sender, sessionKey);
        }

        m.players.push(msg.sender);
        _playerStates[matchId][msg.sender].joined = true;

        emit PlayerJoined(matchId, msg.sender);

        if (m.players.length == MAX_PLAYERS) {
            _startMatch(matchId);
        }
    }

    /**
     * @notice Starts a waiting multiplayer match once at least `MIN_PLAYERS` have joined.
     * @dev Callable by the match creator or the creator's delegated session key.
     * @param matchId Identifier of the waiting multiplayer match.
     */
    function startMultiplayerMatch(uint256 matchId) external {
        Match storage m = _getExistingMatch(matchId);
        if (m.status != MatchStatus.Waiting) {
            revert MatchNotWaiting(matchId, m.status);
        }
        if (m.vsShadowBot) {
            revert MatchIsSolo(matchId);
        }
        if (!_isAuthorizedFor(m.creator, msg.sender)) {
            revert UnauthorizedCaller(matchId, msg.sender);
        }
        if (m.players.length < MIN_PLAYERS) {
            revert NotEnoughPlayers(matchId, m.players.length);
        }

        _startMatch(matchId);
    }

    /**
     * @notice Activates the one-time Scanner gadget for the calling player (or their session key) in the current turn,
     *         granting them ACL decryption access to the live turn's encrypted Mystery Vault.
     * @param matchId Identifier of the active match.
     */
    function activateScanner(uint256 matchId) external {
        Match storage m = _getExistingMatch(matchId);
        if (m.status != MatchStatus.Active) {
            revert MatchNotActive(matchId, m.status);
        }

        address player = _resolvePlayer(matchId, msg.sender);
        PlayerState storage ps = _playerStates[matchId][player];
        if (ps.scannerUsed) {
            revert ScannerAlreadyUsed(matchId, player);
        }

        ps.scannerUsed = true;

        uint8 turn = m.currentTurn;
        FHE.allow(_turnVaults[matchId][turn].mysteryVault, player);

        emit ScannerActivated(matchId, player, turn);
    }

    /**
     * @notice Submits a packed encrypted turn move (`targetVault`, `bidAmount`, `useSmokeBomb`) for `player`.
     * @dev Callable by `player` directly or by `sessionKeyOf[player]` without wallet popups.
     *      All input validation is performed homomorphically without reverting on encrypted values.
     *      In Solo mode (`vsShadowBot == true`), automatically generates the Shadow Bot's encrypted move.
     *      When all players have submitted for `currentTurn`, invokes `_resolveTurn(matchId)` atomically.
     * @param matchId Identifier of the active match.
     * @param player Registered participant address whose move is being submitted.
     * @param extTargetVault External encrypted target vault (`1`, `2`, or `3`; out-of-bounds clamped to `1`).
     * @param extBidAmount External encrypted energy bid (clamped to `encryptedEnergy[player]`).
     * @param extUseSmokeBomb External encrypted Smoke Bomb flag (`1` to request one-time Smoke Bomb).
     * @param inputProof Packed ZKPoK input proof covering all three external handles (bound to `msg.sender`).
     */
    function submitMove(
        uint256 matchId,
        address player,
        externalEuint8 extTargetVault,
        externalEuint16 extBidAmount,
        externalEuint8 extUseSmokeBomb,
        bytes calldata inputProof
    ) external {
        uint8 turn = _validateMoveSubmission(matchId, player);

        EncryptedMove storage mv = _turnMoves[matchId][turn][player];
        {
            euint8 validVault = HeistMath.clampTargetVault(FHE.fromExternal(extTargetVault, inputProof));
            FHE.allowThis(validVault);
            FHE.allow(validVault, player);
            mv.targetVault = validVault;
        }
        {
            euint16 validBid = HeistMath.clampBidAmount(
                FHE.fromExternal(extBidAmount, inputProof),
                _playerStates[matchId][player].encryptedEnergy
            );
            FHE.allowThis(validBid);
            FHE.allow(validBid, player);
            mv.validBid = validBid;
        }
        {
            (ebool validSmoke, ebool updatedHasUsedSmoke) = HeistMath.evaluateSmokeBomb(
                FHE.fromExternal(extUseSmokeBomb, inputProof),
                hasUsedSmoke[matchId][player]
            );
            hasUsedSmoke[matchId][player] = updatedHasUsedSmoke;
            FHE.allowThis(updatedHasUsedSmoke);
            FHE.allow(updatedHasUsedSmoke, player);

            FHE.allowThis(validSmoke);
            FHE.allow(validSmoke, player);
            mv.validSmoke = validSmoke;
        }

        hasSubmitted[matchId][turn][player] = true;
        emit MoveSubmitted(matchId, turn, player);

        if (_matches[matchId].vsShadowBot && !hasSubmitted[matchId][turn][SHADOW_BOT_ADDRESS]) {
            _submitShadowBotMove(matchId, turn);
        }

        if (_allPlayersSubmitted(matchId, turn)) {
            _resolveTurn(matchId);
        }
    }

    /**
     * @notice Returns core match metadata and participant list.
     */
    function getMatch(
        uint256 matchId
    )
        external
        view
        returns (
            uint256 id,
            address creator,
            uint8 currentTurn,
            MatchStatus status,
            bool vsShadowBot,
            uint256 turnDeadline,
            address[] memory players
        )
    {
        Match storage m = _getExistingMatch(matchId);
        return (m.id, m.creator, m.currentTurn, m.status, m.vsShadowBot, m.turnDeadline, m.players);
    }

    /**
     * @notice Returns a player's encrypted energy/loot handles and gadget/join status for a match.
     */
    function getPlayerState(
        uint256 matchId,
        address player
    )
        external
        view
        returns (euint16 encryptedEnergy, euint32 encryptedLoot, bool scannerUsed, bool smokeBombUsed, bool joined)
    {
        _getExistingMatch(matchId);
        PlayerState storage ps = _playerStates[matchId][player];
        return (ps.encryptedEnergy, ps.encryptedLoot, ps.scannerUsed, ps.smokeBombUsed, ps.joined);
    }

    /**
     * @notice Returns the public vault payouts and encrypted Mystery Vault handle for a given turn (1..5).
     */
    function getTurnVaults(
        uint256 matchId,
        uint8 turn
    ) external view returns (uint16[2] memory publicVaults, euint16 mysteryVault) {
        _getExistingMatch(matchId);
        if (turn == 0 || turn > MAX_TURNS) {
            revert InvalidTurn(turn);
        }
        TurnVaults storage tv = _turnVaults[matchId][turn];
        return (tv.publicVaults, tv.mysteryVault);
    }

    /**
     * @notice Returns a player's stored encrypted move handles for a given turn (1..5).
     */
    function getTurnMove(
        uint256 matchId,
        uint8 turn,
        address player
    ) external view returns (euint8 targetVault, euint16 validBid, ebool validSmoke) {
        _getExistingMatch(matchId);
        if (turn == 0 || turn > MAX_TURNS) {
            revert InvalidTurn(turn);
        }
        EncryptedMove storage mv = _turnMoves[matchId][turn][player];
        return (mv.targetVault, mv.validBid, mv.validSmoke);
    }

    /**
     * @notice Returns true if `signer` is `player` or `player`'s currently registered session key.
     */
    function isAuthorizedSigner(address player, address signer) external view returns (bool) {
        return _isAuthorizedFor(player, signer);
    }

    /**
     * @notice Returns true if `player` has joined `matchId`.
     */
    function isPlayerInMatch(uint256 matchId, address player) external view returns (bool) {
        if (_matches[matchId].id == 0) {
            return false;
        }
        return _playerStates[matchId][player].joined;
    }

    function _getExistingMatch(uint256 matchId) internal view returns (Match storage m) {
        m = _matches[matchId];
        if (m.id == 0) {
            revert MatchNotFound(matchId);
        }
    }

    function _isAuthorizedFor(address player, address signer) internal view returns (bool) {
        if (player == address(0) || player == SHADOW_BOT_ADDRESS) {
            return false;
        }
        return signer == player || (signer != address(0) && sessionKeyOf[player] == signer);
    }

    function _resolvePlayer(uint256 matchId, address caller) internal view returns (address player) {
        if (caller != SHADOW_BOT_ADDRESS && _playerStates[matchId][caller].joined) {
            return caller;
        }
        address delegated = playerOfSessionKey[caller];
        if (delegated != address(0) && delegated != SHADOW_BOT_ADDRESS && _playerStates[matchId][delegated].joined) {
            return delegated;
        }
        revert NotMatchPlayer(matchId, caller);
    }

    function _setSessionKey(address player, address signer) internal {
        if (signer == player || signer == SHADOW_BOT_ADDRESS) {
            revert InvalidSessionKey(signer);
        }
        if (signer != address(0)) {
            address existingOwner = playerOfSessionKey[signer];
            if (existingOwner != address(0) && existingOwner != player) {
                revert SessionKeyAlreadyAssigned(signer);
            }
        }

        address previous = sessionKeyOf[player];
        if (previous == signer) {
            return;
        }

        if (previous != address(0)) {
            delete playerOfSessionKey[previous];
        }

        sessionKeyOf[player] = signer;
        if (signer != address(0)) {
            playerOfSessionKey[signer] = player;
        }

        emit SessionKeyUpdated(player, previous, signer);
    }

    function _startMatch(uint256 matchId) internal {
        Match storage m = _matches[matchId];
        m.status = MatchStatus.Active;
        m.currentTurn = 1;
        m.turnDeadline = block.timestamp + TURN_TIMEOUT;

        uint256 playerCount = m.players.length;
        for (uint256 i = 0; i < playerCount; ++i) {
            address player = m.players[i];
            euint16 energy = FHE.asEuint16(STARTING_ENERGY);
            euint32 loot = FHE.asEuint32(0);
            ebool smokeUsed = FHE.asEbool(false);

            FHE.allowThis(energy);
            FHE.allowThis(loot);
            FHE.allowThis(smokeUsed);

            if (player != SHADOW_BOT_ADDRESS) {
                FHE.allow(energy, player);
                FHE.allow(loot, player);
                FHE.allow(smokeUsed, player);
            }

            PlayerState storage ps = _playerStates[matchId][player];
            ps.encryptedEnergy = energy;
            ps.encryptedLoot = loot;
            hasUsedSmoke[matchId][player] = smokeUsed;
        }

        for (uint8 turn = 1; turn <= MAX_TURNS; ++turn) {
            uint256 entropy = uint256(
                keccak256(abi.encodePacked(block.prevrandao, block.timestamp, matchId, turn, playerCount))
            );

            TurnVaults storage tv = _turnVaults[matchId][turn];
            tv.publicVaults[0] = PUBLIC_VAULT_1_MIN + uint16(entropy % PUBLIC_VAULT_1_SPAN);
            tv.publicVaults[1] = PUBLIC_VAULT_2_MIN + uint16((entropy >> 16) % PUBLIC_VAULT_2_SPAN);

            euint16 mystery = FHE.add(FHE.rem(FHE.asEuint16(FHE.randEuint8()), MYSTERY_VAULT_SPAN), MYSTERY_VAULT_MIN);
            FHE.allowThis(mystery);
            tv.mysteryVault = mystery;
        }

        emit MatchStarted(matchId, m.currentTurn, m.turnDeadline, playerCount);
    }

    function _validateMoveSubmission(uint256 matchId, address player) internal view returns (uint8 turn) {
        Match storage m = _getExistingMatch(matchId);
        if (m.status != MatchStatus.Active) {
            revert MatchNotActive(matchId, m.status);
        }
        if (player == address(0) || player == SHADOW_BOT_ADDRESS || !_playerStates[matchId][player].joined) {
            revert NotMatchPlayer(matchId, player);
        }
        if (!_isAuthorizedFor(player, msg.sender)) {
            revert UnauthorizedCaller(matchId, msg.sender);
        }

        turn = m.currentTurn;
        if (hasSubmitted[matchId][turn][player]) {
            revert MoveAlreadySubmitted(matchId, turn, player);
        }
    }

    function _submitShadowBotMove(uint256 matchId, uint8 turn) internal {
        (
            euint8 botVault,
            euint16 botBid,
            ebool botSmoke,
            ebool updatedBotHasUsedSmoke
        ) = HeistMath.generateShadowBotMove(
            _playerStates[matchId][SHADOW_BOT_ADDRESS].encryptedEnergy,
            hasUsedSmoke[matchId][SHADOW_BOT_ADDRESS]
        );

        hasUsedSmoke[matchId][SHADOW_BOT_ADDRESS] = updatedBotHasUsedSmoke;
        FHE.allowThis(updatedBotHasUsedSmoke);

        FHE.allowThis(botVault);
        FHE.allowThis(botBid);
        FHE.allowThis(botSmoke);

        EncryptedMove storage mv = _turnMoves[matchId][turn][SHADOW_BOT_ADDRESS];
        mv.targetVault = botVault;
        mv.validBid = botBid;
        mv.validSmoke = botSmoke;

        hasSubmitted[matchId][turn][SHADOW_BOT_ADDRESS] = true;
        emit MoveSubmitted(matchId, turn, SHADOW_BOT_ADDRESS);
    }

    function _allPlayersSubmitted(uint256 matchId, uint8 turn) internal view returns (bool) {
        address[] storage players = _matches[matchId].players;
        uint256 playerCount = players.length;
        for (uint256 i = 0; i < playerCount; ++i) {
            if (!hasSubmitted[matchId][turn][players[i]]) {
                return false;
            }
        }
        return true;
    }

    /**
     * @notice Minimal turn resolution hook (Task 4 stub) that advances match turn state once all players submit.
     * @dev Overridden/expanded in Task 5 with full homomorphic vault resolution, energy deduction, and loot payouts.
     * @param matchId Identifier of the active match being resolved.
     */
    function _resolveTurn(uint256 matchId) internal virtual {
        Match storage m = _matches[matchId];
        uint8 resolvedTurn = m.currentTurn;
        emit TurnResolved(matchId, resolvedTurn);

        if (resolvedTurn >= MAX_TURNS) {
            m.status = MatchStatus.Finished;
        } else {
            m.currentTurn = resolvedTurn + 1;
            m.turnDeadline = block.timestamp + TURN_TIMEOUT;
        }
    }
}
