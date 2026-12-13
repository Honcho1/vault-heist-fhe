"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Hash, type Hex } from "viem";
import {
  useAccount,
  usePublicClient,
  useWriteContract,
} from "wagmi";
import {
  HEIST_LOOT_TOKEN_ABI,
  VAULT_HEIST_ABI,
  type EvmAddress,
} from "@/lib/contracts";
import {
  ACTIVE_CHAIN,
  CHAIN_CONFIG_ERROR,
  getHeistLootTokenAddress,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";
import {
  assertTransactionReady,
  type WalletNetworkContext,
} from "@/lib/networkGuard";
import { createVisibilityAwarePoller } from "@/lib/rpcPolling";
import {
  isZeroHandle,
  readClearBoolean,
  readClearNumber,
  useFheRelayer,
  type PrivateHandleRequest,
} from "@/hooks/useFheRelayer";
import {
  buildEmptyPrivateHudState,
  runPostMovePrivateRefresh,
  withCancellationAwareRetry,
} from "@/lib/decryptSession";
import { parsePositiveUint256MatchId } from "@/lib/matchId";
import {
  MIN_TX_GAS_BALANCE,
  useSessionSigner,
} from "@/hooks/useSessionSigner";
import type { MatchStatusCode, VaultMatch } from "@/hooks/useVaultLobbies";
import {
  clearPersistedScannerMetadata,
  clearPersistedScannerRecoveryCursor,
  decodeScannerActivatedFromLog,
  decodeScannerActivatedFromReceipt,
  pollVaultHeistEventsStep,
  readPersistedScannerMetadata,
  recoverScannerMetadataBounded,
  recoverScannerMetadataFromTxHash,
  resolveScannedMysteryHandle,
  verifyScannerMetadataAgainstChain,
  WATCHED_VAULT_HEIST_EVENT_NAMES,
  writePersistedMatchAnchor,
  writePersistedScannerMetadata,
  type PersistedScannerMetadata,
  type ScannerIdentity,
  type ScannerRecoveryClient,
  type ScannerRecoveryResult,
} from "@/lib/scannerRecovery";

export const MAX_HEIST_TURNS = 5;
export const STARTING_HEIST_ENERGY = 100;
export const SMOKE_CANCELLED_CODE = 99;
export const SHADOW_BOT_ADDRESS =
  "0x000000000000000000000000000000000000b071" as EvmAddress;

export type HeistExecutionPhase =
  | "idle"
  | "encrypting"
  | "executing"
  | "decrypting"
  | "error";

export const EXECUTION_PHASE_LABELS: Record<HeistExecutionPhase, string> = {
  idle: "",
  encrypting: "Encrypting Proof...",
  executing: "Homomorphic Execution on Sepolia...",
  decrypting: "Decrypting Outcome...",
  error: "Execution Failed",
};

export interface TurnVaultSnapshot {
  turn: number;
  publicVaults: [number, number];
  mysteryVaultHandle: Hex;
}

export interface PlayerEncryptedState {
  encryptedEnergyHandle: Hex;
  encryptedLootHandle: Hex;
  hasUsedSmokeHandle: Hex;
  scannerUsed: boolean;
  joined: boolean;
}

export interface TurnMoveHandles {
  targetVaultHandle: Hex;
  validBidHandle: Hex;
  validSmokeHandle: Hex;
}

export interface DecryptedPlayerHud {
  energy: number | null;
  loot: number | null;
  smokeBombUsed: boolean | null;
  scannedTurn: number | null;
  scannedMysteryLoot: number | null;
  cLootBalance: number | null;
}

export interface VaultOutcome {
  vaultId: 1 | 2 | 3;
  lootValue: number;
  winnerCode: number;
  status: "empty_or_tie" | "won" | "smoke_cancelled";
  winnerAddress: EvmAddress | null;
  winnerIsShadowBot: boolean;
  winnerIsCurrentUser: boolean;
}

export interface DecryptedTurnSummary {
  turn: number;
  publicVaults: [number, number];
  revealedMysteryLoot: number;
  vaultWinnerCodes: [number, number, number];
  vaultOutcomes: [VaultOutcome, VaultOutcome, VaultOutcome];
}

export interface DecryptedFinalScore {
  player: EvmAddress;
  score: number;
  rank: number;
  isShadowBot: boolean;
  isCurrentUser: boolean;
}

export interface RawResolvedTurnHandles {
  turn: number;
  publicVaults: [number, number];
  vaultWinnerCodeHandles: [Hex, Hex, Hex];
  revealedMysteryLootHandle: Hex;
}

export interface RawFinalScoreHandles {
  players: readonly EvmAddress[];
  scoreHandles: readonly Hex[];
}

export interface VaultHeistOnChainSnapshot {
  match: VaultMatch;
  currentTurnVaults: TurnVaultSnapshot | null;
  playerState: PlayerEncryptedState | null;
  playerStatesByAddress: Record<string, PlayerEncryptedState>;
  currentTurnMovesByAddress: Record<string, TurnMoveHandles>;
  submittedByPlayer: Record<string, boolean>;
  resolvedTurns: RawResolvedTurnHandles[];
  finalScoreHandles: RawFinalScoreHandles | null;
  cLootBalanceHandle: Hex | null;
  scannedTurnFromLogs: number | null;
  scannedMysteryHandle: Hex | null;
}

export interface ScanMysteryVaultResult {
  hash: Hash;
  signerMode: "session" | "wallet";
  turn: number;
  mysteryLoot: number | null;
}

export interface LockHeistMoveResult {
  hash: Hash;
  signerMode: "session" | "wallet";
  turn: number;
  turnResolved: boolean;
  roundSummary: DecryptedTurnSummary | null;
}

export interface UseVaultHeistOptions {
  /** Polling interval in ms while match is Waiting/Active. Defaults to 4000ms. */
  pollIntervalMs?: number;
}

export type ScannerRecoveryStatus =
  | "idle"
  | "not_needed"
  | "recovering"
  | "recovered"
  | "unavailable"
  | "error";

export interface ScannerRecoveryUiState {
  status: ScannerRecoveryStatus;
  metadata: PersistedScannerMetadata | null;
  mysteryHandle: Hex | null;
  error: string | null;
  canResume: boolean;
  chunksScanned: number;
  remainingBlocks: bigint;
}

const INITIAL_SCANNER_RECOVERY_STATE: ScannerRecoveryUiState = {
  status: "idle",
  metadata: null,
  mysteryHandle: null,
  error: null,
  canResume: false,
  chunksScanned: 0,
  remainingBlocks: 0n,
};

function normalizeMatchId(
  matchId: bigint | number | string | null | undefined
): bigint | null {
  return parsePositiveUint256MatchId(matchId);
}

function buildVaultOutcomes(
  publicVaults: [number, number],
  revealedMysteryLoot: number,
  winnerCodes: [number, number, number],
  players: readonly EvmAddress[],
  currentUser?: EvmAddress
): [VaultOutcome, VaultOutcome, VaultOutcome] {
  const vaultLoots: [number, number, number] = [
    publicVaults[0],
    publicVaults[1],
    revealedMysteryLoot,
  ];
  const vaultIds: [1, 2, 3] = [1, 2, 3];

  return vaultIds.map((vaultId, index) => {
    const code = winnerCodes[index];
    const lootValue = vaultLoots[index];

    if (code === SMOKE_CANCELLED_CODE) {
      return {
        vaultId,
        lootValue,
        winnerCode: code,
        status: "smoke_cancelled",
        winnerAddress: null,
        winnerIsShadowBot: false,
        winnerIsCurrentUser: false,
      };
    }

    if (code >= 1 && code <= players.length) {
      const winnerAddress = players[code - 1];
      return {
        vaultId,
        lootValue,
        winnerCode: code,
        status: "won",
        winnerAddress,
        winnerIsShadowBot:
          winnerAddress.toLowerCase() === SHADOW_BOT_ADDRESS.toLowerCase(),
        winnerIsCurrentUser: Boolean(
          currentUser &&
            winnerAddress.toLowerCase() === currentUser.toLowerCase()
        ),
      };
    }

    return {
      vaultId,
      lootValue,
      winnerCode: code,
      status: "empty_or_tie",
      winnerAddress: null,
      winnerIsShadowBot: false,
      winnerIsCurrentUser: false,
    };
  }) as [VaultOutcome, VaultOutcome, VaultOutcome];
}

export function useVaultHeist(
  rawMatchId: bigint | number | string | null | undefined,
  options?: UseVaultHeistOptions
) {
  const pollIntervalMs = options?.pollIntervalMs ?? 4000;
  const matchId = useMemo(() => normalizeMatchId(rawMatchId), [rawMatchId]);

  const { address, isConnected, chainId: walletChainId } = useAccount();
  const activeChain = ACTIVE_CHAIN;
  const publicClient = usePublicClient({ chainId: activeChain.id });
  const queryClient = useQueryClient();
  const { writeContractAsync } = useWriteContract();

  const addressRef = useRef(address);
  const isConnectedRef = useRef(isConnected);
  const walletChainIdRef = useRef(walletChainId);
  addressRef.current = address;
  isConnectedRef.current = isConnected;
  walletChainIdRef.current = walletChainId;

  const vaultHeistAddress = useMemo(
    () => getVaultHeistAddress(activeChain.id),
    [activeChain.id]
  );
  const heistLootTokenAddress = useMemo(
    () => getHeistLootTokenAddress(activeChain.id),
    [activeChain.id]
  );
  const isDeployed = isContractDeployed(vaultHeistAddress);

  const getLatestTxContext = useCallback(
    (): WalletNetworkContext => ({
      isConnected: isConnectedRef.current,
      address: addressRef.current,
      walletChainId: walletChainIdRef.current,
      expectedChainId: activeChain.id,
      expectedChainName: activeChain.name,
      contractAddress: vaultHeistAddress,
      requireDeployedContract: true,
      configError: CHAIN_CONFIG_ERROR,
    }),
    [activeChain.id, activeChain.name, vaultHeistAddress]
  );

  const session = useSessionSigner();
  const relayer = useFheRelayer({ autoInit: true });

  const [executionPhase, setExecutionPhase] =
    useState<HeistExecutionPhase>("idle");
  const [executionDetail, setExecutionDetail] = useState<string>("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<Hash | null>(null);

  const [privateHud, setPrivateHud] = useState<DecryptedPlayerHud>(
    buildEmptyPrivateHudState
  );
  const [decryptedTurns, setDecryptedTurns] = useState<
    Record<number, DecryptedTurnSummary>
  >({});
  const [finalScores, setFinalScores] = useState<DecryptedFinalScore[] | null>(
    null
  );

  // Deduplication fingerprints so polling never re-decrypts identical ciphertext handles.
  const activeMatchKeyRef = useRef<string>("");
  const lastPrivateFingerprintRef = useRef<string>("");
  const decryptedTurnFingerprintsRef = useRef<Map<number, string>>(new Map());
  const inFlightTurnsRef = useRef<Set<number>>(new Set());
  const resolvedTurnsCacheRef = useRef<Map<number, RawResolvedTurnHandles>>(
    new Map()
  );
  const lastObservedProgressRef = useRef<{
    status: MatchStatusCode;
    currentTurn: number;
  } | null>(null);
  const lastFinalScoresFingerprintRef = useRef<string>("");
  const inFlightFinalScoresRef = useRef<boolean>(false);
  const scannedTurnLocalRef = useRef<number | null>(null);
  const scannerRecoveryAbortRef = useRef<AbortController | null>(null);
  const attemptedAutoRecoveryKeyRef = useRef<string>("");
  const verifiedMetadataKeyRef = useRef<string>("");
  const inFlightVerificationKeyRef = useRef<string>("");

  const [scannerRecovery, setScannerRecovery] =
    useState<ScannerRecoveryUiState>(INITIAL_SCANNER_RECOVERY_STATE);

  const scannerIdentity = useMemo<ScannerIdentity | null>(() => {
    if (matchId === null || !address || !isDeployed) {
      return null;
    }
    return {
      chainId: activeChain.id,
      contractAddress: vaultHeistAddress,
      matchId,
      playerAddress: address,
    };
  }, [activeChain.id, vaultHeistAddress, matchId, address, isDeployed]);

  const matchKey = `${activeChain.id}:${vaultHeistAddress.toLowerCase()}:${matchId?.toString() ?? "none"}:${address?.toLowerCase() ?? "anon"}`;

  useEffect(() => {
    scannerRecoveryAbortRef.current?.abort();
    scannerRecoveryAbortRef.current = null;

    activeMatchKeyRef.current = matchKey;
    lastPrivateFingerprintRef.current = "";
    decryptedTurnFingerprintsRef.current.clear();
    inFlightTurnsRef.current.clear();
    resolvedTurnsCacheRef.current.clear();
    lastObservedProgressRef.current = null;
    lastFinalScoresFingerprintRef.current = "";
    inFlightFinalScoresRef.current = false;
    attemptedAutoRecoveryKeyRef.current = "";
    verifiedMetadataKeyRef.current = "";
    inFlightVerificationKeyRef.current = "";

    const persisted =
      matchId !== null && address && isDeployed
        ? readPersistedScannerMetadata({
            chainId: activeChain.id,
            contractAddress: vaultHeistAddress,
            matchId,
            playerAddress: address,
          })
        : null;

    scannedTurnLocalRef.current = persisted?.turn ?? null;
    setScannerRecovery(
      persisted
        ? {
            status: "idle",
            metadata: persisted,
            mysteryHandle: null,
            error: null,
            canResume: false,
            chunksScanned: 0,
            remainingBlocks: 0n,
          }
        : INITIAL_SCANNER_RECOVERY_STATE
    );
    setPrivateHud({
      energy: null,
      loot: null,
      smokeBombUsed: null,
      scannedTurn: persisted?.turn ?? null,
      scannedMysteryLoot: null,
      cLootBalance: null,
    });
    setDecryptedTurns({});
    setFinalScores(null);
    setActionError(null);
    setExecutionPhase("idle");
    setExecutionDetail("");
  }, [matchKey, activeChain.id, vaultHeistAddress, matchId, address, isDeployed]);

  useEffect(() => {
    return () => {
      scannerRecoveryAbortRef.current?.abort();
      scannerRecoveryAbortRef.current = null;
    };
  }, []);

  const queryKey = useMemo(
    () => [
      "vault-heist-match-state",
      activeChain.id,
      vaultHeistAddress,
      matchId?.toString() ?? "none",
      address?.toLowerCase() ?? "anon",
    ],
    [activeChain.id, vaultHeistAddress, matchId, address]
  );

  const matchQuery = useQuery({
    queryKey,
    enabled: Boolean(publicClient && isDeployed && matchId !== null),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const data = query.state.data as VaultHeistOnChainSnapshot | null | undefined;
      if (data?.match.status === 2) {
        return false;
      }
      return pollIntervalMs;
    },
    queryFn: async (): Promise<VaultHeistOnChainSnapshot | null> => {
      if (!publicClient || !isDeployed || matchId === null) {
        return null;
      }

      const capturedQueryMatchKey = matchKey;

      const rawMatch = await publicClient.readContract({
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "getMatch",
        args: [matchId],
      });

      const match: VaultMatch = {
        id: rawMatch[0],
        creator: rawMatch[1],
        currentTurn: Number(rawMatch[2]),
        status: Number(rawMatch[3]) as MatchStatusCode,
        vsShadowBot: rawMatch[4],
        turnDeadline: rawMatch[5],
        players: rawMatch[6],
      };

      const resolvedTurnCount =
        match.status === 2
          ? MAX_HEIST_TURNS
          : match.status === 1
            ? Math.max(0, match.currentTurn - 1)
            : 0;

      if (activeMatchKeyRef.current === capturedQueryMatchKey) {
        const prevProgress = lastObservedProgressRef.current;
        if (
          prevProgress &&
          (match.status < prevProgress.status ||
            match.currentTurn < prevProgress.currentTurn)
        ) {
          resolvedTurnsCacheRef.current.clear();
        }
        lastObservedProgressRef.current = {
          status: match.status,
          currentTurn: match.currentTurn,
        };
        for (const cachedTurn of resolvedTurnsCacheRef.current.keys()) {
          if (cachedTurn > resolvedTurnCount) {
            resolvedTurnsCacheRef.current.delete(cachedTurn);
          }
        }
      }

      const isPlayer = Boolean(
        address &&
          match.players.some(
            (p) => p.toLowerCase() === address.toLowerCase()
          )
      );

      const currentTurnVaultsPromise =
        match.currentTurn >= 1
          ? publicClient
              .readContract({
                address: vaultHeistAddress,
                abi: VAULT_HEIST_ABI,
                functionName: "getTurnVaults",
                args: [matchId, match.currentTurn],
              })
              .then(
                (v): TurnVaultSnapshot => ({
                  turn: match.currentTurn,
                  publicVaults: [Number(v[0][0]), Number(v[0][1])],
                  mysteryVaultHandle: v[1],
                })
              )
          : Promise.resolve(null);

      const playerStatesPromise = Promise.all(
        match.players.map(async (playerAddr) => {
          const [ps, smokeHandle] = await Promise.all([
            publicClient.readContract({
              address: vaultHeistAddress,
              abi: VAULT_HEIST_ABI,
              functionName: "getPlayerState",
              args: [matchId, playerAddr],
            }),
            publicClient.readContract({
              address: vaultHeistAddress,
              abi: VAULT_HEIST_ABI,
              functionName: "hasUsedSmoke",
              args: [matchId, playerAddr],
            }),
          ]);
          const state: PlayerEncryptedState = {
            encryptedEnergyHandle: ps[0],
            encryptedLootHandle: ps[1],
            scannerUsed: ps[2],
            joined: ps[4],
            hasUsedSmokeHandle: smokeHandle,
          };
          return [playerAddr.toLowerCase(), state] as const;
        })
      ).then((entries) => Object.fromEntries(entries));

      const cLootBalancePromise =
        address && isContractDeployed(heistLootTokenAddress)
          ? publicClient
              .readContract({
                address: heistLootTokenAddress,
                abi: HEIST_LOOT_TOKEN_ABI,
                functionName: "confidentialBalanceOf",
                args: [address],
              })
              .catch(() => null)
          : Promise.resolve<Hex | null>(null);

      const submissionsPromise =
        match.status === 1 && match.currentTurn >= 1
          ? Promise.all(
              match.players.map(async (playerAddr) => {
                const submitted = await publicClient.readContract({
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: "hasSubmitted",
                  args: [matchId, match.currentTurn, playerAddr],
                });
                return [playerAddr.toLowerCase(), submitted] as const;
              })
            ).then((entries) => Object.fromEntries(entries))
          : Promise.resolve<Record<string, boolean>>({});

      const currentTurnMovesPromise =
        match.currentTurn >= 1
          ? submissionsPromise.then(async (submittedMap) => {
              const entries = await Promise.all(
                match.players.map(async (playerAddr) => {
                  const lower = playerAddr.toLowerCase();
                  if (match.status === 1 && !submittedMap[lower]) {
                    const emptyHandles: TurnMoveHandles = {
                      targetVaultHandle:
                        "0x0000000000000000000000000000000000000000000000000000000000000000",
                      validBidHandle:
                        "0x0000000000000000000000000000000000000000000000000000000000000000",
                      validSmokeHandle:
                        "0x0000000000000000000000000000000000000000000000000000000000000000",
                    };
                    return [lower, emptyHandles] as const;
                  }

                  const mv = await publicClient.readContract({
                    address: vaultHeistAddress,
                    abi: VAULT_HEIST_ABI,
                    functionName: "getTurnMove",
                    args: [matchId, match.currentTurn, playerAddr],
                  });
                  const handles: TurnMoveHandles = {
                    targetVaultHandle: mv[0],
                    validBidHandle: mv[1],
                    validSmokeHandle: mv[2],
                  };
                  return [lower, handles] as const;
                })
              );
              return Object.fromEntries(entries);
            })
          : Promise.resolve<Record<string, TurnMoveHandles>>({});

      const resolvedTurnsPromise = Promise.all(
        Array.from({ length: resolvedTurnCount }, (_, idx) => idx + 1).map(
          async (turn): Promise<RawResolvedTurnHandles> => {
            if (activeMatchKeyRef.current === capturedQueryMatchKey) {
              const cached = resolvedTurnsCacheRef.current.get(turn);
              if (cached) {
                return cached;
              }
            }

            const [vaults, summary] = await Promise.all([
              publicClient.readContract({
                address: vaultHeistAddress,
                abi: VAULT_HEIST_ABI,
                functionName: "getTurnVaults",
                args: [matchId, turn],
              }),
              publicClient.readContract({
                address: vaultHeistAddress,
                abi: VAULT_HEIST_ABI,
                functionName: "getTurnPublicSummary",
                args: [matchId, turn],
              }),
            ]);

            const entry: RawResolvedTurnHandles = {
              turn,
              publicVaults: [Number(vaults[0][0]), Number(vaults[0][1])],
              vaultWinnerCodeHandles: [
                summary[0][0],
                summary[0][1],
                summary[0][2],
              ],
              revealedMysteryLootHandle: summary[1],
            };

            if (
              activeMatchKeyRef.current === capturedQueryMatchKey &&
              !entry.vaultWinnerCodeHandles.every(isZeroHandle)
            ) {
              resolvedTurnsCacheRef.current.set(turn, entry);
            }

            return entry;
          }
        )
      );

      const finalScoresPromise =
        match.status === 2
          ? publicClient
              .readContract({
                address: vaultHeistAddress,
                abi: VAULT_HEIST_ABI,
                functionName: "getFinalScores",
                args: [matchId],
              })
              .then(
                ([players, scores]): RawFinalScoreHandles => ({
                  players,
                  scoreHandles: scores,
                })
              )
          : Promise.resolve(null);

      const [
        currentTurnVaults,
        playerStatesByAddress,
        currentTurnMovesByAddress,
        submittedByPlayer,
        resolvedTurns,
        finalScoreHandles,
        cLootBalanceHandle,
      ] = await Promise.all([
        currentTurnVaultsPromise,
        playerStatesPromise,
        currentTurnMovesPromise,
        submissionsPromise,
        resolvedTurnsPromise,
        finalScoresPromise,
        cLootBalancePromise,
      ]);

      const playerState =
        isPlayer && address
          ? (playerStatesByAddress[address.toLowerCase()] ?? null)
          : null;

      return {
        match,
        currentTurnVaults,
        playerState,
        playerStatesByAddress,
        currentTurnMovesByAddress,
        submittedByPlayer,
        resolvedTurns,
        finalScoreHandles,
        cLootBalanceHandle,
        scannedTurnFromLogs: null,
        scannedMysteryHandle: null,
      };
    },
  });

  const invalidateMatch = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const snapshot = matchQuery.data ?? null;

  const watchEnabled = Boolean(
    isDeployed &&
      matchId !== null &&
      publicClient &&
      snapshot !== null &&
      snapshot.match.status !== 2
  );

  // Bounded single event-log polling watcher (<= 10 inclusive blocks per eth_getLogs request,
  // safe catch-up cap after browser inactivity, and automatic teardown after MatchFinalized).
  useEffect(() => {
    if (!watchEnabled || !publicClient || matchId === null) {
      return;
    }

    const capturedMatchKey = matchKey;
    const controller = new AbortController();
    let lastBlock: bigint | null = null;

    const runPoll = async () => {
      if (controller.signal.aborted) {
        return;
      }
      const step = await pollVaultHeistEventsStep({
        client: publicClient as unknown as ScannerRecoveryClient,
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        lastBlock,
        signal: controller.signal,
      });

      if (
        controller.signal.aborted ||
        activeMatchKeyRef.current !== capturedMatchKey
      ) {
        return;
      }

      lastBlock = step.nextLastBlock;

      if (step.reorgDetected) {
        resolvedTurnsCacheRef.current.clear();
        invalidateMatch();
        return;
      }

      let shouldInvalidate = step.gapTooLarge;

      for (const rawLog of step.logs) {
        const log = rawLog as typeof rawLog & {
          eventName?: string;
          args?: {
            matchId?: bigint;
            player?: EvmAddress;
            turn?: number | bigint;
          };
        };
        if (log.removed) {
          continue;
        }
        const eventName = log.eventName;
        if (!eventName || !WATCHED_VAULT_HEIST_EVENT_NAMES.has(eventName)) {
          continue;
        }
        if (log.args?.matchId !== matchId) {
          continue;
        }

        shouldInvalidate = true;

        if (
          eventName === "MatchCreated" &&
          typeof log.blockNumber === "bigint"
        ) {
          writePersistedMatchAnchor({
            chainId: activeChain.id,
            contractAddress: vaultHeistAddress,
            matchId,
            createdBlockNumber: log.blockNumber,
            createdBlockHash: log.blockHash ?? null,
            createdTxHash: log.transactionHash ?? null,
          });
        }

        if (eventName === "ScannerActivated" && scannerIdentity) {
          const decoded = decodeScannerActivatedFromLog(
            log,
            scannerIdentity,
            "watcher"
          );
          if (decoded) {
            writePersistedScannerMetadata(decoded);
            clearPersistedScannerRecoveryCursor(scannerIdentity);
            if (activeMatchKeyRef.current === capturedMatchKey) {
              scannedTurnLocalRef.current = decoded.turn;
              setScannerRecovery((prev) => ({
                ...prev,
                metadata: decoded,
                error: null,
              }));
              setPrivateHud((prev) => ({
                ...prev,
                scannedTurn: decoded.turn,
              }));
            }
          }
        }
      }

      if (shouldInvalidate) {
        invalidateMatch();
      }
    };

    const poller = createVisibilityAwarePoller({
      intervalMs: pollIntervalMs,
      onPoll: runPoll,
      runImmediately: true,
    });

    return () => {
      controller.abort();
      poller.stop();
    };
  }, [
    watchEnabled,
    publicClient,
    matchId,
    matchKey,
    activeChain.id,
    vaultHeistAddress,
    pollIntervalMs,
    scannerIdentity,
    invalidateMatch,
  ]);

  const decryptResolvedTurn = useCallback(
    async (
      turnHandles: RawResolvedTurnHandles,
      players: readonly EvmAddress[]
    ): Promise<DecryptedTurnSummary | null> => {
      const fingerprint = [
        ...turnHandles.vaultWinnerCodeHandles,
        turnHandles.revealedMysteryLootHandle,
      ].join(":");

      if (
        turnHandles.vaultWinnerCodeHandles.every(isZeroHandle) &&
        isZeroHandle(turnHandles.revealedMysteryLootHandle)
      ) {
        return null;
      }

      if (inFlightTurnsRef.current.has(turnHandles.turn)) {
        return null;
      }

      inFlightTurnsRef.current.add(turnHandles.turn);
      const capturedMatchKey = activeMatchKeyRef.current;

      try {
        const publicResult = await withCancellationAwareRetry(
          () =>
            relayer.decryptPublicRoundSummary([
              ...turnHandles.vaultWinnerCodeHandles,
              turnHandles.revealedMysteryLootHandle,
            ]),
          {
            isContextValid: () => activeMatchKeyRef.current === capturedMatchKey,
            getCancellationReason: () => "match_changed",
          }
        );

        const winnerCodes: [number, number, number] = [
          readClearNumber(
            publicResult.clearValues,
            turnHandles.vaultWinnerCodeHandles[0]
          ) ?? 0,
          readClearNumber(
            publicResult.clearValues,
            turnHandles.vaultWinnerCodeHandles[1]
          ) ?? 0,
          readClearNumber(
            publicResult.clearValues,
            turnHandles.vaultWinnerCodeHandles[2]
          ) ?? 0,
        ];

        const revealedMysteryLoot =
          readClearNumber(
            publicResult.clearValues,
            turnHandles.revealedMysteryLootHandle
          ) ?? 0;

        const summary: DecryptedTurnSummary = {
          turn: turnHandles.turn,
          publicVaults: turnHandles.publicVaults,
          revealedMysteryLoot,
          vaultWinnerCodes: winnerCodes,
          vaultOutcomes: buildVaultOutcomes(
            turnHandles.publicVaults,
            revealedMysteryLoot,
            winnerCodes,
            players,
            address
          ),
        };

        if (activeMatchKeyRef.current === capturedMatchKey) {
          decryptedTurnFingerprintsRef.current.set(
            turnHandles.turn,
            fingerprint
          );
          setDecryptedTurns((prev) => ({
            ...prev,
            [turnHandles.turn]: summary,
          }));
        }

        return summary;
      } finally {
        inFlightTurnsRef.current.delete(turnHandles.turn);
      }
    },
    [relayer, address]
  );

  const decryptFinalScoresForSnapshot = useCallback(
    async (
      rawFinal: RawFinalScoreHandles
    ): Promise<DecryptedFinalScore[] | null> => {
      if (
        rawFinal.scoreHandles.length === 0 ||
        rawFinal.scoreHandles.every(isZeroHandle)
      ) {
        return null;
      }

      if (inFlightFinalScoresRef.current) {
        return null;
      }

      const fingerprint = rawFinal.scoreHandles.join(":");
      inFlightFinalScoresRef.current = true;
      const capturedMatchKey = activeMatchKeyRef.current;

      try {
        const publicResult = await withCancellationAwareRetry(
          () => relayer.decryptPublicRoundSummary(rawFinal.scoreHandles),
          {
            isContextValid: () => activeMatchKeyRef.current === capturedMatchKey,
            getCancellationReason: () => "match_changed",
          }
        );

        const unsorted = rawFinal.players.map((player, idx) => ({
          player,
          score:
            readClearNumber(
              publicResult.clearValues,
              rawFinal.scoreHandles[idx]
            ) ?? 0,
          isShadowBot:
            player.toLowerCase() === SHADOW_BOT_ADDRESS.toLowerCase(),
          isCurrentUser: Boolean(
            address && player.toLowerCase() === address.toLowerCase()
          ),
        }));

        unsorted.sort((a, b) => b.score - a.score);

        let currentRank = 1;
        const ranked: DecryptedFinalScore[] = unsorted.map((entry, idx) => {
          if (idx > 0 && entry.score < unsorted[idx - 1].score) {
            currentRank = idx + 1;
          }
          return {
            ...entry,
            rank: currentRank,
          };
        });

        if (activeMatchKeyRef.current === capturedMatchKey) {
          lastFinalScoresFingerprintRef.current = fingerprint;
          setFinalScores(ranked);
        }

        return ranked;
      } finally {
        inFlightFinalScoresRef.current = false;
      }
    },
    [relayer, address]
  );

  const decryptEpochRef = useRef<number>(relayer.decryptEpoch);
  decryptEpochRef.current = relayer.decryptEpoch;
  const manuallyLockedRef = useRef<boolean>(relayer.isManuallyLocked);
  manuallyLockedRef.current = relayer.isManuallyLocked;

  // Clear decrypted private HUD state whenever wallet disconnects, account/chain switches, or user locks HUD.
  // Public scanner metadata in localStorage is intentionally preserved for same-account reload recovery.
  useEffect(() => {
    lastPrivateFingerprintRef.current = "";
    setPrivateHud((prev) => ({
      ...buildEmptyPrivateHudState(),
      scannedTurn:
        isConnected && address ? prev.scannedTurn : null,
    }));
  }, [isConnected, address, walletChainId, relayer.decryptEpoch]);

  const lockPrivateHud = useCallback(() => {
    relayer.clearDecryptSession({ manualLock: true });
    lastPrivateFingerprintRef.current = "";
    setPrivateHud((prev) => ({
      ...buildEmptyPrivateHudState(),
      scannedTurn: prev.scannedTurn,
    }));
  }, [relayer]);

  const decryptPrivateForSnapshot = useCallback(
    async (
      targetSnapshot: VaultHeistOnChainSnapshot,
      optionsArg?: {
        force?: boolean;
        interactive?: boolean;
        extraMysteryHandle?: Hex | null;
        scannedTurnOverride?: number | null;
      }
    ): Promise<DecryptedPlayerHud | null> => {
      const ps = targetSnapshot.playerState;
      if (!ps || !isConnected || !address) {
        return null;
      }
      const interactive = optionsArg?.interactive ?? true;
      if (!interactive && manuallyLockedRef.current) {
        return null;
      }

      const scannedTurn =
        optionsArg?.scannedTurnOverride ??
        scannerRecovery.metadata?.turn ??
        targetSnapshot.scannedTurnFromLogs ??
        scannedTurnLocalRef.current;
      const mysteryHandle =
        optionsArg?.extraMysteryHandle ??
        scannerRecovery.mysteryHandle ??
        targetSnapshot.scannedMysteryHandle;

      const requests: PrivateHandleRequest[] = [];
      if (!isZeroHandle(ps.encryptedEnergyHandle)) {
        requests.push({
          handle: ps.encryptedEnergyHandle,
          contractAddress: vaultHeistAddress,
        });
      }
      if (!isZeroHandle(ps.encryptedLootHandle)) {
        requests.push({
          handle: ps.encryptedLootHandle,
          contractAddress: vaultHeistAddress,
        });
      }
      if (!isZeroHandle(ps.hasUsedSmokeHandle)) {
        requests.push({
          handle: ps.hasUsedSmokeHandle,
          contractAddress: vaultHeistAddress,
        });
      }
      if (ps.scannerUsed && mysteryHandle && !isZeroHandle(mysteryHandle)) {
        requests.push({
          handle: mysteryHandle,
          contractAddress: vaultHeistAddress,
        });
      }
      if (
        targetSnapshot.cLootBalanceHandle &&
        !isZeroHandle(targetSnapshot.cLootBalanceHandle) &&
        isContractDeployed(heistLootTokenAddress)
      ) {
        requests.push({
          handle: targetSnapshot.cLootBalanceHandle,
          contractAddress: heistLootTokenAddress,
        });
      }

      if (requests.length === 0) {
        return null;
      }

      const fingerprint = requests.map((r) => String(r.handle)).join(":");
      if (
        !optionsArg?.force &&
        fingerprint === lastPrivateFingerprintRef.current
      ) {
        return null;
      }

      const capturedMatchKey = activeMatchKeyRef.current;
      const capturedDecryptEpoch = decryptEpochRef.current;
      const capturedAddress = address.toLowerCase();
      const capturedChainId = walletChainId;

      const isStillCurrent = () =>
        activeMatchKeyRef.current === capturedMatchKey &&
        decryptEpochRef.current === capturedDecryptEpoch &&
        isConnectedRef.current &&
        addressRef.current?.toLowerCase() === capturedAddress &&
        walletChainIdRef.current === capturedChainId &&
        (interactive || !manuallyLockedRef.current);

      const getCancelReason = () => {
        if (manuallyLockedRef.current) return "manual_lock" as const;
        if (!isConnectedRef.current) return "disconnected" as const;
        if (addressRef.current?.toLowerCase() !== capturedAddress) {
          return "account_changed" as const;
        }
        if (walletChainIdRef.current !== capturedChainId) {
          return "chain_changed" as const;
        }
        if (activeMatchKeyRef.current !== capturedMatchKey) {
          return "match_changed" as const;
        }
        return "epoch_invalidated" as const;
      };

      const clearValues = await withCancellationAwareRetry(
        () => relayer.decryptPrivateHandles(requests, { interactive }),
        {
          isContextValid: isStillCurrent,
          getCancellationReason: getCancelReason,
        }
      );

      const nextHud: DecryptedPlayerHud = {
        energy: readClearNumber(clearValues, ps.encryptedEnergyHandle),
        loot: readClearNumber(clearValues, ps.encryptedLootHandle),
        smokeBombUsed: readClearBoolean(clearValues, ps.hasUsedSmokeHandle),
        scannedTurn,
        scannedMysteryLoot:
          ps.scannerUsed && mysteryHandle
            ? readClearNumber(clearValues, mysteryHandle)
            : null,
        cLootBalance: targetSnapshot.cLootBalanceHandle
          ? readClearNumber(clearValues, targetSnapshot.cLootBalanceHandle)
          : null,
      };

      const contextStillValid =
        activeMatchKeyRef.current === capturedMatchKey &&
        decryptEpochRef.current === capturedDecryptEpoch &&
        isConnectedRef.current &&
        addressRef.current?.toLowerCase() === capturedAddress &&
        walletChainIdRef.current === capturedChainId;

      if (contextStillValid) {
        lastPrivateFingerprintRef.current = fingerprint;
        setPrivateHud((prev) => ({
          energy: nextHud.energy ?? prev.energy,
          loot: nextHud.loot ?? prev.loot,
          smokeBombUsed: nextHud.smokeBombUsed ?? prev.smokeBombUsed,
          scannedTurn: nextHud.scannedTurn ?? prev.scannedTurn,
          scannedMysteryLoot:
            nextHud.scannedMysteryLoot ?? prev.scannedMysteryLoot,
          cLootBalance: nextHud.cLootBalance ?? prev.cLootBalance,
        }));
      }

      return nextHud;
    },
    [
      address,
      isConnected,
      walletChainId,
      vaultHeistAddress,
      heistLootTokenAddress,
      relayer,
      scannerRecovery.metadata?.turn,
      scannerRecovery.mysteryHandle,
    ]
  );

  const hasPlayerState = Boolean(snapshot?.playerState);
  const playerScannerUsed = snapshot?.playerState?.scannerUsed;
  const snapshotCurrentTurn = snapshot?.match.currentTurn;
  const snapshotTurnDeadline = snapshot?.match.turnDeadline;
  const snapshotVaultTurn = snapshot?.currentTurnVaults?.turn;
  const snapshotVaultMysteryHandle =
    snapshot?.currentTurnVaults?.mysteryVaultHandle;

  // Dedicated bounded historical scanner recovery decoupled from 4s match polling.
  useEffect(() => {
    if (
      !hasPlayerState ||
      playerScannerUsed === undefined ||
      !scannerIdentity ||
      !publicClient ||
      !isDeployed ||
      matchId === null
    ) {
      return;
    }

    const capturedMatchKey = matchKey;

    if (!playerScannerUsed) {
      if (
        scannerRecovery.status === "not_needed" &&
        scannerRecovery.metadata === null
      ) {
        return;
      }
      if (readPersistedScannerMetadata(scannerIdentity)) {
        clearPersistedScannerMetadata(scannerIdentity);
      }
      clearPersistedScannerRecoveryCursor(scannerIdentity);
      scannedTurnLocalRef.current = null;
      setScannerRecovery({
        status: "not_needed",
        metadata: null,
        mysteryHandle: null,
        error: null,
        canResume: false,
        chunksScanned: 0,
        remainingBlocks: 0n,
      });
      return;
    }

    let candidateMeta =
      scannerRecovery.metadata ?? readPersistedScannerMetadata(scannerIdentity);

    if (
      candidateMeta &&
      snapshotCurrentTurn !== undefined &&
      snapshotCurrentTurn > 0 &&
      candidateMeta.turn > snapshotCurrentTurn
    ) {
      clearPersistedScannerMetadata(scannerIdentity);
      candidateMeta = null;
    }

    const currentTurnVaultRef =
      snapshotVaultTurn !== undefined && snapshotVaultMysteryHandle
        ? {
            turn: snapshotVaultTurn,
            mysteryVaultHandle: snapshotVaultMysteryHandle,
          }
        : null;

    if (candidateMeta) {
      if (
        scannerRecovery.status === "recovered" &&
        scannerRecovery.metadata?.turn === candidateMeta.turn &&
        scannerRecovery.mysteryHandle !== null &&
        verifiedMetadataKeyRef.current === capturedMatchKey
      ) {
        return;
      }

      let cancelled = false;
      const metaToVerify = candidateMeta;

      void (async () => {
        let verifiedMeta = metaToVerify;

        if (verifiedMetadataKeyRef.current !== capturedMatchKey) {
          if (inFlightVerificationKeyRef.current === capturedMatchKey) {
            return;
          }
          inFlightVerificationKeyRef.current = capturedMatchKey;
          let verification;
          try {
            verification = await verifyScannerMetadataAgainstChain(
              publicClient as unknown as ScannerRecoveryClient,
              scannerIdentity,
              metaToVerify
            );
          } finally {
            if (inFlightVerificationKeyRef.current === capturedMatchKey) {
              inFlightVerificationKeyRef.current = "";
            }
          }
          if (cancelled || activeMatchKeyRef.current !== capturedMatchKey) {
            return;
          }
          if (!verification.valid) {
            clearPersistedScannerMetadata(scannerIdentity);
            scannedTurnLocalRef.current = null;
            lastPrivateFingerprintRef.current = "";
            setScannerRecovery({
              status: "idle",
              metadata: null,
              mysteryHandle: null,
              error: null,
              canResume: false,
              chunksScanned: 0,
              remainingBlocks: 0n,
            });
            setPrivateHud((prev) => ({
              ...prev,
              scannedTurn: null,
              scannedMysteryLoot: null,
            }));
            return;
          }
          verifiedMetadataKeyRef.current = capturedMatchKey;
          if (verification.updated) {
            verifiedMeta =
              writePersistedScannerMetadata(verification.metadata) ??
              verification.metadata;
          }
        }

        const handle = await resolveScannedMysteryHandle({
          client: publicClient as unknown as ScannerRecoveryClient,
          contractAddress: vaultHeistAddress,
          matchId,
          confirmedTurn: verifiedMeta.turn,
          currentTurnVaults: currentTurnVaultRef,
        });

        if (cancelled || activeMatchKeyRef.current !== capturedMatchKey) {
          return;
        }

        scannedTurnLocalRef.current = verifiedMeta.turn;
        setScannerRecovery({
          status: "recovered",
          metadata: verifiedMeta,
          mysteryHandle: handle,
          error: null,
          canResume: false,
          chunksScanned: 0,
          remainingBlocks: 0n,
        });
        setPrivateHud((prev) =>
          prev.scannedTurn === verifiedMeta.turn
            ? prev
            : { ...prev, scannedTurn: verifiedMeta.turn }
        );
      })().catch(() => {
        // Keep gameplay available even if handle lookup temporarily fails.
      });

      return () => {
        cancelled = true;
      };
    }

    if (attemptedAutoRecoveryKeyRef.current === capturedMatchKey) {
      return;
    }

    attemptedAutoRecoveryKeyRef.current = capturedMatchKey;
    scannerRecoveryAbortRef.current?.abort();
    const controller = new AbortController();
    scannerRecoveryAbortRef.current = controller;

    setScannerRecovery({
      status: "recovering",
      metadata: null,
      mysteryHandle: null,
      error: null,
      canResume: false,
      chunksScanned: 0,
      remainingBlocks: 0n,
    });

    void (async () => {
      const result = await recoverScannerMetadataBounded(
        publicClient as unknown as ScannerRecoveryClient,
        scannerIdentity,
        {
          currentTurn: snapshotCurrentTurn ?? null,
          turnDeadline: snapshotTurnDeadline ?? null,
          signal: controller.signal,
          onProgress: (progress) => {
            if (
              controller.signal.aborted ||
              activeMatchKeyRef.current !== capturedMatchKey
            ) {
              return;
            }
            setScannerRecovery((prev) =>
              prev.status === "recovering"
                ? {
                    ...prev,
                    chunksScanned: progress.chunksScanned,
                    remainingBlocks: progress.remainingBlocks,
                  }
                : prev
            );
          },
        }
      );

      if (
        controller.signal.aborted ||
        activeMatchKeyRef.current !== capturedMatchKey ||
        result.status === "aborted"
      ) {
        return;
      }

      if (result.status === "recovered") {
        const handle = await resolveScannedMysteryHandle({
          client: publicClient as unknown as ScannerRecoveryClient,
          contractAddress: vaultHeistAddress,
          matchId,
          confirmedTurn: result.metadata.turn,
          currentTurnVaults: currentTurnVaultRef,
        }).catch(() => null);

        if (
          controller.signal.aborted ||
          activeMatchKeyRef.current !== capturedMatchKey
        ) {
          return;
        }

        scannedTurnLocalRef.current = result.metadata.turn;
        verifiedMetadataKeyRef.current = capturedMatchKey;
        setScannerRecovery({
          status: "recovered",
          metadata: result.metadata,
          mysteryHandle: handle,
          error: null,
          canResume: false,
          chunksScanned: result.chunksScanned,
          remainingBlocks: 0n,
        });
        setPrivateHud((prev) => ({
          ...prev,
          scannedTurn: result.metadata.turn,
        }));
        return;
      }

      setScannerRecovery({
        status: result.status === "unavailable" ? "unavailable" : "error",
        metadata: null,
        mysteryHandle: null,
        error: result.message,
        canResume: result.canResume,
        chunksScanned: result.chunksScanned,
        remainingBlocks: result.remainingBlocks,
      });
    })();
  }, [
    matchKey,
    publicClient,
    isDeployed,
    matchId,
    vaultHeistAddress,
    scannerIdentity,
    hasPlayerState,
    playerScannerUsed,
    snapshotCurrentTurn,
    snapshotTurnDeadline,
    snapshotVaultTurn,
    snapshotVaultMysteryHandle,
    scannerRecovery.status,
    scannerRecovery.metadata,
    scannerRecovery.mysteryHandle,
  ]);

  const resumeScannerRecovery =
    useCallback(async (): Promise<ScannerRecoveryResult | null> => {
      if (!publicClient || !scannerIdentity || matchId === null) {
        return null;
      }

      const capturedMatchKey = activeMatchKeyRef.current;
      scannerRecoveryAbortRef.current?.abort();
      const controller = new AbortController();
      scannerRecoveryAbortRef.current = controller;

      setScannerRecovery((prev) => ({
        ...prev,
        status: "recovering",
        error: null,
      }));

      const result = await recoverScannerMetadataBounded(
        publicClient as unknown as ScannerRecoveryClient,
        scannerIdentity,
        {
          currentTurn: snapshot?.match.currentTurn ?? null,
          turnDeadline: snapshot?.match.turnDeadline ?? null,
          resumeFromCursor: true,
          signal: controller.signal,
          onProgress: (progress) => {
            if (
              controller.signal.aborted ||
              activeMatchKeyRef.current !== capturedMatchKey
            ) {
              return;
            }
            setScannerRecovery((prev) =>
              prev.status === "recovering"
                ? {
                    ...prev,
                    chunksScanned: progress.chunksScanned,
                    remainingBlocks: progress.remainingBlocks,
                  }
                : prev
            );
          },
        }
      );

      if (
        controller.signal.aborted ||
        activeMatchKeyRef.current !== capturedMatchKey ||
        result.status === "aborted"
      ) {
        return result;
      }

      if (result.status === "recovered") {
        const handle = await resolveScannedMysteryHandle({
          client: publicClient as unknown as ScannerRecoveryClient,
          contractAddress: vaultHeistAddress,
          matchId,
          confirmedTurn: result.metadata.turn,
          currentTurnVaults: snapshot?.currentTurnVaults,
        }).catch(() => null);

        if (activeMatchKeyRef.current !== capturedMatchKey) {
          return result;
        }

        scannedTurnLocalRef.current = result.metadata.turn;
        verifiedMetadataKeyRef.current = capturedMatchKey;
        setScannerRecovery({
          status: "recovered",
          metadata: result.metadata,
          mysteryHandle: handle,
          error: null,
          canResume: false,
          chunksScanned: result.chunksScanned,
          remainingBlocks: 0n,
        });
        setPrivateHud((prev) => ({
          ...prev,
          scannedTurn: result.metadata.turn,
        }));
        return result;
      }

      setScannerRecovery({
        status: result.status === "unavailable" ? "unavailable" : "error",
        metadata: null,
        mysteryHandle: null,
        error: result.message,
        canResume: result.canResume,
        chunksScanned: result.chunksScanned,
        remainingBlocks: result.remainingBlocks,
      });
      return result;
    }, [
      publicClient,
      scannerIdentity,
      matchId,
      vaultHeistAddress,
      snapshot?.match.currentTurn,
      snapshot?.match.turnDeadline,
      snapshot?.currentTurnVaults,
    ]);

  const recoverScannerFromTxHash = useCallback(
    async (txHash: string): Promise<ScannerRecoveryResult | null> => {
      if (!publicClient || !scannerIdentity || matchId === null) {
        return null;
      }

      const capturedMatchKey = activeMatchKeyRef.current;
      scannerRecoveryAbortRef.current?.abort();
      const controller = new AbortController();
      scannerRecoveryAbortRef.current = controller;

      setScannerRecovery((prev) => ({
        ...prev,
        status: "recovering",
        error: null,
      }));

      const result = await recoverScannerMetadataFromTxHash(
        publicClient as unknown as ScannerRecoveryClient,
        scannerIdentity,
        txHash,
        { signal: controller.signal }
      );

      if (
        controller.signal.aborted ||
        activeMatchKeyRef.current !== capturedMatchKey ||
        result.status === "aborted"
      ) {
        return result;
      }

      if (result.status === "recovered") {
        const handle = await resolveScannedMysteryHandle({
          client: publicClient as unknown as ScannerRecoveryClient,
          contractAddress: vaultHeistAddress,
          matchId,
          confirmedTurn: result.metadata.turn,
          currentTurnVaults: snapshot?.currentTurnVaults,
        }).catch(() => null);

        if (activeMatchKeyRef.current !== capturedMatchKey) {
          return result;
        }

        scannedTurnLocalRef.current = result.metadata.turn;
        verifiedMetadataKeyRef.current = capturedMatchKey;
        setScannerRecovery({
          status: "recovered",
          metadata: result.metadata,
          mysteryHandle: handle,
          error: null,
          canResume: false,
          chunksScanned: 0,
          remainingBlocks: 0n,
        });
        setPrivateHud((prev) => ({
          ...prev,
          scannedTurn: result.metadata.turn,
        }));
        return result;
      }

      setScannerRecovery((prev) => ({
        ...prev,
        status: result.status === "unavailable" ? "unavailable" : "error",
        error: result.message,
      }));
      return result;
    },
    [
      publicClient,
      scannerIdentity,
      matchId,
      vaultHeistAddress,
      snapshot?.currentTurnVaults,
    ]
  );

  // Automatically decrypt public round summaries whenever a turn resolves on-chain.
  useEffect(() => {
    if (!snapshot || !relayer.isReady || snapshot.resolvedTurns.length === 0) {
      return;
    }

    const pendingTurns = snapshot.resolvedTurns.filter((turnData) => {
      const fp = [
        ...turnData.vaultWinnerCodeHandles,
        turnData.revealedMysteryLootHandle,
      ].join(":");
      return (
        decryptedTurnFingerprintsRef.current.get(turnData.turn) !== fp &&
        !inFlightTurnsRef.current.has(turnData.turn)
      );
    });

    if (pendingTurns.length === 0) {
      return;
    }

    void Promise.all(
      pendingTurns.map((turnData) =>
        decryptResolvedTurn(turnData, snapshot.match.players).catch(() => null)
      )
    );
  }, [snapshot, relayer.isReady, decryptResolvedTurn]);

  // Automatically decrypt public final scores once Turn 5 finishes.
  useEffect(() => {
    if (!snapshot?.finalScoreHandles || !relayer.isReady) {
      return;
    }
    const fp = snapshot.finalScoreHandles.scoreHandles.join(":");
    if (
      lastFinalScoresFingerprintRef.current === fp ||
      inFlightFinalScoresRef.current
    ) {
      return;
    }

    void decryptFinalScoresForSnapshot(snapshot.finalScoreHandles).catch(
      () => null
    );
  }, [snapshot, relayer.isReady, decryptFinalScoresForSnapshot]);

  // Automatically decrypt private Energy, Loot, Smoke flag, and scanned Mystery Vault
  // whenever the player already has a cached sessionStorage EIP-712 signature (zero popups).
  useEffect(() => {
    if (
      !snapshot?.playerState ||
      !relayer.isReady ||
      !relayer.hasCachedDecryptSession ||
      relayer.isManuallyLocked ||
      snapshot.match.status === 0
    ) {
      return;
    }

    void decryptPrivateForSnapshot(snapshot, { interactive: false }).catch(
      () => null
    );
  }, [
    snapshot,
    relayer.isReady,
    relayer.hasCachedDecryptSession,
    relayer.isManuallyLocked,
    decryptPrivateForSnapshot,
  ]);

  const unlockPrivateState = useCallback(async () => {
    setActionError(null);
    const currentSnapshot = snapshot ?? (await matchQuery.refetch()).data;
    if (!currentSnapshot?.playerState) {
      return null;
    }

    setExecutionPhase("decrypting");
    setExecutionDetail(EXECUTION_PHASE_LABELS.decrypting);
    try {
      const hud = await decryptPrivateForSnapshot(currentSnapshot, {
        force: true,
        interactive: true,
      });
      setExecutionPhase("idle");
      setExecutionDetail("");
      return hud;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to decrypt private player state.";
      setActionError(message);
      setExecutionPhase("error");
      setExecutionDetail(message);
      throw err;
    }
  }, [snapshot, matchQuery, decryptPrivateForSnapshot]);

  const resolveActiveMoveSigner = useCallback(async (): Promise<{
    signerAddress: EvmAddress;
    forceMainWallet: boolean;
  }> => {
    if (!address) {
      throw new Error("Connect your wallet before locking a heist move.");
    }

    if (
      session.useSessionKey &&
      session.sessionAddress &&
      publicClient &&
      isDeployed
    ) {
      try {
        const [balance, registeredSigner] = await Promise.all([
          publicClient.getBalance({ address: session.sessionAddress }),
          publicClient.readContract({
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "sessionKeyOf",
            args: [address],
          }),
        ]);

        const isAuthorized =
          registeredSigner.toLowerCase() ===
          session.sessionAddress.toLowerCase();
        if (isAuthorized && balance >= MIN_TX_GAS_BALANCE) {
          return {
            signerAddress: session.sessionAddress,
            forceMainWallet: false,
          };
        }
      } catch {
        // Fallback safely to main wallet if RPC status check fails
      }
    }

    return {
      signerAddress: address,
      forceMainWallet: true,
    };
  }, [
    address,
    session.useSessionKey,
    session.sessionAddress,
    publicClient,
    isDeployed,
    vaultHeistAddress,
  ]);

  /**
   * Activates the one-time Scanner gadget on-chain to grant private ACL access
   * to the current turn's encrypted Mystery Vault, then decrypts its Gold value.
   */
  const scanMysteryVault = useCallback(async (): Promise<ScanMysteryVaultResult> => {
    setActionError(null);

    if (matchId === null) {
      throw new Error("Invalid match ID.");
    }
    const txCtx = assertTransactionReady(() => getLatestTxContext());
    if (!scannerIdentity) {
      throw new Error("Connect your wallet before activating the Scanner.");
    }
    if (!snapshot || snapshot.match.status !== 1) {
      throw new Error("Match must be active to activate the Scanner.");
    }
    if (!snapshot.playerState?.joined) {
      throw new Error("Only joined players can activate the Scanner.");
    }
    if (snapshot.playerState.scannerUsed) {
      throw new Error("Scanner gadget has already been used in this match.");
    }

    const capturedMatchKey = activeMatchKeyRef.current;
    const preTxTurnVaults = snapshot.currentTurnVaults;

    try {
      setExecutionPhase("executing");
      setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

      const postCtx = assertTransactionReady(() => getLatestTxContext());
      if (postCtx.account.toLowerCase() !== txCtx.account.toLowerCase()) {
        throw new Error("Wallet account changed before Scanner activation.");
      }

      const txResult = await session.writeWithSessionKey({
        functionName: "activateScanner",
        args: [matchId],
        waitForReceipt: true,
      });

      const receipt =
        txResult.receipt ??
        (publicClient
          ? await publicClient.waitForTransactionReceipt({ hash: txResult.hash })
          : undefined);

      const decoded = decodeScannerActivatedFromReceipt(receipt, scannerIdentity);
      if (!decoded.ok) {
        throw new Error(decoded.message);
      }

      const confirmedTurn = decoded.metadata.turn;

      // Persist confirmed public scanner metadata BEFORE refetching or decrypting
      // so a failed FHE decryption never loses a successful on-chain activation.
      const persistedMeta =
        writePersistedScannerMetadata(decoded.metadata) ?? decoded.metadata;
      clearPersistedScannerRecoveryCursor(scannerIdentity);

      if (activeMatchKeyRef.current !== capturedMatchKey) {
        return {
          hash: txResult.hash,
          signerMode: txResult.signerMode,
          turn: confirmedTurn,
          mysteryLoot: null,
        };
      }

      setLastTxHash(txResult.hash);
      scannedTurnLocalRef.current = confirmedTurn;
      verifiedMetadataKeyRef.current = capturedMatchKey;
      setScannerRecovery({
        status: "recovered",
        metadata: persistedMeta,
        mysteryHandle: null,
        error: null,
        canResume: false,
        chunksScanned: 0,
        remainingBlocks: 0n,
      });
      setPrivateHud((prev) => ({
        ...prev,
        scannedTurn: confirmedTurn,
      }));

      setExecutionPhase("decrypting");
      setExecutionDetail(EXECUTION_PHASE_LABELS.decrypting);

      const refreshed = await matchQuery.refetch();
      const updatedSnapshot = refreshed.data ?? snapshot;

      const targetHandle = await resolveScannedMysteryHandle({
        client: publicClient as unknown as ScannerRecoveryClient | undefined,
        contractAddress: vaultHeistAddress,
        matchId,
        confirmedTurn,
        currentTurnVaults: updatedSnapshot.currentTurnVaults,
        fallbackTurnVaults: preTxTurnVaults,
      });

      if (activeMatchKeyRef.current !== capturedMatchKey) {
        return {
          hash: txResult.hash,
          signerMode: txResult.signerMode,
          turn: confirmedTurn,
          mysteryLoot: null,
        };
      }

      setScannerRecovery((prev) =>
        prev.metadata?.turn === confirmedTurn
          ? { ...prev, mysteryHandle: targetHandle }
          : prev
      );

      let decryptedMysteryLoot: number | null = null;
      if (targetHandle && !isZeroHandle(targetHandle)) {
        const hud = await decryptPrivateForSnapshot(
          {
            ...updatedSnapshot,
            playerState: updatedSnapshot.playerState
              ? { ...updatedSnapshot.playerState, scannerUsed: true }
              : null,
            scannedTurnFromLogs: confirmedTurn,
            scannedMysteryHandle: targetHandle,
          },
          {
            force: true,
            interactive: true,
            extraMysteryHandle: targetHandle,
            scannedTurnOverride: confirmedTurn,
          }
        );
        decryptedMysteryLoot = hud?.scannedMysteryLoot ?? null;
      }

      if (activeMatchKeyRef.current === capturedMatchKey) {
        setExecutionPhase("idle");
        setExecutionDetail("");
      }

      return {
        hash: txResult.hash,
        signerMode: txResult.signerMode,
        turn: confirmedTurn,
        mysteryLoot: decryptedMysteryLoot,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to scan Mystery Vault.";
      if (activeMatchKeyRef.current === capturedMatchKey) {
        setActionError(message);
        setExecutionPhase("error");
        setExecutionDetail(message);
      }
      throw err;
    }
  }, [
    matchId,
    scannerIdentity,
    snapshot,
    session,
    getLatestTxContext,
    publicClient,
    vaultHeistAddress,
    matchQuery,
    decryptPrivateForSnapshot,
  ]);

  /**
   * Encrypts (`targetVault`, `bidAmount`, `useSmokeBomb`) client-side, submits the
   * ZKPoK move on Sepolia (via session key or main wallet), and automatically
   * decrypts the resolved round summary and updated private player state.
   */
  const lockHeistMove = useCallback(
    async (
      vault: number,
      bid: number,
      smoke: boolean
    ): Promise<LockHeistMoveResult> => {
      setActionError(null);

      if (matchId === null) {
        throw new Error("Invalid match ID.");
      }
      const preEncryptCtx = assertTransactionReady(() => getLatestTxContext());
      if (!snapshot || snapshot.match.status !== 1) {
        throw new Error("Match must be active to lock a heist move.");
      }
      if (!snapshot.playerState?.joined) {
        throw new Error("You are not a participant in this match.");
      }
      if (
        snapshot.submittedByPlayer[preEncryptCtx.account.toLowerCase()]
      ) {
        throw new Error("You have already locked a move for this turn.");
      }

      const submittedTurn = snapshot.match.currentTurn;

      try {
        // Phase 1: Client-side TFHE encryption + ZKPoK generation
        setExecutionPhase("encrypting");
        setExecutionDetail(EXECUTION_PHASE_LABELS.encrypting);

        const { signerAddress, forceMainWallet } =
          await resolveActiveMoveSigner();

        const encrypted = await relayer.encryptHeistMove(
          vaultHeistAddress,
          signerAddress,
          vault,
          bid,
          smoke
        );

        // Revalidate wallet account & active chain immediately after async encryption
        const preSubmitCtx = assertTransactionReady(() => getLatestTxContext());
        if (
          preSubmitCtx.account.toLowerCase() !==
          preEncryptCtx.account.toLowerCase()
        ) {
          throw new Error(
            "Wallet account changed during move encryption. Please retry."
          );
        }

        // Phase 2: Homomorphic execution on Sepolia
        setExecutionPhase("executing");
        setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

        const txResult = await session.writeWithSessionKey({
          functionName: "submitMove",
          args: [
            matchId,
            preSubmitCtx.account,
            encrypted.targetVaultHandle,
            encrypted.bidAmountHandle,
            encrypted.useSmokeBombHandle,
            encrypted.inputProof,
          ],
          waitForReceipt: true,
          forceMainWallet,
          expectedSignerAddress: signerAddress,
          allowMainWalletFallback: forceMainWallet,
        });
        setLastTxHash(txResult.hash);

        // Phase 3: Automatic round & private state decryption
        setExecutionPhase("decrypting");
        setExecutionDetail(EXECUTION_PHASE_LABELS.decrypting);

        const refreshed = await matchQuery.refetch();
        const updatedSnapshot = refreshed.data ?? null;

        let turnResolved = false;
        let roundSummary: DecryptedTurnSummary | null = null;

        if (updatedSnapshot) {
          const resolvedHandleData = updatedSnapshot.resolvedTurns.find(
            (t) => t.turn === submittedTurn
          );

          if (resolvedHandleData) {
            turnResolved = true;
            roundSummary = await decryptResolvedTurn(
              resolvedHandleData,
              updatedSnapshot.match.players
            );
          }

          if (updatedSnapshot.finalScoreHandles) {
            await decryptFinalScoresForSnapshot(
              updatedSnapshot.finalScoreHandles
            );
          }

          await runPostMovePrivateRefresh({
            turnResolved,
            hasPlayerState: Boolean(updatedSnapshot.playerState),
            isManuallyLocked: manuallyLockedRef.current,
            decryptPrivate: (opts) =>
              decryptPrivateForSnapshot(updatedSnapshot, opts),
          });
        }

        setExecutionPhase("idle");
        setExecutionDetail("");

        return {
          hash: txResult.hash,
          signerMode: txResult.signerMode,
          turn: submittedTurn,
          turnResolved,
          roundSummary,
        };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to lock heist move.";
        setActionError(message);
        setExecutionPhase("error");
        setExecutionDetail(message);
        throw err;
      }
    },
    [
      matchId,
      getLatestTxContext,
      snapshot,
      resolveActiveMoveSigner,
      relayer,
      vaultHeistAddress,
      session,
      matchQuery,
      decryptResolvedTurn,
      decryptFinalScoresForSnapshot,
      decryptPrivateForSnapshot,
    ]
  );

  const startMultiplayerMatch = useCallback(async () => {
    setActionError(null);
    if (matchId === null) {
      throw new Error("Invalid match ID.");
    }
    assertTransactionReady(() => getLatestTxContext());

    try {
      setExecutionPhase("executing");
      setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

      const txResult = await session.writeWithSessionKey({
        functionName: "startMultiplayerMatch",
        args: [matchId],
        waitForReceipt: true,
      });
      setLastTxHash(txResult.hash);

      await matchQuery.refetch();
      setExecutionPhase("idle");
      setExecutionDetail("");
      return txResult;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to start multiplayer match.";
      setActionError(message);
      setExecutionPhase("error");
      setExecutionDetail(message);
      throw err;
    }
  }, [matchId, getLatestTxContext, session, matchQuery]);

  const forceResolveExpiredTurn = useCallback(async () => {
    setActionError(null);
    if (matchId === null) {
      throw new Error("Invalid match ID.");
    }
    const preSendCtx = assertTransactionReady(() => getLatestTxContext());

    try {
      setExecutionPhase("executing");
      setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

      const postCtx = assertTransactionReady(() => getLatestTxContext());
      if (postCtx.account.toLowerCase() !== preSendCtx.account.toLowerCase()) {
        throw new Error("Wallet account changed before force-resolve transaction.");
      }

      const hash = await writeContractAsync({
        account: postCtx.account,
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "forceResolveExpiredTurn",
        args: [matchId],
        chainId: activeChain.id,
      });
      setLastTxHash(hash);

      if (publicClient) {
        await publicClient.waitForTransactionReceipt({ hash });
      }

      setExecutionPhase("decrypting");
      setExecutionDetail(EXECUTION_PHASE_LABELS.decrypting);

      await matchQuery.refetch();
      setExecutionPhase("idle");
      setExecutionDetail("");
      return hash;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to force-resolve expired turn.";
      setActionError(message);
      setExecutionPhase("error");
      setExecutionDetail(message);
      throw err;
    }
  }, [
    matchId,
    getLatestTxContext,
    activeChain.id,
    writeContractAsync,
    vaultHeistAddress,
    publicClient,
    matchQuery,
  ]);

  const sortedTurnSummaries = useMemo(
    () =>
      Object.values(decryptedTurns).sort((a, b) => a.turn - b.turn),
    [decryptedTurns]
  );

  const latestTurnSummary = useMemo(
    () =>
      sortedTurnSummaries.length > 0
        ? sortedTurnSummaries[sortedTurnSummaries.length - 1]
        : null,
    [sortedTurnSummaries]
  );

  const isPlayerInMatch = Boolean(snapshot?.playerState?.joined);
  const hasPlayerSubmitted = Boolean(
    address && snapshot?.submittedByPlayer[address.toLowerCase()]
  );
  const submittedCount = useMemo(() => {
    if (!snapshot) return 0;
    return Object.values(snapshot.submittedByPlayer).filter(Boolean).length;
  }, [snapshot]);

  const isBusy =
    executionPhase === "encrypting" ||
    executionPhase === "executing" ||
    executionPhase === "decrypting";

  const executionStatusLabel =
    executionDetail || EXECUTION_PHASE_LABELS[executionPhase];

  return {
    matchId,
    vaultHeistAddress,
    heistLootTokenAddress,
    isDeployed,
    match: snapshot?.match ?? null,
    currentTurnVaults: snapshot?.currentTurnVaults ?? null,
    playerState: snapshot?.playerState ?? null,
    playerStatesByAddress: snapshot?.playerStatesByAddress ?? {},
    currentTurnMovesByAddress: snapshot?.currentTurnMovesByAddress ?? {},
    resolvedTurnsRaw: snapshot?.resolvedTurns ?? [],
    finalScoreHandles: snapshot?.finalScoreHandles ?? null,
    cLootBalanceHandle: snapshot?.cLootBalanceHandle ?? null,
    submittedByPlayer: snapshot?.submittedByPlayer ?? {},
    isPlayerInMatch,
    hasPlayerSubmitted,
    submittedCount,
    privateHud,
    scannerRecovery,
    decryptedTurns,
    turnSummaries: sortedTurnSummaries,
    latestTurnSummary,
    finalScores,
    executionPhase,
    executionStatusLabel,
    isBusy,
    actionError,
    lastTxHash,
    isLoading: matchQuery.isLoading,
    isFetching: matchQuery.isFetching,
    queryError: matchQuery.error,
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
    refetch: matchQuery.refetch,
  };
}
