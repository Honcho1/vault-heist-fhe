"use client";

import { use, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  Clock,
  Copy,
  Eye,
  History,
  Play,
  Shield,
  Timer,
  UserPlus,
  Users,
} from "lucide-react";
import {
  useAccount,
  usePublicClient,
  useWriteContract,
} from "wagmi";
import { ActionConsole } from "@/components/ActionConsole";
import { CipherInspector } from "@/components/CipherInspector";
import { EnergyMeter } from "@/components/EnergyMeter";
import { HeistHeader } from "@/components/HeistHeader";
import { SessionKeyPanel } from "@/components/SessionKeyPanel";
import { EndgamePodium, TurnRecapModal } from "@/components/TurnRecapModal";
import { VaultCard } from "@/components/VaultCard";
import {
  MAX_HEIST_TURNS,
  STARTING_HEIST_ENERGY,
  type DecryptedTurnSummary,
  useVaultHeist,
} from "@/hooks/useVaultHeist";
import { VAULT_HEIST_ABI } from "@/lib/contracts";
import { assertTransactionReady } from "@/lib/networkGuard";
import { ACTIVE_CHAIN, CHAIN_CONFIG_ERROR } from "@/lib/wagmi";

function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export default function MatchArenaPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const { address, isConnected, chainId: walletChainId } = useAccount();
  const activeChain = ACTIVE_CHAIN;
  const publicClient = usePublicClient({ chainId: activeChain.id });
  const { writeContractAsync } = useWriteContract();

  const addressRef = useRef(address);
  const isConnectedRef = useRef(isConnected);
  const walletChainIdRef = useRef(walletChainId);
  addressRef.current = address;
  isConnectedRef.current = isConnected;
  walletChainIdRef.current = walletChainId;

  const heist = useVaultHeist(id);
  const {
    matchId,
    vaultHeistAddress,
    heistLootTokenAddress,
    isDeployed,
    match,
    currentTurnVaults,
    playerState,
    playerStatesByAddress,
    currentTurnMovesByAddress,
    resolvedTurnsRaw,
    finalScoreHandles,
    cLootBalanceHandle,
    submittedByPlayer,
    isPlayerInMatch,
    hasPlayerSubmitted,
    submittedCount,
    privateHud,
    scannerRecovery,
    decryptedTurns,
    turnSummaries,
    finalScores,
    executionPhase,
    isBusy,
    actionError,
    lastTxHash,
    isLoading,
    relayer,
    session,
    scanMysteryVault,
    lockHeistMove,
    startMultiplayerMatch,
    forceResolveExpiredTurn,
    unlockPrivateState,
    lockPrivateHud,
    resumeScannerRecovery,
    recoverScannerFromTxHash,
    refetch,
  } = heist;

  const [selectedVault, setSelectedVault] = useState<1 | 2 | 3>(2);
  const [bidAmount, setBidAmount] = useState<number>(20);
  const [useSmokeBomb, setUseSmokeBomb] = useState<boolean>(false);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [isJoiningLobby, setIsJoiningLobby] = useState<boolean>(false);
  const [lobbyError, setLobbyError] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState<boolean>(false);
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [activeRecapTurn, setActiveRecapTurn] = useState<number | null>(null);
  const [nowSeconds, setNowSeconds] = useState<number | null>(null);

  // Track turns already seen so initial page load does not auto-pop historical modals,
  // while any newly resolved turn pops open TurnRecapModal automatically.
  const seenTurnsInitializedRef = useRef<boolean>(false);
  const seenResolvedTurnsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    seenTurnsInitializedRef.current = false;
    seenResolvedTurnsRef.current.clear();
    setActiveRecapTurn(null);
  }, [id]);

  useEffect(() => {
    setNowSeconds(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSeconds(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const maxEnergy = privateHud.energy ?? STARTING_HEIST_ENERGY;

  // Keep bid slider clamped to current decrypted energy whenever energy changes.
  useEffect(() => {
    setBidAmount((prev) => Math.min(prev, maxEnergy));
  }, [maxEnergy]);

  // Reset Smoke Bomb toggle if Smoke Bomb was expended.
  useEffect(() => {
    if (privateHud.smokeBombUsed) {
      setUseSmokeBomb(false);
    }
  }, [privateHud.smokeBombUsed]);

  // Auto-open TurnRecapModal when a new turn resolves.
  useEffect(() => {
    if (turnSummaries.length === 0) {
      return;
    }

    if (!seenTurnsInitializedRef.current) {
      seenTurnsInitializedRef.current = true;
      for (const s of turnSummaries) {
        seenResolvedTurnsRef.current.add(s.turn);
      }
      return;
    }

    let newestTurn: number | null = null;
    for (const s of turnSummaries) {
      if (!seenResolvedTurnsRef.current.has(s.turn)) {
        seenResolvedTurnsRef.current.add(s.turn);
        newestTurn = s.turn;
      }
    }

    if (newestTurn !== null) {
      setActiveRecapTurn(newestTurn);
    }
  }, [turnSummaries]);

  const activeRecapSummary: DecryptedTurnSummary | null =
    activeRecapTurn !== null ? (decryptedTurns[activeRecapTurn] ?? null) : null;

  const remainingSeconds = useMemo(() => {
    if (!match || match.status !== 1 || nowSeconds === null) {
      return null;
    }
    return Math.max(0, Number(match.turnDeadline) - nowSeconds);
  }, [match, nowSeconds]);

  const isTurnExpired = remainingSeconds !== null && remainingSeconds === 0;

  const handleDeployScanner = async () => {
    setIsScanning(true);
    try {
      await scanMysteryVault();
    } catch {
      // Error surfaced via useVaultHeist actionError
    } finally {
      setIsScanning(false);
    }
  };

  const handleLockMove = async () => {
    try {
      const result = await lockHeistMove(
        selectedVault,
        Math.min(maxEnergy, Math.max(0, bidAmount)),
        Boolean(useSmokeBomb && !privateHud.smokeBombUsed)
      );
      if (result.turnResolved && result.roundSummary) {
        seenTurnsInitializedRef.current = true;
        seenResolvedTurnsRef.current.add(result.roundSummary.turn);
        setActiveRecapTurn(result.roundSummary.turn);
      }
    } catch {
      // Error surfaced via useVaultHeist actionError
    }
  };

  const handleJoinMatchFromPage = async () => {
    if (!match || matchId === null) return;
    setLobbyError(null);
    setIsJoiningLobby(true);
    try {
      assertTransactionReady(() => ({
        isConnected: isConnectedRef.current,
        address: addressRef.current,
        walletChainId: walletChainIdRef.current,
        expectedChainId: activeChain.id,
        expectedChainName: activeChain.name,
        contractAddress: vaultHeistAddress,
        requireDeployedContract: true,
        configError: CHAIN_CONFIG_ERROR,
      }));

      await session.executeMatchAuthorization({
        submitMatchTx: ({ account, chainId, sessionKeyArg }) =>
          writeContractAsync({
            account,
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "joinMatch",
            args: [matchId, sessionKeyArg],
            chainId,
          }),
        waitForReceipt: async (hash) => {
          if (!publicClient) return undefined;
          return publicClient.waitForTransactionReceipt({ hash });
        },
      });
      await refetch();
    } catch (err) {
      setLobbyError(
        err instanceof Error ? err.message : "Failed to join lobby."
      );
    } finally {
      setIsJoiningLobby(false);
    }
  };

  const handleCopyInvite = async () => {
    if (typeof window === "undefined") return;
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  const isCreator = Boolean(
    address && match && match.creator.toLowerCase() === address.toLowerCase()
  );

  const usingSessionKey = Boolean(
    session.useSessionKey &&
      session.isSessionFunded &&
      session.isSessionAuthorizedOnChain
  );

  const revealedMysteryOnCurrentTurn =
    match?.status === 2 && currentTurnVaults
      ? (decryptedTurns[currentTurnVaults.turn]?.revealedMysteryLoot ?? null)
      : null;

  const resolvedScannedTurn =
    privateHud.scannedTurn ?? scannerRecovery.metadata?.turn ?? null;

  return (
    <div className="heist-grid-bg min-h-screen">
      <HeistHeader
        useSessionKey={session.useSessionKey}
        isSessionFunded={session.isSessionFunded}
        isSessionAuthorizedOnChain={session.isSessionAuthorizedOnChain}
      />

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        {/* Top Command Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/"
            className="inline-flex items-center gap-2 rounded-xl border border-slate-800 bg-obsidian-900/90 px-3.5 py-2 font-mono text-xs text-slate-300 transition hover:border-slate-700 hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Command Lobby</span>
          </Link>

          <div className="flex flex-wrap items-center gap-2.5">
            <span className="rounded-xl border border-slate-800 bg-obsidian-900/90 px-3 py-2 font-mono text-xs text-slate-300">
              {relayer.isReady
                ? "FHE RELAYER READY"
                : relayer.isInitializing
                  ? "INITIALIZING FHE..."
                  : "FHE STANDBY"}
            </span>

            <button
              type="button"
              onClick={() => setIsInspectorOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-vault-500/45 bg-vault-500/15 px-3.5 py-2 font-mono text-xs font-semibold text-vault-300 shadow-vault-glow transition hover:bg-vault-500/25"
            >
              <Shield className="h-3.5 w-3.5" />
              <span>Judge Mode · Cipher Inspector</span>
            </button>
          </div>
        </div>

        {/* Main State Gate */}
        {!isDeployed || matchId === null ? (
          <section className="mt-6 rounded-3xl border border-slate-800 bg-obsidian-900/90 p-8 text-center">
            <p className="font-mono text-sm text-slate-300">
              {matchId === null
                ? `Invalid match ID "${id}".`
                : `VaultHeist contract is not deployed on ${activeChain.name}.`}
            </p>
          </section>
        ) : isLoading ? (
          <div className="mt-6 space-y-4">
            <div className="h-28 animate-pulse rounded-3xl border border-slate-800 bg-obsidian-900/80" />
            <div className="grid gap-4 md:grid-cols-3">
              {[1, 2, 3].map((k) => (
                <div
                  key={k}
                  className="h-56 animate-pulse rounded-2xl border border-slate-800 bg-obsidian-900/80"
                />
              ))}
            </div>
          </div>
        ) : !match ? (
          <section className="mt-6 rounded-3xl border border-slate-800 bg-obsidian-900/90 p-8 text-center">
            <p className="font-mono text-sm text-slate-300">
              Heist #{id} does not exist on {activeChain.name}.
            </p>
          </section>
        ) : (
          <div className="mt-6 space-y-6">
            {/* Match Telemetry Header Banner */}
            <section className="rounded-3xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                    <span className="text-vault-400">
                      HEIST #{match.id.toString().padStart(3, "0")}
                    </span>
                    <span className="text-slate-600">/</span>
                    <span className="inline-flex items-center gap-1 text-slate-300">
                      {match.vsShadowBot ? (
                        <>
                          <Bot className="h-3.5 w-3.5 text-vault-400" />
                          <span>Solo vs. Shadow Bot</span>
                        </>
                      ) : (
                        <>
                          <Users className="h-3.5 w-3.5 text-cipher-400" />
                          <span>Multiplayer ({match.players.length}/4)</span>
                        </>
                      )}
                    </span>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                        match.status === 0
                          ? "border-vault-500/40 bg-vault-500/15 text-vault-300"
                          : match.status === 1
                            ? "border-cipher-500/40 bg-cipher-500/15 text-cipher-300"
                            : "border-slate-700 bg-slate-800 text-slate-300"
                      }`}
                    >
                      {match.status === 0
                        ? "WAITING ROOM"
                        : match.status === 1
                          ? `ACTIVE · TURN ${match.currentTurn} / ${MAX_HEIST_TURNS}`
                          : "FINISHED"}
                    </span>
                  </div>

                  <h1 className="mt-1.5 font-display text-2xl font-bold text-slate-50">
                    {match.status === 0
                      ? "Crew Staging Lobby"
                      : match.status === 1
                        ? "Simultaneous Blind Heist Arena"
                        : "Final Vault Settlement"}
                  </h1>
                </div>

                {/* Turn Stepper + Deadline Countdown */}
                <div className="flex flex-wrap items-center gap-3">
                  {/* 5-Turn Stepper */}
                  <div className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-obsidian-950/90 p-1.5 font-mono text-xs">
                    {[1, 2, 3, 4, 5].map((turnNum) => {
                      const isResolved = Boolean(decryptedTurns[turnNum]);
                      const isCurrent =
                        match.status === 1 && match.currentTurn === turnNum;

                      return (
                        <button
                          key={turnNum}
                          type="button"
                          disabled={!isResolved}
                          onClick={() => {
                            if (isResolved) setActiveRecapTurn(turnNum);
                          }}
                          title={
                            isResolved
                              ? `View Turn ${turnNum} Recap`
                              : `Turn ${turnNum}`
                          }
                          className={`flex h-7 w-7 items-center justify-center rounded-lg font-bold transition ${
                            isCurrent
                              ? "border border-vault-400 bg-vault-500/20 text-vault-300"
                              : isResolved
                                ? "border border-cipher-500/40 bg-cipher-500/15 text-cipher-300 hover:bg-cipher-500/25"
                                : "text-slate-500"
                          }`}
                        >
                          {turnNum}
                        </button>
                      );
                    })}
                  </div>

                  {/* Turn Timer */}
                  {match.status === 1 && (
                    <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-obsidian-950/90 px-3 py-2 font-mono text-xs">
                      <Timer
                        className={`h-4 w-4 ${
                          isTurnExpired ? "text-rose-400" : "text-cipher-400"
                        }`}
                      />
                      <span>
                        {remainingSeconds === null
                          ? "--:--"
                          : isTurnExpired
                            ? "TIMEOUT REACHED"
                            : `TTL ${formatCountdown(remainingSeconds)}`}
                      </span>
                      <span className="text-slate-500">
                        ({submittedCount}/{match.players.length} locked)
                      </span>
                    </div>
                  )}

                  {match.status === 1 && isTurnExpired && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void forceResolveExpiredTurn()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/50 bg-rose-500/15 px-3 py-2 font-mono text-xs font-semibold text-rose-300 transition hover:bg-rose-500/25 disabled:opacity-50"
                    >
                      <Clock className="h-3.5 w-3.5" />
                      <span>Force Resolve Timeout</span>
                    </button>
                  )}
                </div>
              </div>
            </section>

            {/* WAITING LOBBY VIEW */}
            {match.status === 0 && (
              <div className="grid gap-6 lg:grid-cols-3">
                <section className="space-y-5 rounded-3xl border border-slate-800/90 bg-obsidian-900/90 p-6 lg:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
                    <div>
                      <h2 className="font-display text-lg font-bold text-slate-50">
                        Multiplayer Staging Table ({match.players.length}/4 Operatives)
                      </h2>
                      <p className="font-mono text-xs text-slate-400">
                        Share this match URL with another browser wallet to join, or auto-starts at 4 players.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleCopyInvite()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-obsidian-950 px-3 py-2 font-mono text-xs text-slate-200 transition hover:border-slate-600"
                    >
                      {copiedInvite ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-cipher-400" />
                          <span>Invite Link Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy Match URL</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="space-y-2.5">
                    {match.players.map((p, idx) => {
                      const isSelf =
                        address && p.toLowerCase() === address.toLowerCase();
                      const isHost =
                        p.toLowerCase() === match.creator.toLowerCase();

                      return (
                        <div
                          key={p}
                          className="flex items-center justify-between rounded-xl border border-slate-800 bg-obsidian-950/85 px-4 py-3 font-mono text-xs"
                        >
                          <div className="flex items-center gap-3">
                            <span className="text-slate-500">0{idx + 1}</span>
                            <span className="font-semibold text-slate-100">
                              {p}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            {isHost && (
                              <span className="rounded bg-vault-500/20 px-2 py-0.5 text-[10px] font-semibold text-vault-300">
                                HOST
                              </span>
                            )}
                            {isSelf && (
                              <span className="rounded bg-cipher-500/20 px-2 py-0.5 text-[10px] font-semibold text-cipher-300">
                                YOU
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap gap-3 pt-2">
                    {!isPlayerInMatch && match.players.length < 4 && (
                      <button
                        type="button"
                        disabled={!isConnected || isJoiningLobby}
                        onClick={() => void handleJoinMatchFromPage()}
                        className="inline-flex items-center gap-2 rounded-xl bg-cipher-500 px-5 py-3 font-display text-sm font-bold text-obsidian-950 transition hover:bg-cipher-400 disabled:opacity-50"
                      >
                        <UserPlus className="h-4 w-4" />
                        <span>
                          {isJoiningLobby
                            ? "Joining Lobby..."
                            : isConnected
                              ? "Join This Heist"
                              : "Connect Wallet to Join"}
                        </span>
                      </button>
                    )}

                    {isCreator && match.players.length >= 2 && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void startMultiplayerMatch()}
                        className="inline-flex items-center gap-2 rounded-xl bg-vault-500 px-5 py-3 font-display text-sm font-bold text-obsidian-950 shadow-vault-glow transition hover:bg-vault-400 disabled:opacity-50"
                      >
                        <Play className="h-4 w-4" />
                        <span>
                          {isBusy
                            ? "Seeding Encrypted Vaults..."
                            : "Start Multiplayer Heist"}
                        </span>
                      </button>
                    )}

                    {isCreator && match.players.length < 2 && (
                      <span className="inline-flex items-center rounded-xl border border-slate-800 bg-obsidian-950 px-4 py-3 font-mono text-xs text-slate-400">
                        Waiting for at least 1 more operative to join ({shortAddr(match.creator)} is ready)
                      </span>
                    )}
                  </div>

                  {(lobbyError || actionError) && (
                    <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 font-mono text-xs text-rose-300">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{lobbyError || actionError}</span>
                    </div>
                  )}
                </section>

                <SessionKeyPanel
                  sessionAddress={session.sessionAddress}
                  useSessionKey={session.useSessionKey}
                  setUseSessionKey={session.setUseSessionKey}
                  sessionBalance={session.sessionBalance}
                  formattedSessionBalance={session.formattedSessionBalance}
                  isSessionFunded={session.isSessionFunded}
                  isSessionAuthorizedOnChain={session.isSessionAuthorizedOnChain}
                  onChainSessionKey={session.onChainSessionKey}
                  delegationStatus={session.delegationStatus}
                  expectedChainId={activeChain.id}
                  storageError={session.storageError}
                  archiveError={session.archiveError}
                  webLocksAvailable={session.webLocksAvailable}
                  unresolvedOperations={session.unresolvedOperations}
                  retiredKeys={session.retiredKeys}
                  isWrongNetwork={session.isWrongNetwork}
                  isFunding={session.isFunding}
                  isRevoking={session.isRevoking}
                  isSweeping={session.isSweeping}
                  isRotating={session.isRotating}
                  isOperationBusy={session.isOperationBusy}
                  isDeployed={isDeployed}
                  onFundSession={() => session.fundSessionIfNeeded({ force: true })}
                  onRevokeKey={() => session.revokeSessionKey()}
                  onSweepFunds={(confirmed) => session.sweepSessionFunds(confirmed)}
                  onSweepRetiredKey={(addr, confirmed) =>
                    session.sweepRetiredSessionKey(addr, confirmed)
                  }
                  onAcknowledgePendingOp={session.acknowledgePendingOperation}
                  onRotateKey={(opts) => session.rotateSessionKey(opts)}
                  onRefreshStatus={session.refreshSessionStatus}
                />
              </div>
            )}

            {/* ACTIVE OR FINISHED ARENA LAYOUT */}
            {match.status !== 0 && (
              <div className="grid gap-6 lg:grid-cols-12">
                {/* Left / Main Arena Column */}
                <div className="space-y-6 lg:col-span-8">
                  {match.status === 2 && (
                    <EndgamePodium
                      matchId={match.id}
                      finalScores={finalScores}
                      cLootBalance={privateHud.cLootBalance}
                      cLootBalanceHandle={cLootBalanceHandle}
                      heistLootTokenAddress={heistLootTokenAddress}
                      isPlayerInMatch={isPlayerInMatch}
                      isDecrypting={relayer.isDecrypting || isBusy}
                      onUnlockPrivateHud={async () => {
                        await unlockPrivateState();
                      }}
                      onOpenCipherInspector={() => setIsInspectorOpen(true)}
                    />
                  )}

                  {/* 3 Vault Cards */}
                  {currentTurnVaults && (
                    <section>
                      <div className="mb-3 flex items-center justify-between font-mono text-xs">
                        <span className="uppercase tracking-wider text-slate-400">
                          {match.status === 1
                            ? `Turn ${match.currentTurn} Target Vaults`
                            : "Turn 5 Final Vault Board"}
                        </span>
                        <span className="text-cipher-400">
                          {match.status === 1
                            ? "Select 1 Vault to Raid"
                            : "Match Settled"}
                        </span>
                      </div>

                      <div className="grid gap-4 md:grid-cols-3">
                        <VaultCard
                          vaultId={1}
                          goldValue={currentTurnVaults.publicVaults[0]}
                          selected={selectedVault === 1}
                          disabled={
                            match.status !== 1 ||
                            !isPlayerInMatch ||
                            hasPlayerSubmitted ||
                            isBusy
                          }
                          onSelect={setSelectedVault}
                          currentTurn={currentTurnVaults.turn}
                          matchActive={match.status === 1}
                          isPlayerInMatch={isPlayerInMatch}
                          hasPlayerSubmitted={hasPlayerSubmitted}
                          scannerUsed={Boolean(playerState?.scannerUsed)}
                          scannedTurn={privateHud.scannedTurn}
                          scannedMysteryLoot={privateHud.scannedMysteryLoot}
                        />

                        <VaultCard
                          vaultId={2}
                          goldValue={currentTurnVaults.publicVaults[1]}
                          selected={selectedVault === 2}
                          disabled={
                            match.status !== 1 ||
                            !isPlayerInMatch ||
                            hasPlayerSubmitted ||
                            isBusy
                          }
                          onSelect={setSelectedVault}
                          currentTurn={currentTurnVaults.turn}
                          matchActive={match.status === 1}
                          isPlayerInMatch={isPlayerInMatch}
                          hasPlayerSubmitted={hasPlayerSubmitted}
                          scannerUsed={Boolean(playerState?.scannerUsed)}
                          scannedTurn={privateHud.scannedTurn}
                          scannedMysteryLoot={privateHud.scannedMysteryLoot}
                        />

                        <VaultCard
                          vaultId={3}
                          mysteryHandle={currentTurnVaults.mysteryVaultHandle}
                          selected={selectedVault === 3}
                          disabled={
                            match.status !== 1 ||
                            !isPlayerInMatch ||
                            hasPlayerSubmitted ||
                            isBusy
                          }
                          onSelect={setSelectedVault}
                          currentTurn={currentTurnVaults.turn}
                          matchActive={match.status === 1}
                          isPlayerInMatch={isPlayerInMatch}
                          hasPlayerSubmitted={hasPlayerSubmitted}
                          scannerUsed={Boolean(playerState?.scannerUsed)}
                          scannedTurn={resolvedScannedTurn}
                          scannedMysteryLoot={privateHud.scannedMysteryLoot}
                          revealedMysteryLoot={revealedMysteryOnCurrentTurn}
                          isScanning={isScanning}
                          isBusy={isBusy}
                          scannerRecoveryStatus={scannerRecovery.status}
                          scannerRecoveryError={scannerRecovery.error}
                          canResumeScannerRecovery={scannerRecovery.canResume}
                          scannerChunksScanned={scannerRecovery.chunksScanned}
                          onDeployScanner={handleDeployScanner}
                          onUnlockHud={async () => {
                            await unlockPrivateState();
                          }}
                          onResumeScannerRecovery={async () => {
                            await resumeScannerRecovery();
                          }}
                          onRecoverScannerByTxHash={async (txHash) =>
                            recoverScannerFromTxHash(txHash)
                          }
                        />
                      </div>
                    </section>
                  )}

                  {/* Action Console (Active Matches Only) */}
                  {match.status === 1 && (
                    <ActionConsole
                      selectedVault={selectedVault}
                      onSelectVault={setSelectedVault}
                      bidAmount={bidAmount}
                      onBidChange={setBidAmount}
                      maxEnergy={maxEnergy}
                      useSmokeBomb={useSmokeBomb}
                      onToggleSmokeBomb={setUseSmokeBomb}
                      smokeBombAlreadyUsed={privateHud.smokeBombUsed}
                      publicVaults={currentTurnVaults?.publicVaults}
                      scannedMysteryLoot={privateHud.scannedMysteryLoot}
                      scannedCurrentTurn={
                        resolvedScannedTurn === match.currentTurn
                      }
                      currentTurn={match.currentTurn}
                      isBusy={isBusy}
                      isPlayerInMatch={isPlayerInMatch}
                      hasPlayerSubmitted={hasPlayerSubmitted}
                      executionPhase={executionPhase}
                      actionError={actionError}
                      lastTxHash={lastTxHash}
                      chainId={activeChain.id}
                      usingSessionKey={usingSessionKey}
                      onLockMove={handleLockMove}
                    />
                  )}

                  {/* Resolved Turn History Strip */}
                  {turnSummaries.length > 0 && (
                    <section className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5">
                      <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
                        <div className="flex items-center gap-2">
                          <History className="h-4 w-4 text-cipher-400" />
                          <h3 className="font-display text-sm font-bold text-slate-100">
                            Resolved Turn Ledger (Public Outcomes Only)
                          </h3>
                        </div>
                        <span className="font-mono text-[10px] text-slate-400">
                          Click any turn to open recap
                        </span>
                      </div>

                      <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                        {turnSummaries.map((summary) => (
                          <button
                            key={summary.turn}
                            type="button"
                            onClick={() => setActiveRecapTurn(summary.turn)}
                            className="rounded-xl border border-slate-800 bg-obsidian-950/90 p-3.5 text-left transition hover:border-cipher-500/45"
                          >
                            <div className="flex items-center justify-between font-mono text-xs">
                              <span className="font-bold text-slate-100">
                                Turn {summary.turn}
                              </span>
                              <span className="inline-flex items-center gap-1 text-[11px] text-cipher-400">
                                <Eye className="h-3 w-3" />
                                <span>Recap</span>
                              </span>
                            </div>
                            <div className="mt-2 space-y-1 font-mono text-[11px] text-slate-400">
                              <div>
                                Mystery V3:{" "}
                                <span className="text-cipher-300">
                                  {summary.revealedMysteryLoot} Gold
                                </span>
                              </div>
                              <div className="truncate">
                                Winners:{" "}
                                <span className="text-slate-200">
                                  {summary.vaultOutcomes
                                    .map((o) =>
                                      o.status === "smoke_cancelled"
                                        ? `V${o.vaultId}:Smoke`
                                        : o.winnerIsCurrentUser
                                          ? `V${o.vaultId}:You`
                                          : o.winnerIsShadowBot
                                            ? `V${o.vaultId}:Bot`
                                            : o.winnerAddress
                                              ? `V${o.vaultId}:${o.winnerAddress.slice(0, 5)}`
                                              : `V${o.vaultId}:—`
                                    )
                                    .join(" · ")}
                                </span>
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    </section>
                  )}
                </div>

                {/* Right Sidebar: EnergyMeter, Rival Roster & Session Key */}
                <aside className="space-y-4 lg:col-span-4">
                  <EnergyMeter
                    currentUser={address}
                    players={match.players}
                    matchStatus={match.status}
                    isPlayerInMatch={isPlayerInMatch}
                    playerState={playerState}
                    playerStatesByAddress={playerStatesByAddress}
                    submittedByPlayer={submittedByPlayer}
                    privateHud={privateHud}
                    hasCachedDecryptSession={relayer.hasCachedDecryptSession}
                    isDecrypting={relayer.isDecrypting || isBusy}
                    onUnlockPrivateHud={async () => {
                      await unlockPrivateState();
                    }}
                    onLockPrivateHud={lockPrivateHud}
                  />

                  <SessionKeyPanel
                    sessionAddress={session.sessionAddress}
                    useSessionKey={session.useSessionKey}
                    setUseSessionKey={session.setUseSessionKey}
                    sessionBalance={session.sessionBalance}
                    formattedSessionBalance={session.formattedSessionBalance}
                    isSessionFunded={session.isSessionFunded}
                    isSessionAuthorizedOnChain={
                      session.isSessionAuthorizedOnChain
                    }
                    onChainSessionKey={session.onChainSessionKey}
                    delegationStatus={session.delegationStatus}
                    expectedChainId={activeChain.id}
                    storageError={session.storageError}
                    archiveError={session.archiveError}
                    webLocksAvailable={session.webLocksAvailable}
                    unresolvedOperations={session.unresolvedOperations}
                    retiredKeys={session.retiredKeys}
                    isWrongNetwork={session.isWrongNetwork}
                    isFunding={session.isFunding}
                    isRevoking={session.isRevoking}
                    isSweeping={session.isSweeping}
                    isRotating={session.isRotating}
                    isOperationBusy={session.isOperationBusy}
                    isDeployed={isDeployed}
                    onFundSession={() =>
                      session.fundSessionIfNeeded({ force: true })
                    }
                    onRevokeKey={() => session.revokeSessionKey()}
                    onSweepFunds={(confirmed) =>
                      session.sweepSessionFunds(confirmed)
                    }
                    onSweepRetiredKey={(addr, confirmed) =>
                      session.sweepRetiredSessionKey(addr, confirmed)
                    }
                    onAcknowledgePendingOp={session.acknowledgePendingOperation}
                    onRotateKey={(opts) => session.rotateSessionKey(opts)}
                    onRefreshStatus={session.refreshSessionStatus}
                  />
                </aside>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Post-Turn Animated Selective Reveal Modal */}
      <TurnRecapModal
        summary={activeRecapSummary}
        onClose={() => setActiveRecapTurn(null)}
      />

      {/* Judge Mode: Sepolia Explorer vs Zama fhEVM Inspector */}
      {match && matchId !== null && (
        <CipherInspector
          isOpen={isInspectorOpen}
          onClose={() => setIsInspectorOpen(false)}
          chainId={activeChain.id}
          matchId={matchId}
          currentTurn={match.currentTurn}
          vaultHeistAddress={vaultHeistAddress}
          heistLootTokenAddress={heistLootTokenAddress}
          players={match.players}
          currentTurnVaults={currentTurnVaults}
          playerStatesByAddress={playerStatesByAddress}
          currentTurnMovesByAddress={currentTurnMovesByAddress}
          resolvedTurnsRaw={resolvedTurnsRaw}
          finalScoreHandles={finalScoreHandles}
          cLootBalanceHandle={cLootBalanceHandle}
        />
      )}
    </div>
  );
}
