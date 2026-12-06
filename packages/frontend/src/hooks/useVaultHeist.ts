"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Hash, type Hex } from "viem";
import {
  useAccount,
  useChainId,
  usePublicClient,
  useWatchContractEvent,
  useWriteContract,
} from "wagmi";
import {
  HEIST_LOOT_TOKEN_ABI,
  VAULT_HEIST_ABI,
  type EvmAddress,
} from "@/lib/contracts";
import {
  getChainById,
  getHeistLootTokenAddress,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";
import {
  isZeroHandle,
  readClearBoolean,
  readClearNumber,
  useFheRelayer,
  type PrivateHandleRequest,
} from "@/hooks/useFheRelayer";
import {
  MIN_TX_GAS_BALANCE,
  useSessionSigner,
} from "@/hooks/useSessionSigner";
import type { MatchStatusCode, VaultMatch } from "@/hooks/useVaultLobbies";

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

function normalizeMatchId(
  matchId: bigint | number | string | null | undefined
): bigint | null {
  if (matchId === null || matchId === undefined) {
    return null;
  }
  try {
    const parsed = typeof matchId === "bigint" ? matchId : BigInt(matchId);
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

function isUserRejectedError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes("user rejected") ||
    msg.includes("user denied") ||
    msg.includes("rejected the request") ||
    msg.includes("action_rejected")
  );
}

async function withRelayerRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  delayMs = 1500
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isUserRejectedError(err) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
  throw lastErr;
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

  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const activeChain = useMemo(() => getChainById(chainId), [chainId]);
  const publicClient = usePublicClient({ chainId: activeChain.id });
  const queryClient = useQueryClient();
  const { writeContractAsync } = useWriteContract();

  const vaultHeistAddress = useMemo(
    () => getVaultHeistAddress(activeChain.id),
    [activeChain.id]
  );
  const heistLootTokenAddress = useMemo(
    () => getHeistLootTokenAddress(activeChain.id),
    [activeChain.id]
  );
  const isDeployed = isContractDeployed(vaultHeistAddress);

  const session = useSessionSigner();
  const relayer = useFheRelayer({ autoInit: true });

  const [executionPhase, setExecutionPhase] =
    useState<HeistExecutionPhase>("idle");
  const [executionDetail, setExecutionDetail] = useState<string>("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<Hash | null>(null);

  const [privateHud, setPrivateHud] = useState<DecryptedPlayerHud>({
    energy: null,
    loot: null,
    smokeBombUsed: null,
    scannedTurn: null,
    scannedMysteryLoot: null,
    cLootBalance: null,
  });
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
  const lastFinalScoresFingerprintRef = useRef<string>("");
  const inFlightFinalScoresRef = useRef<boolean>(false);
  const scannedTurnLocalRef = useRef<number | null>(null);

  const matchKey = `${activeChain.id}:${vaultHeistAddress.toLowerCase()}:${matchId?.toString() ?? "none"}:${address?.toLowerCase() ?? "anon"}`;

  useEffect(() => {
    activeMatchKeyRef.current = matchKey;
    lastPrivateFingerprintRef.current = "";
    decryptedTurnFingerprintsRef.current.clear();
    inFlightTurnsRef.current.clear();
    lastFinalScoresFingerprintRef.current = "";
    inFlightFinalScoresRef.current = false;
    scannedTurnLocalRef.current = null;
    setPrivateHud({
      energy: null,
      loot: null,
      smokeBombUsed: null,
      scannedTurn: null,
      scannedMysteryLoot: null,
      cLootBalance: null,
    });
    setDecryptedTurns({});
    setFinalScores(null);
    setActionError(null);
    setExecutionPhase("idle");
    setExecutionDetail("");
  }, [matchKey]);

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

      const currentTurnMovesPromise =
        match.currentTurn >= 1
          ? Promise.all(
              match.players.map(async (playerAddr) => {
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
                return [playerAddr.toLowerCase(), handles] as const;
              })
            ).then((entries) => Object.fromEntries(entries))
          : Promise.resolve<Record<string, TurnMoveHandles>>({});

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

      const resolvedTurnCount =
        match.status === 2
          ? MAX_HEIST_TURNS
          : match.status === 1
            ? Math.max(0, match.currentTurn - 1)
            : 0;

      const resolvedTurnsPromise = Promise.all(
        Array.from({ length: resolvedTurnCount }, (_, idx) => idx + 1).map(
          async (turn): Promise<RawResolvedTurnHandles> => {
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

            return {
              turn,
              publicVaults: [Number(vaults[0][0]), Number(vaults[0][1])],
              vaultWinnerCodeHandles: [
                summary[0][0],
                summary[0][1],
                summary[0][2],
              ],
              revealedMysteryLootHandle: summary[1],
            };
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

      let scannedTurnFromLogs: number | null = scannedTurnLocalRef.current;
      let scannedMysteryHandle: Hex | null = null;

      if (playerState?.scannerUsed && address) {
        if (scannedTurnFromLogs === null) {
          try {
            const logs = await publicClient.getContractEvents({
              address: vaultHeistAddress,
              abi: VAULT_HEIST_ABI,
              eventName: "ScannerActivated",
              args: {
                matchId,
                player: address,
              },
              fromBlock: 0n,
              toBlock: "latest",
            });
            const lastLog = logs[logs.length - 1];
            if (lastLog?.args?.turn !== undefined) {
              scannedTurnFromLogs = Number(lastLog.args.turn);
              scannedTurnLocalRef.current = scannedTurnFromLogs;
            }
          } catch {
            // Some public RPCs restrict wide log ranges; fallback to current turn if scanned live.
          }
        }

        if (scannedTurnFromLogs !== null) {
          if (
            currentTurnVaults &&
            currentTurnVaults.turn === scannedTurnFromLogs
          ) {
            scannedMysteryHandle = currentTurnVaults.mysteryVaultHandle;
          } else {
            const tv = await publicClient.readContract({
              address: vaultHeistAddress,
              abi: VAULT_HEIST_ABI,
              functionName: "getTurnVaults",
              args: [matchId, scannedTurnFromLogs],
            });
            scannedMysteryHandle = tv[1];
          }
        }
      }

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
        scannedTurnFromLogs,
        scannedMysteryHandle,
      };
    },
  });

  const invalidateMatch = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const watchEnabled = Boolean(isDeployed && matchId !== null);

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "MoveSubmitted",
    enabled: watchEnabled,
    onLogs(logs) {
      if (logs.some((log) => log.args.matchId === matchId)) {
        invalidateMatch();
      }
    },
  });

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "TurnResolved",
    enabled: watchEnabled,
    onLogs(logs) {
      if (logs.some((log) => log.args.matchId === matchId)) {
        invalidateMatch();
      }
    },
  });

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "TurnForceResolved",
    enabled: watchEnabled,
    onLogs(logs) {
      if (logs.some((log) => log.args.matchId === matchId)) {
        invalidateMatch();
      }
    },
  });

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "ScannerActivated",
    enabled: watchEnabled,
    onLogs(logs) {
      for (const log of logs) {
        if (log.args.matchId === matchId) {
          if (
            address &&
            log.args.player?.toLowerCase() === address.toLowerCase() &&
            log.args.turn !== undefined
          ) {
            scannedTurnLocalRef.current = Number(log.args.turn);
          }
          invalidateMatch();
        }
      }
    },
  });

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "MatchStarted",
    enabled: watchEnabled,
    onLogs(logs) {
      if (logs.some((log) => log.args.matchId === matchId)) {
        invalidateMatch();
      }
    },
  });

  useWatchContractEvent({
    address: vaultHeistAddress,
    abi: VAULT_HEIST_ABI,
    eventName: "MatchFinalized",
    enabled: watchEnabled,
    onLogs(logs) {
      if (logs.some((log) => log.args.matchId === matchId)) {
        invalidateMatch();
      }
    },
  });

  const snapshot = matchQuery.data ?? null;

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
        const publicResult = await withRelayerRetry(() =>
          relayer.decryptPublicRoundSummary([
            ...turnHandles.vaultWinnerCodeHandles,
            turnHandles.revealedMysteryLootHandle,
          ])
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
        const publicResult = await withRelayerRetry(() =>
          relayer.decryptPublicRoundSummary(rawFinal.scoreHandles)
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

  const decryptPrivateForSnapshot = useCallback(
    async (
      targetSnapshot: VaultHeistOnChainSnapshot,
      optionsArg?: { force?: boolean; extraMysteryHandle?: Hex | null; scannedTurnOverride?: number | null }
    ): Promise<DecryptedPlayerHud | null> => {
      const ps = targetSnapshot.playerState;
      if (!ps || !isConnected || !address) {
        return null;
      }

      const scannedTurn =
        optionsArg?.scannedTurnOverride ??
        targetSnapshot.scannedTurnFromLogs ??
        scannedTurnLocalRef.current;
      const mysteryHandle =
        optionsArg?.extraMysteryHandle ?? targetSnapshot.scannedMysteryHandle;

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
      const clearValues = await withRelayerRetry(() =>
        relayer.decryptPrivateHandles(requests)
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

      if (activeMatchKeyRef.current === capturedMatchKey) {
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
    [address, isConnected, vaultHeistAddress, heistLootTokenAddress, relayer]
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
      snapshot.match.status === 0
    ) {
      return;
    }

    void decryptPrivateForSnapshot(snapshot).catch(() => null);
  }, [
    snapshot,
    relayer.isReady,
    relayer.hasCachedDecryptSession,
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
    if (!isConnected || !address) {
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

    const scanTurn = snapshot.match.currentTurn;
    const mysteryHandle = snapshot.currentTurnVaults?.mysteryVaultHandle ?? null;

    try {
      setExecutionPhase("executing");
      setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

      const txResult = await session.writeWithSessionKey({
        functionName: "activateScanner",
        args: [matchId],
        waitForReceipt: true,
      });
      setLastTxHash(txResult.hash);
      scannedTurnLocalRef.current = scanTurn;

      setExecutionPhase("decrypting");
      setExecutionDetail(EXECUTION_PHASE_LABELS.decrypting);

      const refreshed = await matchQuery.refetch();
      const updatedSnapshot = refreshed.data ?? snapshot;
      const targetHandle =
        updatedSnapshot.currentTurnVaults?.mysteryVaultHandle ?? mysteryHandle;

      let decryptedMysteryLoot: number | null = null;
      if (targetHandle && !isZeroHandle(targetHandle)) {
        const hud = await decryptPrivateForSnapshot(
          {
            ...updatedSnapshot,
            playerState: updatedSnapshot.playerState
              ? { ...updatedSnapshot.playerState, scannerUsed: true }
              : null,
            scannedTurnFromLogs: scanTurn,
            scannedMysteryHandle: targetHandle,
          },
          {
            force: true,
            extraMysteryHandle: targetHandle,
            scannedTurnOverride: scanTurn,
          }
        );
        decryptedMysteryLoot = hud?.scannedMysteryLoot ?? null;
      }

      setExecutionPhase("idle");
      setExecutionDetail("");

      return {
        hash: txResult.hash,
        signerMode: txResult.signerMode,
        turn: scanTurn,
        mysteryLoot: decryptedMysteryLoot,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to scan Mystery Vault.";
      setActionError(message);
      setExecutionPhase("error");
      setExecutionDetail(message);
      throw err;
    }
  }, [
    matchId,
    isConnected,
    address,
    snapshot,
    session,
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
      if (!isConnected || !address) {
        throw new Error("Connect your wallet before locking your heist move.");
      }
      if (!snapshot || snapshot.match.status !== 1) {
        throw new Error("Match must be active to lock a heist move.");
      }
      if (!snapshot.playerState?.joined) {
        throw new Error("You are not a participant in this match.");
      }
      if (snapshot.submittedByPlayer[address.toLowerCase()]) {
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

        // Phase 2: Homomorphic execution on Sepolia
        setExecutionPhase("executing");
        setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

        const txResult = await session.writeWithSessionKey({
          functionName: "submitMove",
          args: [
            matchId,
            address,
            encrypted.targetVaultHandle,
            encrypted.bidAmountHandle,
            encrypted.useSmokeBombHandle,
            encrypted.inputProof,
          ],
          waitForReceipt: true,
          forceMainWallet,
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

          if (turnResolved && updatedSnapshot.playerState) {
            await decryptPrivateForSnapshot(updatedSnapshot, {
              force: true,
            }).catch(() => {
              // Keep turn summary visible even if user cancels optional EIP-712 prompt
              return null;
            });
          }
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
      isConnected,
      address,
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
  }, [matchId, session, matchQuery]);

  const forceResolveExpiredTurn = useCallback(async () => {
    setActionError(null);
    if (matchId === null) {
      throw new Error("Invalid match ID.");
    }
    if (!isConnected || !address) {
      throw new Error("Connect your wallet to force-resolve an expired turn.");
    }
    if (!isDeployed) {
      throw new Error("VaultHeist contract is not deployed on this network.");
    }

    try {
      setExecutionPhase("executing");
      setExecutionDetail(EXECUTION_PHASE_LABELS.executing);

      const hash = await writeContractAsync({
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "forceResolveExpiredTurn",
        args: [matchId],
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
    isConnected,
    address,
    isDeployed,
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
    refetch: matchQuery.refetch,
  };
}
