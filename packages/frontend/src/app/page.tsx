"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Cpu,
  EyeOff,
  Lock,
  Shield,
  Sparkles,
  Users,
} from "lucide-react";
import { parseEventLogs } from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { HeistHeader } from "@/components/HeistHeader";
import { LobbyList } from "@/components/LobbyList";
import { SessionKeyPanel } from "@/components/SessionKeyPanel";
import { useSessionSigner } from "@/hooks/useSessionSigner";
import { useVaultLobbies } from "@/hooks/useVaultLobbies";
import { VAULT_HEIST_ABI } from "@/lib/contracts";
import {
  assertTransactionReady,
  validateWalletNetworkContext,
} from "@/lib/networkGuard";
import { writePersistedMatchAnchor } from "@/lib/scannerRecovery";
import {
  ACTIVE_CHAIN,
  CHAIN_CONFIG_ERROR,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";

export default function LobbyPage() {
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

  const vaultHeistAddress = getVaultHeistAddress(activeChain.id);
  const isDeployed = isContractDeployed(vaultHeistAddress);

  const getLatestTxContext = () => ({
    isConnected: isConnectedRef.current,
    address: addressRef.current,
    walletChainId: walletChainIdRef.current,
    expectedChainId: activeChain.id,
    expectedChainName: activeChain.name,
    contractAddress: vaultHeistAddress,
    requireDeployedContract: true,
    configError: CHAIN_CONFIG_ERROR,
  });

  const session = useSessionSigner();
  const lobbies = useVaultLobbies();

  const [pendingAction, setPendingAction] = useState<
    "solo" | "multiplayer" | "join" | "start" | null
  >(null);
  const [pendingMatchId, setPendingMatchId] = useState<bigint | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [createdMatchId, setCreatedMatchId] = useState<bigint | null>(null);

  const ensurePreFlight = (): boolean => {
    setErrorMessage(null);
    setStatusMessage(null);
    const validation = validateWalletNetworkContext(getLatestTxContext());
    if (!validation.ok) {
      setErrorMessage(validation.message);
      return false;
    }
    return true;
  };

  const handleCreateMatch = async (vsShadowBot: boolean) => {
    if (!ensurePreFlight()) return;
    assertTransactionReady(getLatestTxContext);

    setPendingAction(vsShadowBot ? "solo" : "multiplayer");
    setCreatedMatchId(null);

    try {
      const authResult = await session.executeMatchAuthorization({
        onBeforeFund: () => {
          setStatusMessage("1/2 Checking ephemeral session key gas balance...");
        },
        onBeforeSubmit: () => {
          setStatusMessage(
            vsShadowBot
              ? "2/2 Launching Instant Solo Heist vs. Shadow Bot..."
              : "2/2 Opening Multiplayer Lobby on-chain..."
          );
        },
        submitMatchTx: ({ account, chainId, sessionKeyArg }) =>
          writeContractAsync({
            account,
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "createMatch",
            args: [vsShadowBot, sessionKeyArg],
            chainId,
          }),
        waitForReceipt: async (hash) => {
          if (!publicClient) return undefined;
          return publicClient.waitForTransactionReceipt({ hash });
        },
      });

      let newMatchId: bigint | null = null;
      const receipt = authResult.receipt;
      if (receipt) {
        const contractLogs = receipt.logs.filter(
          (log) =>
            log.removed !== true &&
            log.address.toLowerCase() === vaultHeistAddress.toLowerCase()
        );
        const logs = parseEventLogs({
          abi: VAULT_HEIST_ABI,
          eventName: "MatchCreated",
          logs: contractLogs,
        });
        if (logs[0]?.args.matchId !== undefined) {
          newMatchId = logs[0].args.matchId;
          setCreatedMatchId(newMatchId);
          writePersistedMatchAnchor({
            chainId: activeChain.id,
            contractAddress: vaultHeistAddress,
            matchId: newMatchId,
            createdBlockNumber: receipt.blockNumber,
            createdBlockHash: receipt.blockHash,
            createdTxHash: receipt.transactionHash,
          });
        }
      }

      await lobbies.refetch();

      setStatusMessage(
        newMatchId !== null
          ? vsShadowBot
            ? `Solo Heist #${newMatchId.toString()} armed and active!`
            : `Multiplayer Lobby #${newMatchId.toString()} opened — waiting for crew!`
          : "Match created on-chain."
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to create match."
      );
      setStatusMessage(null);
    } finally {
      setPendingAction(null);
    }
  };

  const handleJoinMatch = async (matchId: bigint) => {
    if (!ensurePreFlight()) return;
    assertTransactionReady(getLatestTxContext);

    setPendingAction("join");
    setPendingMatchId(matchId);

    try {
      await session.executeMatchAuthorization({
        onBeforeFund: () => {
          setStatusMessage("1/2 Checking ephemeral session key gas balance...");
        },
        onBeforeSubmit: () => {
          setStatusMessage(`2/2 Joining Lobby #${matchId.toString()}...`);
        },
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

      await lobbies.refetch();
      setCreatedMatchId(matchId);
      setStatusMessage(`Joined Lobby #${matchId.toString()} successfully.`);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to join lobby."
      );
      setStatusMessage(null);
    } finally {
      setPendingAction(null);
      setPendingMatchId(null);
    }
  };

  const handleStartMatch = async (matchId: bigint) => {
    if (!ensurePreFlight()) return;

    setPendingAction("start");
    setPendingMatchId(matchId);

    try {
      setStatusMessage(`Starting Multiplayer Heist #${matchId.toString()}...`);
      const res = await session.writeWithSessionKey({
        functionName: "startMultiplayerMatch",
        args: [matchId],
      });

      await lobbies.refetch();
      setCreatedMatchId(matchId);
      setStatusMessage(
        `Heist #${matchId.toString()} started via ${
          res.signerMode === "session" ? "zero-popup session key" : "connected wallet"
        }!`
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to start match."
      );
      setStatusMessage(null);
    } finally {
      setPendingAction(null);
      setPendingMatchId(null);
    }
  };

  const isBusy = pendingAction !== null;

  return (
    <div className="heist-grid-bg min-h-screen">
      <HeistHeader
        useSessionKey={session.useSessionKey}
        isSessionFunded={session.isSessionFunded}
        isSessionAuthorizedOnChain={session.isSessionAuthorizedOnChain}
      />

      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {!isDeployed && (
          <div className="mb-6 flex items-start gap-3 rounded-2xl border border-vault-500/40 bg-vault-500/10 p-4 text-sm text-vault-200">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-vault-400" />
            <div>
              <p className="font-medium text-vault-300">
                Contract address not yet populated for {activeChain.name} (#
                {activeChain.id})
              </p>
              <p className="mt-1 font-mono text-xs text-vault-200/80">
                Run deployment to update{" "}
                <code className="text-white">src/lib/contracts.ts</code> or provide{" "}
                <code className="text-white">NEXT_PUBLIC_VAULT_HEIST_ADDRESS</code>.
              </p>
            </div>
          </div>
        )}

        {/* Hero / Tactical Briefing */}
        <motion.section
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35 }}
          className="relative overflow-hidden rounded-3xl border border-slate-800/90 bg-obsidian-900/85 p-6 shadow-2xl backdrop-blur sm:p-8"
        >
          <div className="flex flex-col justify-between gap-8 lg:flex-row lg:items-end">
            <div className="max-w-2xl">
              <div className="inline-flex items-center gap-2 rounded-full border border-cipher-500/35 bg-cipher-500/10 px-3 py-1 font-mono text-xs text-cipher-400">
                <Lock className="h-3.5 w-3.5" />
                <span>ZAMA FHEVM // END-TO-END ENCRYPTED BIDS</span>
              </div>

              <h1 className="mt-4 font-display text-3xl font-bold tracking-tight text-slate-50 sm:text-4xl">
                Outbid Rivals in the Dark.{" "}
                <span className="text-vault-400">Crack the Mystery Vault.</span>
              </h1>

              <p className="mt-3 text-sm leading-relaxed text-slate-300 sm:text-base">
                5 turns. 3 vaults. Your remaining{" "}
                <span className="font-mono text-cipher-400">euint16</span> Energy,
                target selection, and Smoke Bomb bluff stay homomorphically
                encrypted on-chain—never exposed to rivals or mempool sniffers.
              </p>

              <div className="mt-5 flex flex-wrap gap-2.5 font-mono text-[11px]">
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-obsidian-950/90 px-2.5 py-1.5 text-slate-300">
                  <EyeOff className="h-3.5 w-3.5 text-cipher-400" />
                  100 Encrypted Energy
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-obsidian-950/90 px-2.5 py-1.5 text-slate-300">
                  <Cpu className="h-3.5 w-3.5 text-vault-400" />
                  FHE Mystery Vault (20–109 Gold)
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-obsidian-950/90 px-2.5 py-1.5 text-slate-300">
                  <Shield className="h-3.5 w-3.5 text-cipher-400" />
                  ERC-7984 cLOOT Payouts
                </span>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 rounded-2xl border border-slate-800 bg-obsidian-950/90 p-4 font-mono text-xs">
              <div>
                <div className="text-slate-400">TURNS</div>
                <div className="mt-1 text-lg font-bold text-slate-100">05</div>
              </div>
              <div>
                <div className="text-slate-400">VAULTS</div>
                <div className="mt-1 text-lg font-bold text-vault-400">03</div>
              </div>
              <div>
                <div className="text-slate-400">MATCHES</div>
                <div className="mt-1 text-lg font-bold text-cipher-400">
                  {Math.max(0, Number(lobbies.nextMatchId) - 1)}
                </div>
              </div>
            </div>
          </div>

          {/* Primary Launch Cards */}
          <div className="mt-8 grid gap-4 md:grid-cols-2">
            {/* Primary CTA: Solo vs Shadow Bot */}
            <div className="group relative flex flex-col justify-between rounded-2xl border border-vault-500/45 bg-gradient-to-br from-vault-500/15 via-obsidian-950/95 to-obsidian-950 p-6 shadow-vault-glow transition hover:border-vault-400/75">
              <div>
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-vault-500/40 bg-vault-500/15 px-2.5 py-1 font-mono text-[11px] font-semibold text-vault-300">
                    <Sparkles className="h-3.5 w-3.5" />
                    INSTANT START
                  </span>
                  <Bot className="h-6 w-6 text-vault-400" />
                </div>
                <h2 className="mt-4 font-display text-xl font-bold text-slate-50">
                  Solo Tactical Heist
                </h2>
                <p className="mt-1.5 text-sm text-slate-300">
                  Go head-to-head against the on-chain FHE Shadow Bot. Starts
                  immediately with zero waiting room.
                </p>
              </div>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleCreateMatch(true)}
                className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-vault-500 px-5 py-3.5 font-display text-sm font-bold text-obsidian-950 shadow-lg transition hover:bg-vault-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Bot className="h-4 w-4" />
                <span>
                  {pendingAction === "solo"
                    ? "Deploying Solo Heist..."
                    : "Play Instant Solo Heist (vs. Onchain Shadow Bot)"}
                </span>
              </button>
            </div>

            {/* Secondary CTA: Create Multiplayer Lobby */}
            <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-obsidian-950/90 p-6 transition hover:border-cipher-500/50">
              <div>
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-cipher-500/35 bg-cipher-500/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-cipher-400">
                    <Users className="h-3.5 w-3.5" />
                    2–4 PLAYERS
                  </span>
                  <Users className="h-6 w-6 text-cipher-400" />
                </div>
                <h2 className="mt-4 font-display text-xl font-bold text-slate-50">
                  Multiplayer Vault Table
                </h2>
                <p className="mt-1.5 text-sm text-slate-300">
                  Open a public 2–4 player lobby. Auto-starts at 4 players, or
                  launch manually once 2+ operatives join.
                </p>
              </div>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleCreateMatch(false)}
                className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cipher-500/50 bg-cipher-500/15 px-5 py-3.5 font-display text-sm font-bold text-cipher-300 transition hover:bg-cipher-500/25 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Users className="h-4 w-4" />
                <span>
                  {pendingAction === "multiplayer"
                    ? "Opening Multiplayer Lobby..."
                    : "Create Multiplayer Lobby (2–4 Players)"}
                </span>
              </button>
            </div>
          </div>

          {/* Transaction / Error Feedback */}
          {(statusMessage || errorMessage) && (
            <div className="mt-5 space-y-2">
              {statusMessage && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cipher-500/40 bg-cipher-500/10 px-4 py-3 font-mono text-xs text-cipher-300">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-cipher-400" />
                    <span>{statusMessage}</span>
                  </div>
                  {createdMatchId !== null && (
                    <Link
                      href={`/match/${createdMatchId.toString()}`}
                      className="inline-flex items-center gap-1 rounded-lg bg-cipher-500 px-3 py-1.5 font-semibold text-obsidian-950 transition hover:bg-cipher-400"
                    >
                      <span>Enter Heist #{createdMatchId.toString()}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  )}
                </div>
              )}

              {errorMessage && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 font-mono text-xs text-rose-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <span className="break-words">{errorMessage}</span>
                </div>
              )}
            </div>
          )}
        </motion.section>

        {/* Lower Command Grid: Open Lobbies + Ephemeral Session Key */}
        <div className="mt-8 grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <LobbyList
              matches={lobbies.matches}
              openMultiplayerMatches={lobbies.openMultiplayerMatches}
              activeMatches={lobbies.activeMatches}
              isDeployed={lobbies.isDeployed}
              isLoading={lobbies.isLoading}
              isFetching={lobbies.isFetching}
              pendingMatchId={pendingMatchId}
              onRefresh={() => void lobbies.refetch()}
              onJoinMatch={handleJoinMatch}
              onStartMatch={handleStartMatch}
            />
          </div>

          <div>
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
        </div>
      </main>
    </div>
  );
}
