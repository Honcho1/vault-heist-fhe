// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {
    FHE,
    ebool,
    euint8,
    euint16,
    euint32,
    euint64,
    externalEuint8,
    externalEuint16
} from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
import { HeistLootToken } from "./HeistLootToken.sol";
import { HeistMath } from "./libraries/HeistMath.sol";

/**
 * @title VaultHeist
 * @notice Fully Homomorphic Encryption (FHE) multiplayer & solo tactical bidding game built on Zama FHEVM.
 * @dev Confidentiality Design Architecture:
 *      1. Hidden Player State & Simultaneous Blind Bidding:
 *         - Each player's remaining Energy (`euint16`), accumulated Gold (`euint32`), Smoke Bomb stock (`ebool`),
 *           and submitted turn move (`targetVault`, `validBid`, `validSmoke`) are encrypted end-to-end.
 *         - Only the owning player (via `FHE.allow`) and the contract (`FHE.allowThis`) hold ACL permission to
 *           decrypt private balances and moves—eliminating front-running and rival bankroll tracking.
 *      2. Asymmetric Vault Intelligence:
 *         - Vaults 1 & 2 (`publicVaults`) are intentionally plaintext common knowledge so players face strategic
 *           focal points and crowd-anticipation dilemmas.
 *         - Vault 3 (`mysteryVault`) is generated on-chain with `FHE.randEuint8()` and kept encrypted until either
 *           a player spends their one-time `Scanner` gadget (granting private `FHE.allow`) or the turn resolves.
 *      3. Selective Post-Turn & End-of-Match Public Reveals:
 *         - After each turn resolves, only `turnVaultWinnerCode` (`0`, `1..N`, or `99`) and `revealedMysteryLoot`
 *           are marked `FHE.makePubliclyDecryptable`. Losing bids, unwinning targets, Smoke Bomb identity, and
 *           remaining Energy are NEVER revealed mid-match.
 *         - At match completion (Turn 5), `finalScore` (`euint32`) is marked publicly decryptable for leaderboard
 *           settlement while matching ERC-7984 `cLOOT` rewards are minted confidentially (`euint64`).
 *      4. Minimal FHE Bit-Width Hierarchy:
 *         - Booleans (`ebool`) and small enums/counters (`euint8`) handle targeting, smoke flags, tie counts, and
 *           winner codes; `euint16` handles Energy, bids, Mystery Vaults, and per-turn loot accumulation; `euint32`
 *           is reserved for cumulative match loot & final score; `euint64` is cast ONCE per human player at match
 *           finalization for ERC-7984 token minting.
 */
contract VaultHeist is ZamaEthereumConfig {
    /// @notice Confidential cLOOT (ERC-7984) token contract rewarded to human match finishers.
    /// @dev Public plaintext address: protocol configuration so frontends/relayers can query confidential balances.
    HeistLootToken public immutable lootToken;

    /// @notice Total turns per match (1 through 5).
    /// @dev Public plaintext constant: fixed match length required for deterministic turn lifecycle and UI state.
    uint8 public constant MAX_TURNS = 5;

    /// @notice Starting encrypted energy allocated to each player on match start.
    /// @dev Public plaintext constant: symmetric initial bankroll (100 Energy) known to all participants before Turn 1.
    uint16 public constant STARTING_ENERGY = 100;

    /// @notice Minimum and maximum player counts for multiplayer matches.
    /// @dev Public plaintext constants: lobby matchmaking bounds enforced in cleartext before FHE state initialization.
    uint8 public constant MIN_PLAYERS = 2;
    uint8 public constant MAX_PLAYERS = 4;

    /// @notice Sentinel opponent address used in Solo vs. Shadow Bot matches.
    /// @dev Public plaintext constant: identifies the on-chain automated opponent (excluded from `FHE.allow` & cLOOT mints).
    address public constant SHADOW_BOT_ADDRESS = address(0x000000000000000000000000000000000000B071);

    /// @notice Per-turn timeout safety window (120 seconds).
    /// @dev Public plaintext constant: liveness guarantee allowing permissionless timeout resolution without FHE branching.
    uint256 public constant TURN_TIMEOUT = 120 seconds;

    /// @notice Deterministic public vault ranges (Vault 1: 30..49 Gold, Vault 2: 50..75 Gold).
    /// @dev Public plaintext constants: Vaults 1 & 2 act as public Schelling focal points in payoff design.
    uint16 public constant PUBLIC_VAULT_1_MIN = 30;
    uint16 public constant PUBLIC_VAULT_1_SPAN = 20;
    uint16 public constant PUBLIC_VAULT_2_MIN = 50;
    uint16 public constant PUBLIC_VAULT_2_SPAN = 26;

    /// @notice Encrypted Mystery Vault range (20..109 Gold).
    /// @dev Public plaintext bounds: distribution range is public, while each turn's sampled realization stays encrypted.
    uint16 public constant MYSTERY_VAULT_MIN = 20;
    uint16 public constant MYSTERY_VAULT_SPAN = 90;

    /// @notice Publicly revealed winner code indicating a contested vault was cancelled by Smoke Bomb.
    /// @dev Public plaintext sentinel: decoded from `turnVaultWinnerCode` off-chain via Zama Relayer SDK (`publicDecrypt`).
    uint8 public constant SMOKE_CANCELLED_CODE = 99;

    /// @notice Public match lifecycle phase used for cleartext state-machine guards without FHE branching.
    enum MatchStatus {
        Waiting,
        Active,
        Finished
    }

    /**
     * @notice Public match coordination metadata.
     * @dev Intentionally plaintext so lobbies, turn timers, and participant lists are observable and enforceable on-chain.
     */
    struct Match {
        /// @notice Unique 1-based match identifier (`0` indicates non-existent match).
        uint256 id;
        /// @notice Address of the player who opened the lobby.
        address creator;
        /// @notice Active turn index (`0` while `Waiting`, `1..MAX_TURNS` while `Active`/`Finished`).
        uint8 currentTurn;
        /// @notice Lifecycle status (`Waiting`, `Active`, or `Finished`).
        MatchStatus status;
        /// @notice True for 1v1 solo matches against the on-chain Shadow Bot.
        bool vsShadowBot;
        /// @notice Unix timestamp after which `forceResolveExpiredTurn` may resolve stalled players.
        uint256 turnDeadline;
        /// @notice Ordered participant list (`1..N` mapping for `turnVaultWinnerCode`).
        address[] players;
    }

    /**
     * @notice Per-match player state combining encrypted resource balances with public coordination flags.
     * @dev Confidentiality rationale:
     *      - `encryptedEnergy` (`euint16`): Encrypted so rivals cannot infer remaining bid capacity across turns.
     *      - `encryptedLoot` (`euint32`): Encrypted so rivals cannot calculate exact mid-game standings or bluff thresholds.
     *      - `scannerUsed` (`bool`): Intentionally public (`ScannerActivated` is observable) to create psychological
     *        mind games—rivals know *that* a player scanned Vault 3, not *what* they saw or whether they will target it.
     *      - `smokeBombUsed` (`bool`): Legacy public slot preserved as `false` for ABI stability; real Smoke Bomb
     *        consumption is tracked confidentially in `hasUsedSmoke` (`ebool`) so rivals never know if a player still
     *        holds their Smoke Bomb.
     *      - `joined` (`bool`): Public lobby membership guard.
     */
    struct PlayerState {
        euint16 encryptedEnergy;
        euint32 encryptedLoot;
        bool scannerUsed;
        bool smokeBombUsed;
        bool joined;
    }

    /**
     * @notice Vault payouts seeded at match start for a single turn.
     * @dev `publicVaults` (`uint16[2]`) are plaintext focal points; `mysteryVault` (`euint16`) is FHE-encrypted
     *      and only readable via `activateScanner` (private `FHE.allow`) or post-turn `revealedMysteryLoot`.
     */
    struct TurnVaults {
        uint16[2] publicVaults;
        euint16 mysteryVault;
    }

    /**
     * @notice Homomorphically validated player action for a single turn.
     * @dev All three fields are encrypted (`euint8`, `euint16`, `ebool`) and permitted ONLY to the contract
     *      and the submitting player, preventing mempool snooping and post-turn bid/bluff leakage.
     */
    struct EncryptedMove {
        euint8 targetVault;
        euint16 validBid;
        ebool validSmoke;
    }

    /**
     * @dev Ephemeral in-memory FHE accumulator for resolving a single vault within `_resolveSingleVault`.
     *      Keeps all intermediate values at minimal widths (`ebool`, `euint8`, `euint16`), avoiding `euint32`/`euint64`.
     */
    struct VaultResolutionState {
        euint8 visitorCount;
        ebool anySmoke;
        euint16 maxBid;
        euint8 maxBidTieCount;
        ebool isContested;
        ebool heistCancelledBySmoke;
        euint16 vaultPrize;
    }

    /**
     * @dev Ephemeral per-turn accumulator hoisting zero ciphertexts and aggregating player loot/energy deltas
     *      in `euint16` across Vaults 1..3 so `euint32` addition runs once per player per turn.
     */
    struct TurnResolutionContext {
        uint256 matchId;
        uint8 turn;
        address[] players;
        euint16[] turnLootEarned;
        euint16[] turnEnergySpent;
        euint16 zero16;
        euint8 zero8;
    }

    /// @notice Auto-incrementing match ID counter (1-indexed so `id == 0` means non-existent).
    /// @dev Public plaintext counter for lobby discovery.
    uint256 public nextMatchId = 1;

    /// @notice Match metadata indexed by `matchId`.
    /// @dev Public coordination state; accessed via `getMatch`.
    mapping(uint256 => Match) internal _matches;

    /// @notice Per-match, per-player encrypted balances and gadget/join flags.
    /// @dev `encryptedEnergy` and `encryptedLoot` ciphertexts are ACL-restricted to `(contract, player)`.
    mapping(uint256 => mapping(address => PlayerState)) internal _playerStates;

    /// @notice Per-match, per-player encrypted Smoke Bomb consumption flag.
    /// @dev Encrypted (`ebool`) rather than public `bool` so rivals cannot deduce whether a player has already
    ///      spent their Smoke Bomb or whether they were the one who triggered `SMOKE_CANCELLED_CODE` in a contested vault.
    mapping(uint256 => mapping(address => ebool)) public hasUsedSmoke;

    /// @notice Per-match, per-turn (`1..MAX_TURNS`) public and encrypted mystery vaults.
    /// @dev `mysteryVault` (`euint16`) starts accessible only to `address(this)` until `activateScanner` or turn resolution.
    mapping(uint256 => mapping(uint8 => TurnVaults)) internal _turnVaults;

    /// @notice Per-match, per-turn, per-player validated encrypted moves.
    /// @dev Strictly confidential to `(contract, player)`; never made publicly decryptable even after turn resolution.
    mapping(uint256 => mapping(uint8 => mapping(address => EncryptedMove))) internal _turnMoves;

    /// @notice Publicly tracks whether a player has submitted their move for a given match turn.
    /// @dev Public plaintext boolean: required for turn completion detection, duplicate-move prevention, and UI progress.
    mapping(uint256 => mapping(uint8 => mapping(address => bool))) public hasSubmitted;

    /// @notice Publicly decryptable per-vault outcome code for each resolved turn (`0` = empty/tie, `1..N` = winner index, `99` = smoke cancelled).
    /// @dev Selectively revealed via `FHE.makePubliclyDecryptable` on turn resolution; reveals only the vault winner index,
    ///      never losing visitors, Smoke Bomb initiator, or bid amounts.
    mapping(uint256 => mapping(uint8 => mapping(uint8 => euint8))) public turnVaultWinnerCode;

    /// @notice Publicly decryptable Mystery Vault payout revealed after each turn resolves.
    /// @dev Selectively revealed via `FHE.makePubliclyDecryptable` once the turn completes so players can verify payouts
    ///      without leaking future turns' Mystery Vaults.
    mapping(uint256 => mapping(uint8 => euint16)) public revealedMysteryLoot;

    /// @notice Publicly decryptable end-of-match final score (`encryptedLoot + encryptedEnergy`) per player.
    /// @dev Kept private throughout Turns 1..5 and selectively revealed only inside `_finalizeMatch` for leaderboard settlement.
    mapping(uint256 => mapping(address => euint32)) public finalScore;

    /// @notice Ephemeral session signer delegated by a player wallet.
    /// @dev Public plaintext mapping required for zero-popup transaction authorization (`_isAuthorizedFor`).
    mapping(address => address) public sessionKeyOf;

    /// @notice Reverse lookup from ephemeral session signer back to the player wallet.
    /// @dev Public plaintext mapping preventing two players from sharing the same session signer.
    mapping(address => address) public playerOfSessionKey;

    /// @notice Emitted when a player registers, rotates, or revokes their ephemeral session key.
    /// @dev Public coordination event so client apps confirm delegated signing without exposing move contents.
    event SessionKeyUpdated(address indexed player, address indexed previousSessionKey, address indexed newSessionKey);

    /// @notice Emitted when a new Solo or Multiplayer match lobby is created.
    event MatchCreated(uint256 indexed matchId, address indexed creator, bool vsShadowBot);

    /// @notice Emitted when a participant (human or Shadow Bot) joins a match.
    event PlayerJoined(uint256 indexed matchId, address indexed player);

    /// @notice Emitted when a match transitions to `Active` and all 5 turns of vaults are seeded.
    event MatchStarted(uint256 indexed matchId, uint8 currentTurn, uint256 turnDeadline, uint256 playerCount);

    /// @notice Emitted when a player spends their one-time Scanner gadget.
    /// @dev Intentionally public: rivals observe the scan event without learning the decrypted Mystery Vault payout.
    event ScannerActivated(uint256 indexed matchId, address indexed player, uint8 turn);

    /// @notice Emitted when a player locks in an encrypted move for `turn`.
    /// @dev Emits zero move details (`targetVault`, `bidAmount`, `useSmokeBomb` remain encrypted in storage).
    event MoveSubmitted(uint256 indexed matchId, uint8 indexed turn, address indexed player);

    /// @notice Emitted once all players have submitted for `turn` and selective reveals are ready for decryption.
    event TurnResolved(uint256 indexed matchId, uint8 indexed turn);

    /// @notice Emitted when `forceResolveExpiredTurn` assigns default moves to stalled players after `turnDeadline`.
    event TurnForceResolved(uint256 indexed matchId, uint8 indexed turn, address indexed caller);

    /// @notice Emitted after Turn 5 resolves, `finalScore` is publicly decryptable, and `cLOOT` rewards are minted.
    event MatchFinalized(uint256 indexed matchId);

    /// @notice Thrown if the constructor receives the zero address for `HeistLootToken`.
    error InvalidLootToken();
    /// @notice Thrown when trying to register `msg.sender` or `SHADOW_BOT_ADDRESS` as a session key.
    error InvalidSessionKey(address signer);
    /// @notice Thrown when a session key is already bound to a different player wallet.
    error SessionKeyAlreadyAssigned(address signer);
    /// @notice Thrown when referencing an unknown `matchId`.
    error MatchNotFound(uint256 matchId);
    /// @notice Thrown when an operation requires `MatchStatus.Waiting`.
    error MatchNotWaiting(uint256 matchId, MatchStatus currentStatus);
    /// @notice Thrown when an operation requires `MatchStatus.Active`.
    error MatchNotActive(uint256 matchId, MatchStatus currentStatus);
    /// @notice Thrown when calling multiplayer-only lobby functions on a solo match.
    error MatchIsSolo(uint256 matchId);
    /// @notice Thrown when joining a match that already has `MAX_PLAYERS`.
    error MatchFull(uint256 matchId);
    /// @notice Thrown when a player attempts to join the same match twice.
    error AlreadyJoined(uint256 matchId, address player);
    /// @notice Thrown when starting a multiplayer match with fewer than `MIN_PLAYERS`.
    error NotEnoughPlayers(uint256 matchId, uint256 currentCount);
    /// @notice Thrown when `msg.sender` is neither the target player nor their authorized session key.
    error UnauthorizedCaller(uint256 matchId, address caller);
    /// @notice Thrown when the target address is not a human participant in `matchId`.
    error NotMatchPlayer(uint256 matchId, address caller);
    /// @notice Thrown when a player tries to activate the one-time Scanner gadget a second time.
    error ScannerAlreadyUsed(uint256 matchId, address player);
    /// @notice Thrown when a player submits more than one move in the same turn.
    error MoveAlreadySubmitted(uint256 matchId, uint8 turn, address player);
    /// @notice Thrown when `forceResolveExpiredTurn` is called before `turnDeadline` has passed.
    error TurnNotExpired(uint256 matchId, uint256 turnDeadline, uint256 currentTimestamp);
    /// @notice Thrown when querying a turn outside `1..MAX_TURNS`.
    error InvalidTurn(uint8 turn);
    /// @notice Thrown if a caller impersonates or delegates to `SHADOW_BOT_ADDRESS`.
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
     * @notice Permissionless timeout recovery that assigns default moves (`vault = 1`, `bid = 0`, `smoke = false`)
     *         to any player who has not submitted before `turnDeadline` and resolves the current turn.
     * @param matchId Identifier of the active match whose turn deadline has elapsed.
     */
    function forceResolveExpiredTurn(uint256 matchId) external {
        Match storage m = _getExistingMatch(matchId);
        if (m.status != MatchStatus.Active) {
            revert MatchNotActive(matchId, m.status);
        }
        if (block.timestamp <= m.turnDeadline) {
            revert TurnNotExpired(matchId, m.turnDeadline, block.timestamp);
        }

        uint8 turn = m.currentTurn;
        uint256 playerCount = m.players.length;
        for (uint256 i = 0; i < playerCount; ++i) {
            address p = m.players[i];
            if (!hasSubmitted[matchId][turn][p]) {
                euint8 defaultVault = FHE.asEuint8(HeistMath.MIN_VAULT_ID);
                euint16 defaultBid = FHE.asEuint16(0);
                ebool defaultSmoke = FHE.asEbool(false);

                FHE.allowThis(defaultVault);
                FHE.allowThis(defaultBid);
                FHE.allowThis(defaultSmoke);

                if (p != SHADOW_BOT_ADDRESS) {
                    FHE.allow(defaultVault, p);
                    FHE.allow(defaultBid, p);
                    FHE.allow(defaultSmoke, p);
                }

                EncryptedMove storage mv = _turnMoves[matchId][turn][p];
                mv.targetVault = defaultVault;
                mv.validBid = defaultBid;
                mv.validSmoke = defaultSmoke;

                hasSubmitted[matchId][turn][p] = true;
                emit MoveSubmitted(matchId, turn, p);
            }
        }

        emit TurnForceResolved(matchId, turn, msg.sender);
        _resolveTurn(matchId);
    }

    /**
     * @notice Returns core public match metadata and participant list.
     * @dev Exposes only public lobby/timer coordination fields; zero encrypted handles are returned.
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
     * @dev Although handles (`bytes32`) are returned by the view getter, FHE ACL guarantees only `(contract, player)`
     *      can decrypt `encryptedEnergy` and `encryptedLoot` off-chain.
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
     * @dev `publicVaults` are readable in plaintext; `mysteryVault` is only decryptable by players who called `activateScanner`.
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
     * @dev Strictly ACL-restricted to `(contract, player)`; rivals and relayers cannot decrypt these handles.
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
     * @notice Returns the publicly decryptable per-vault winner codes (`[v1, v2, v3]`) and revealed Mystery Vault
     *         payout handle for a resolved turn (1..5).
     */
    function getTurnPublicSummary(
        uint256 matchId,
        uint8 turn
    ) external view returns (euint8[3] memory vaultWinnerCodes, euint16 mysteryLoot) {
        _getExistingMatch(matchId);
        if (turn == 0 || turn > MAX_TURNS) {
            revert InvalidTurn(turn);
        }
        vaultWinnerCodes[0] = turnVaultWinnerCode[matchId][turn][1];
        vaultWinnerCodes[1] = turnVaultWinnerCode[matchId][turn][2];
        vaultWinnerCodes[2] = turnVaultWinnerCode[matchId][turn][3];
        mysteryLoot = revealedMysteryLoot[matchId][turn];
    }

    /**
     * @notice Returns all players in a match and their publicly decryptable end-of-match final score handles.
     */
    function getFinalScores(
        uint256 matchId
    ) external view returns (address[] memory players, euint32[] memory scores) {
        Match storage m = _getExistingMatch(matchId);
        uint256 playerCount = m.players.length;
        players = m.players;
        scores = new euint32[](playerCount);
        for (uint256 i = 0; i < playerCount; ++i) {
            scores[i] = finalScore[matchId][players[i]];
        }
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

            // Compute Mystery Vault in 8-bit scalar FHE arithmetic first (20 + [0..89] = 20..109 <= 255)
            // before a single cast to euint16, avoiding unnecessary 16-bit FHE rem/add gates.
            euint8 mystery8 = FHE.add(
                FHE.rem(FHE.randEuint8(), uint8(MYSTERY_VAULT_SPAN)),
                uint8(MYSTERY_VAULT_MIN)
            );
            euint16 mystery = FHE.asEuint16(mystery8);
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
     * @notice Branchless homomorphic turn resolution across Vaults 1, 2, and 3, followed by
     *         selective public reveals and either next-turn advancement or end-of-match settlement.
     * @dev FHE Efficiency Design:
     *      - Hoists `zero16` and `zero8` trivial ciphertexts once per turn instead of per vault/player.
     *      - Accumulates per-turn loot and energy costs in `euint16` across Vaults 1..3, upcasting
     *        loot to `euint32` only once per player after all 3 vaults resolve (`euint64` is never used here).
     *      - Grants `FHE.makePubliclyDecryptable` strictly on `turnVaultWinnerCode` and `revealedMysteryLoot`,
     *        keeping all bids, losing targets, Smoke Bomb usage, and remaining Energy confidential.
     * @param matchId Identifier of the active match being resolved.
     */
    function _resolveTurn(uint256 matchId) internal virtual {
        Match storage m = _matches[matchId];
        uint8 resolvedTurn = m.currentTurn;
        address[] memory players = m.players;
        uint256 playerCount = players.length;

        TurnResolutionContext memory ctx;
        ctx.matchId = matchId;
        ctx.turn = resolvedTurn;
        ctx.players = players;
        ctx.turnLootEarned = new euint16[](playerCount);
        ctx.turnEnergySpent = new euint16[](playerCount);
        ctx.zero16 = FHE.asEuint16(0);
        ctx.zero8 = FHE.asEuint8(0);

        for (uint8 v = 1; v <= 3; ++v) {
            _resolveSingleVault(ctx, v);
        }

        // Apply turn deltas once per player (single euint16 -> euint32 upcast for loot) and refresh ACLs.
        for (uint256 i = 0; i < playerCount; ++i) {
            address p = players[i];
            PlayerState storage ps = _playerStates[matchId][p];
            ps.encryptedLoot = FHE.add(ps.encryptedLoot, FHE.asEuint32(ctx.turnLootEarned[i]));
            ps.encryptedEnergy = FHE.sub(ps.encryptedEnergy, ctx.turnEnergySpent[i]);

            FHE.allowThis(ps.encryptedEnergy);
            FHE.allowThis(ps.encryptedLoot);

            if (p != SHADOW_BOT_ADDRESS) {
                FHE.allow(ps.encryptedEnergy, p);
                FHE.allow(ps.encryptedLoot, p);
            }
        }

        // Reveal only this turn's Mystery Vault payout (never bids, move targets, or energy).
        euint16 mysteryLoot = _turnVaults[matchId][resolvedTurn].mysteryVault;
        revealedMysteryLoot[matchId][resolvedTurn] = mysteryLoot;
        FHE.allowThis(mysteryLoot);
        FHE.makePubliclyDecryptable(mysteryLoot);

        emit TurnResolved(matchId, resolvedTurn);

        if (resolvedTurn < MAX_TURNS) {
            m.currentTurn = resolvedTurn + 1;
            m.turnDeadline = block.timestamp + TURN_TIMEOUT;
        } else {
            _finalizeMatch(matchId);
        }
    }

    /**
     * @dev Resolves one vault (`1..3`) obliviously across all players using minimal FHE bit-widths (`ebool`, `euint8`, `euint16`).
     *      Avoids `euint32` and `euint64` entirely inside vault resolution loops.
     */
    function _resolveSingleVault(TurnResolutionContext memory ctx, uint8 vaultId) internal {
        uint256 playerCount = ctx.players.length;
        ebool[] memory atVaultArr = new ebool[](playerCount);
        euint16[] memory bidHereArr = new euint16[](playerCount);

        VaultResolutionState memory st;
        st.vaultPrize = vaultId <= 2
            ? FHE.asEuint16(_turnVaults[ctx.matchId][ctx.turn].publicVaults[vaultId - 1])
            : _turnVaults[ctx.matchId][ctx.turn].mysteryVault;

        // First pass: accumulate visitorCount, anySmoke, and maxBid among visitors at vaultId.
        for (uint256 i = 0; i < playerCount; ++i) {
            EncryptedMove storage mv = _turnMoves[ctx.matchId][ctx.turn][ctx.players[i]];
            ebool atVault = FHE.eq(mv.targetVault, vaultId);
            euint16 bidHere = FHE.select(atVault, mv.validBid, ctx.zero16);
            ebool smokedHere = FHE.and(atVault, mv.validSmoke);
            euint8 visitBit = FHE.asEuint8(atVault);

            atVaultArr[i] = atVault;
            bidHereArr[i] = bidHere;

            if (i == 0) {
                st.visitorCount = visitBit;
                st.anySmoke = smokedHere;
                st.maxBid = bidHere;
            } else {
                st.visitorCount = FHE.add(st.visitorCount, visitBit);
                st.anySmoke = FHE.or(st.anySmoke, smokedHere);
                st.maxBid = FHE.max(st.maxBid, bidHere);
            }
        }

        // Second pass: count how many visitors at vaultId matched maxBid (for tie detection).
        for (uint256 i = 0; i < playerCount; ++i) {
            ebool tiedMax = FHE.and(atVaultArr[i], FHE.eq(bidHereArr[i], st.maxBid));
            euint8 tieBit = FHE.asEuint8(tiedMax);
            st.maxBidTieCount = i == 0 ? tieBit : FHE.add(st.maxBidTieCount, tieBit);
        }

        st.isContested = FHE.gt(st.visitorCount, 1);
        st.heistCancelledBySmoke = FHE.and(st.isContested, st.anySmoke);

        // Third pass: accumulate 16-bit loot/energy deltas and track 1-based winner code.
        euint8 winnerCode = ctx.zero8;
        for (uint256 i = 0; i < playerCount; ++i) {
            ebool isVaultWinner = HeistMath.computeIsVaultWinner(
                atVaultArr[i],
                bidHereArr[i],
                st.maxBid,
                st.maxBidTieCount,
                st.heistCancelledBySmoke
            );

            {
                euint16 lootWon = FHE.select(isVaultWinner, st.vaultPrize, ctx.zero16);
                ctx.turnLootEarned[i] = vaultId == 1 ? lootWon : FHE.add(ctx.turnLootEarned[i], lootWon);
            }
            {
                euint16 energyCost = HeistMath.computeEnergyCost(
                    atVaultArr[i],
                    st.isContested,
                    st.heistCancelledBySmoke,
                    isVaultWinner,
                    bidHereArr[i],
                    ctx.zero16
                );
                ctx.turnEnergySpent[i] = vaultId == 1 ? energyCost : FHE.add(ctx.turnEnergySpent[i], energyCost);
            }

            winnerCode = FHE.select(isVaultWinner, FHE.asEuint8(uint8(i + 1)), winnerCode);
        }

        winnerCode = FHE.select(st.heistCancelledBySmoke, FHE.asEuint8(SMOKE_CANCELLED_CODE), winnerCode);

        turnVaultWinnerCode[ctx.matchId][ctx.turn][vaultId] = winnerCode;
        FHE.allowThis(winnerCode);
        FHE.makePubliclyDecryptable(winnerCode);
    }

    /**
     * @notice Finalizes a completed 5-turn match, reveals each player's final score publicly,
     *         and mints matching confidential ERC-7984 `cLOOT` rewards to every human player.
     * @dev Only place in the entire contract where `euint64` is used: a single end-of-match upcast
     *      per human player for ERC-7984 `mintEncryptedReward`, plus `FHE.allowTransient` for `lootToken`.
     * @param matchId Identifier of the completed match.
     */
    function _finalizeMatch(uint256 matchId) internal {
        Match storage m = _matches[matchId];
        m.status = MatchStatus.Finished;

        uint256 playerCount = m.players.length;
        for (uint256 i = 0; i < playerCount; ++i) {
            address p = m.players[i];
            PlayerState storage ps = _playerStates[matchId][p];

            euint32 score = FHE.add(ps.encryptedLoot, FHE.asEuint32(ps.encryptedEnergy));
            finalScore[matchId][p] = score;

            FHE.allowThis(score);
            if (p != SHADOW_BOT_ADDRESS) {
                FHE.allow(score, p);
            }
            FHE.makePubliclyDecryptable(score);

            if (p != SHADOW_BOT_ADDRESS) {
                euint64 reward64 = FHE.asEuint64(score);
                FHE.allowThis(reward64);
                FHE.allowTransient(reward64, address(lootToken));
                lootToken.mintEncryptedReward(p, reward64);
            }
        }

        emit MatchFinalized(matchId);
    }
}
