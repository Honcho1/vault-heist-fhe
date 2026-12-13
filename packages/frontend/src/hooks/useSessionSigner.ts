"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createWalletClient,
  formatEther,
  http,
  parseEther,
  zeroAddress,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from "viem";
import {
  generatePrivateKey,
  privateKeyToAccount,
  type PrivateKeyAccount,
} from "viem/accounts";
import {
  useAccount,
  usePublicClient,
  useSendTransaction,
  useWriteContract,
} from "wagmi";
import { VAULT_HEIST_ABI, type EvmAddress } from "@/lib/contracts";
import {
  assertTransactionReady,
  type WalletNetworkContext,
} from "@/lib/networkGuard";
import {
  SESSION_JOURNAL_STORAGE_PREFIX,
  SESSION_MODE_STORAGE_PREFIX,
  SESSION_PK_STORAGE_PREFIX,
  SESSION_RETIRED_STORAGE_PREFIX,
  SessionLockContentionError,
  acknowledgeUnresolvedSessionOperation,
  canArchiveRetiredSessionKey,
  classifyOnChainDelegation,
  defaultSessionCoordinator,
  executeBoundSessionWrite,
  executeMatchAuthorization,
  executeSafeSessionRotation,
  executeSessionFunding,
  executeSessionRevocation,
  executeSessionSweep,
  getSessionJournalStorageKey,
  getSessionModeStorageKey,
  getSessionPkStorageKey,
  getSessionRetiredStorageKey,
  initializeOrLoadSessionAccount,
  inspectRetiredSessionKeyArchive,
  isWebLocksAvailable,
  prepareSweepTransaction,
  readPendingSessionOperations,
  readRetiredSessionKeys,
  readStoredSessionMode,
  readStoredSessionPrivateKey,
  reconcilePendingSessionOperations,
  removeRetiredSessionKey,
  writeStoredSessionMode,
  writeStoredSessionPrivateKey,
  type DelegationStatus,
  type LiveSessionSnapshot,
  type PendingSessionOperation,
  type PendingTxLookupOutcome,
  type ReceiptOutcome,
  type ReceiptWaitHooks,
  type RetiredSessionKeySummary,
  type RevocationResult,
  type SafeRotationResult,
  type SweepResult,
} from "@/lib/sessionLifecycle";
import {
  ACTIVE_CHAIN,
  CHAIN_CONFIG_ERROR,
  getRpcUrl,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";

export const DEFAULT_SESSION_TOP_UP = parseEther("0.005");
export const DEFAULT_MIN_SESSION_BALANCE = parseEther("0.002");
export const MIN_TX_GAS_BALANCE = parseEther("0.0002");

const WEB_LOCKS_REQUIRED_MESSAGE =
  "Browser cross-tab Web Locks are unavailable (requires a modern browser and secure HTTPS/localhost context). Ephemeral session wallet generation, migration, funding, rotation, and sweeping are disabled; standard main-wallet gameplay and emergency on-chain revocation remain available.";

let hookInstanceCounter = 0;

export type SessionWriteRequest =
  | {
      functionName: "activateScanner";
      args: readonly [bigint];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
      expectedSignerAddress?: EvmAddress;
      allowMainWalletFallback?: boolean;
    }
  | {
      functionName: "submitMove";
      args: readonly [bigint, EvmAddress, Hex, Hex, Hex, Hex];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
      expectedSignerAddress?: EvmAddress;
      allowMainWalletFallback?: boolean;
    }
  | {
      functionName: "startMultiplayerMatch";
      args: readonly [bigint];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
      expectedSignerAddress?: EvmAddress;
      allowMainWalletFallback?: boolean;
    };

export interface FundSessionResult {
  funded: boolean;
  hash?: Hash;
  balance?: bigint;
  skippedReason?: string;
}

export interface SessionWriteResult {
  hash: Hash;
  signerMode: "session" | "wallet";
  receipt?: TransactionReceipt;
}

interface BoundSessionState {
  ownerAddress: EvmAddress;
  chainId: number;
  account: PrivateKeyAccount;
  privateKey: Hex;
}

function getDefaultLocalStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function useSessionSigner() {
  const { address, isConnected, chainId: walletChainId } = useAccount();
  const activeChain = ACTIVE_CHAIN;
  const publicClient = usePublicClient({ chainId: activeChain.id });
  const { sendTransactionAsync } = useSendTransaction();
  const { writeContractAsync } = useWriteContract();

  const instanceIdRef = useRef<string>("");
  if (!instanceIdRef.current) {
    instanceIdRef.current = `session-hook-${++hookInstanceCounter}`;
  }

  const addressRef = useRef(address);
  const isConnectedRef = useRef(isConnected);
  const walletChainIdRef = useRef(walletChainId);
  addressRef.current = address;
  isConnectedRef.current = isConnected;
  walletChainIdRef.current = walletChainId;

  const signerEpochRef = useRef<number>(0);

  const [sessionState, setSessionState] = useState<BoundSessionState | null>(null);
  const effectiveSessionState =
    sessionState &&
    isConnected &&
    address &&
    sessionState.ownerAddress.toLowerCase() === address.toLowerCase() &&
    sessionState.chainId === activeChain.id
      ? sessionState
      : null;

  const sessionStateRef = useRef<BoundSessionState | null>(null);
  sessionStateRef.current = effectiveSessionState;

  const [webLocksAvailable, setWebLocksAvailable] = useState<boolean>(true);
  const [useSessionKey, setUseSessionKeyState] = useState<boolean>(true);
  const useSessionKeyRef = useRef<boolean>(useSessionKey);
  useSessionKeyRef.current = useSessionKey;

  const [sessionBalance, setSessionBalance] = useState<bigint | null>(null);
  const [onChainSessionKey, setOnChainSessionKey] = useState<EvmAddress | null>(
    null
  );
  const [delegationStatus, setDelegationStatus] =
    useState<DelegationStatus>("unknown");
  const [storageError, setStorageError] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [unresolvedOperations, setUnresolvedOperations] = useState<
    PendingSessionOperation[]
  >([]);
  const [retiredKeys, setRetiredKeys] = useState<RetiredSessionKeySummary[]>(
    []
  );

  const [isFunding, setIsFunding] = useState<boolean>(false);
  const [isSigning, setIsSigning] = useState<boolean>(false);
  const [isRevoking, setIsRevoking] = useState<boolean>(false);
  const [isSweeping, setIsSweeping] = useState<boolean>(false);
  const [isRotating, setIsRotating] = useState<boolean>(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const vaultHeistAddress = useMemo(
    () => getVaultHeistAddress(activeChain.id),
    [activeChain.id]
  );

  const getLatestTxContext = useCallback(
    (requireDeployedContract = true): WalletNetworkContext => ({
      isConnected: isConnectedRef.current,
      address: addressRef.current,
      walletChainId: walletChainIdRef.current,
      expectedChainId: activeChain.id,
      expectedChainName: activeChain.name,
      contractAddress: vaultHeistAddress,
      requireDeployedContract,
      configError: CHAIN_CONFIG_ERROR,
    }),
    [activeChain.id, activeChain.name, vaultHeistAddress]
  );

  const isWrongNetwork =
    isConnected &&
    (Boolean(CHAIN_CONFIG_ERROR) || walletChainId !== activeChain.id);

  const loadArchiveState = useCallback(
    (walletAddr: EvmAddress, storage: Storage | null) => {
      const inspected = inspectRetiredSessionKeyArchive(
        activeChain.id,
        walletAddr,
        storage
      );
      if (!inspected.ok) {
        setArchiveError(inspected.error);
        setRetiredKeys([]);
        return;
      }
      setArchiveError(null);
      setRetiredKeys(
        inspected.entries.map((r) => ({
          address: r.address,
          chainId: r.chainId,
          ownerAddress: r.ownerAddress,
          retiredAt: r.retiredAt,
          reason: r.reason,
          balance: null,
        }))
      );
    },
    [activeChain.id]
  );

  const readOnlySyncWithoutWebLocks = useCallback(
    (walletAddr: EvmAddress) => {
      const storage = getDefaultLocalStorage();
      const existingV2 = readStoredSessionPrivateKey(
        activeChain.id,
        walletAddr,
        storage
      );
      if (existingV2) {
        const bound: BoundSessionState = {
          ownerAddress: walletAddr,
          chainId: activeChain.id,
          account: privateKeyToAccount(existingV2),
          privateKey: existingV2,
        };
        sessionStateRef.current = bound;
        setSessionState(bound);
      } else {
        sessionStateRef.current = null;
        setSessionState(null);
      }
      useSessionKeyRef.current = false;
      setUseSessionKeyState(false);
      setStorageError(WEB_LOCKS_REQUIRED_MESSAGE);
      setUnresolvedOperations(
        readPendingSessionOperations(activeChain.id, walletAddr, storage)
      );
      loadArchiveState(walletAddr, storage);
    },
    [activeChain.id, loadArchiveState]
  );

  const syncLocalSessionFromStorage = useCallback(
    (walletAddr: EvmAddress, syncOptions?: { emitSyncIfChanged?: boolean }) => {
      const storage = getDefaultLocalStorage();
      if (!isWebLocksAvailable()) {
        setWebLocksAvailable(false);
        readOnlySyncWithoutWebLocks(walletAddr);
        return;
      }
      setWebLocksAvailable(true);

      const initRes = initializeOrLoadSessionAccount({
        chainId: activeChain.id,
        walletAddress: walletAddr,
        storage,
        generateKey: generatePrivateKey,
      });

      if (initRes.ok) {
        const nextBound: BoundSessionState = {
          ownerAddress: walletAddr,
          chainId: activeChain.id,
          account: privateKeyToAccount(initRes.privateKey),
          privateKey: initRes.privateKey,
        };
        sessionStateRef.current = nextBound;
        setSessionState(nextBound);
        setStorageError(null);

        const storedMode = readStoredSessionMode(
          activeChain.id,
          walletAddr,
          storage
        );
        const resolvedMode = storedMode === null ? true : storedMode;
        useSessionKeyRef.current = resolvedMode;
        setUseSessionKeyState(resolvedMode);

        if (
          syncOptions?.emitSyncIfChanged &&
          (initRes.created || initRes.migrated)
        ) {
          defaultSessionCoordinator.emitSessionSync({
            chainId: activeChain.id,
            walletAddress: walletAddr,
            reason: "initialized",
            sessionAddress: initRes.address,
            sourceId: instanceIdRef.current,
          });
        }
      } else {
        sessionStateRef.current = null;
        setSessionState(null);
        setStorageError(initRes.error);
        useSessionKeyRef.current = false;
        setUseSessionKeyState(false);
      }

      setUnresolvedOperations(
        readPendingSessionOperations(activeChain.id, walletAddr, storage)
      );
      loadArchiveState(walletAddr, storage);
    },
    [activeChain.id, loadArchiveState, readOnlySyncWithoutWebLocks]
  );

  // Sync account & bump epoch when wallet address, chain, or connection changes
  useEffect(() => {
    signerEpochRef.current += 1;
    const locksOk = isWebLocksAvailable();
    setWebLocksAvailable(locksOk);

    if (!address || !isConnected) {
      sessionStateRef.current = null;
      setSessionState(null);
      setSessionBalance(null);
      setOnChainSessionKey(null);
      setDelegationStatus("unknown");
      setStorageError(null);
      setArchiveError(null);
      setUnresolvedOperations([]);
      setRetiredKeys([]);
      return;
    }

    if (!locksOk) {
      readOnlySyncWithoutWebLocks(address);
      return;
    }

    const storage = getDefaultLocalStorage();
    const existingV2 = readStoredSessionPrivateKey(
      activeChain.id,
      address,
      storage
    );
    if (existingV2) {
      syncLocalSessionFromStorage(address);
      return;
    }

    let cancelled = false;
    void defaultSessionCoordinator
      .runExclusive(
        { chainId: activeChain.id, walletAddress: address },
        "init",
        async () => {
          if (cancelled) return;
          syncLocalSessionFromStorage(address, { emitSyncIfChanged: true });
        },
        { waitIfLocked: true }
      )
      .catch((err) => {
        if (!cancelled) {
          // R-03: Never fall back to unlocked init/migration when lock fails
          sessionStateRef.current = null;
          setSessionState(null);
          useSessionKeyRef.current = false;
          setUseSessionKeyState(false);
          setStorageError(
            err instanceof Error
              ? err.message
              : "Failed to coordinate browser storage lock for session wallet."
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    address,
    isConnected,
    walletChainId,
    activeChain.id,
    readOnlySyncWithoutWebLocks,
    syncLocalSessionFromStorage,
  ]);

  // Cross-tab & source-aware same-tab synchronization
  useEffect(() => {
    if (typeof window === "undefined" || !address || !isConnected) {
      return;
    }

    const expectedPkKey = getSessionPkStorageKey(activeChain.id, address);
    const expectedModeKey = getSessionModeStorageKey(activeChain.id, address);
    const expectedJournalKey = getSessionJournalStorageKey(
      activeChain.id,
      address
    );
    const expectedRetiredKey = getSessionRetiredStorageKey(
      activeChain.id,
      address
    );

    const reloadFromStorage = () => {
      signerEpochRef.current += 1;
      const locksOk = isWebLocksAvailable();
      setWebLocksAvailable(locksOk);
      if (!locksOk) {
        readOnlySyncWithoutWebLocks(address);
      } else {
        const storage = getDefaultLocalStorage();
        const existingV2 = readStoredSessionPrivateKey(
          activeChain.id,
          address,
          storage
        );
        if (existingV2) {
          syncLocalSessionFromStorage(address);
        } else {
          // Read-only refresh of journal/archive without generating a competing key mid-flight
          setUnresolvedOperations(
            readPendingSessionOperations(activeChain.id, address, storage)
          );
          loadArchiveState(address, storage);
        }
      }
      setSessionBalance(null);
    };

    const handleStorageChange = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) {
        return;
      }

      const key = event.key;
      if (
        key === null ||
        key === expectedPkKey ||
        key === expectedModeKey ||
        key === expectedJournalKey ||
        key === expectedRetiredKey ||
        key.startsWith(SESSION_PK_STORAGE_PREFIX) ||
        key.startsWith(SESSION_MODE_STORAGE_PREFIX) ||
        key.startsWith(SESSION_JOURNAL_STORAGE_PREFIX) ||
        key.startsWith(SESSION_RETIRED_STORAGE_PREFIX)
      ) {
        reloadFromStorage();
      }
    };

    const unsubscribeSameTab = defaultSessionCoordinator.subscribeSessionSync(
      (syncEvent) => {
        if (
          syncEvent.chainId === activeChain.id &&
          syncEvent.walletAddress.toLowerCase() === address.toLowerCase()
        ) {
          reloadFromStorage();
        }
      },
      { ignoreSourceId: instanceIdRef.current }
    );

    window.addEventListener("storage", handleStorageChange);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
      unsubscribeSameTab();
    };
  }, [
    address,
    isConnected,
    activeChain.id,
    loadArchiveState,
    readOnlySyncWithoutWebLocks,
    syncLocalSessionFromStorage,
  ]);

  const setUseSessionKey = useCallback(
    (enabled: boolean) => {
      if (enabled && (!isWebLocksAvailable() || storageError)) {
        return;
      }
      useSessionKeyRef.current = enabled;
      setUseSessionKeyState(enabled);
      if (address && typeof window !== "undefined" && isWebLocksAvailable()) {
        writeStoredSessionMode(
          activeChain.id,
          address,
          enabled,
          getDefaultLocalStorage()
        );
        defaultSessionCoordinator.emitSessionSync({
          chainId: activeChain.id,
          walletAddress: address,
          reason: "mode_changed",
          sourceId: instanceIdRef.current,
        });
      }
    },
    [address, activeChain.id, storageError]
  );

  const sessionAccount = effectiveSessionState?.account ?? null;
  const sessionAddress = sessionAccount?.address ?? null;
  const isSessionAuthorizedOnChain = delegationStatus === "local_authorized";

  const lookupTxStatus = useCallback(
    async (hash: Hash): Promise<PendingTxLookupOutcome> => {
      if (!publicClient) {
        return { state: "rpc_error", message: "RPC client unavailable." };
      }
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash });
        return {
          state:
            receipt.status === "success"
              ? "confirmed_success"
              : "confirmed_reverted",
        };
      } catch (receiptErr) {
        const errName = (receiptErr as { name?: string })?.name ?? "";
        const msg =
          receiptErr instanceof Error
            ? receiptErr.message
            : String(receiptErr);
        const isReceiptMissing =
          errName === "TransactionReceiptNotFoundError" ||
          msg.toLowerCase().includes("receipt could not be found");

        if (!isReceiptMissing) {
          return { state: "rpc_error", message: msg };
        }

        try {
          await publicClient.getTransaction({ hash });
          return { state: "pending" };
        } catch (txErr) {
          const txName = (txErr as { name?: string })?.name ?? "";
          const txMsg =
            txErr instanceof Error ? txErr.message : String(txErr);
          if (
            txName === "TransactionNotFoundError" ||
            txMsg.toLowerCase().includes("could not be found")
          ) {
            return { state: "not_found" };
          }
          return { state: "rpc_error", message: txMsg };
        }
      }
    },
    [publicClient]
  );

  const waitTrackedReceipt = useCallback(
    async (hash: Hash, hooks?: ReceiptWaitHooks): Promise<ReceiptOutcome> => {
      if (!publicClient) {
        throw new Error("RPC client unavailable to wait for receipt.");
      }
      let cancelledByReplacement = false;
      let replacementHash: Hash | undefined;

      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        onReplaced: (replacement) => {
          replacementHash = replacement.transaction?.hash;
          if (replacement.reason === "cancelled") {
            cancelledByReplacement = true;
          }
          hooks?.onReplaced?.({
            reason: replacement.reason,
            hash: replacementHash,
          });
        },
      });

      if (cancelledByReplacement) {
        return { status: "cancelled", replacementHash };
      }
      return {
        status: receipt.status === "success" ? "success" : "reverted",
        replacementHash,
      };
    },
    [publicClient]
  );

  const refreshSessionStatus = useCallback(async () => {
    if (!publicClient || !address || !isConnected) {
      setSessionBalance(null);
      setOnChainSessionKey(null);
      setDelegationStatus("unknown");
      return;
    }

    const storage = getDefaultLocalStorage();
    const currentSessionAddr = sessionStateRef.current?.account.address ?? null;

    if (currentSessionAddr) {
      try {
        const balance = await publicClient.getBalance({
          address: currentSessionAddr,
        });
        if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
          setSessionBalance(balance);
        }
      } catch {
        // Keep previous balance on transient RPC error
      }
    } else {
      setSessionBalance(null);
    }

    if (isContractDeployed(vaultHeistAddress)) {
      try {
        const authorizedKey = await publicClient.readContract({
          address: vaultHeistAddress,
          abi: VAULT_HEIST_ABI,
          functionName: "sessionKeyOf",
          args: [address],
        });
        if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
          setOnChainSessionKey(authorizedKey);
          setDelegationStatus(
            classifyOnChainDelegation(authorizedKey, currentSessionAddr, true)
          );
        }
      } catch {
        if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
          setDelegationStatus("unknown");
        }
      }
    } else {
      setOnChainSessionKey(null);
      setDelegationStatus("none");
    }

    if (isWebLocksAvailable()) {
      try {
        const remainingOps = await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: address },
          "journal",
          () =>
            reconcilePendingSessionOperations({
              chainId: activeChain.id,
              walletAddress: address,
              storage,
              lookupTransactionStatus: lookupTxStatus,
            })
        );
        if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
          setUnresolvedOperations(remainingOps);
        }
      } catch (err) {
        if (!(err instanceof SessionLockContentionError)) {
          if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
            setUnresolvedOperations(
              readPendingSessionOperations(activeChain.id, address, storage)
            );
          }
        }
      }
    } else {
      setUnresolvedOperations(
        readPendingSessionOperations(activeChain.id, address, storage)
      );
    }

    const inspectedArchive = inspectRetiredSessionKeyArchive(
      activeChain.id,
      address,
      storage
    );
    if (!inspectedArchive.ok) {
      if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
        setArchiveError(inspectedArchive.error);
        setRetiredKeys([]);
      }
      return;
    }

    if (inspectedArchive.entries.length === 0) {
      if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
        setArchiveError(null);
        setRetiredKeys([]);
      }
    } else {
      const summaries = await Promise.all(
        inspectedArchive.entries.map(
          async (entry): Promise<RetiredSessionKeySummary> => {
            let bal: bigint | null = null;
            try {
              bal = await publicClient.getBalance({ address: entry.address });
            } catch {
              bal = null;
            }
            return {
              address: entry.address,
              chainId: entry.chainId,
              ownerAddress: entry.ownerAddress,
              retiredAt: entry.retiredAt,
              reason: entry.reason,
              balance: bal,
            };
          }
        )
      );
      if (addressRef.current?.toLowerCase() === address.toLowerCase()) {
        setArchiveError(null);
        setRetiredKeys(summaries);
      }
    }
  }, [
    publicClient,
    address,
    isConnected,
    vaultHeistAddress,
    activeChain.id,
    lookupTxStatus,
  ]);

  useEffect(() => {
    void refreshSessionStatus();
  }, [refreshSessionStatus]);

  const makeSweepPreparer = useCallback(() => {
    if (!publicClient) {
      throw new Error("RPC client unavailable to estimate sweep gas.");
    }
    return async ({
      from,
      to,
      balance,
    }: {
      from: EvmAddress;
      to: EvmAddress;
      balance: bigint;
    }) =>
      prepareSweepTransaction({
        from,
        to,
        balance,
        estimateGas: ({ from: estFrom, to: estTo, value }) =>
          publicClient.estimateGas({
            account: estFrom,
            to: estTo,
            value,
          }),
        estimateFeesPerGas: () => publicClient.estimateFeesPerGas(),
        getGasPrice: () => publicClient.getGasPrice(),
        getBytecode: (addr) => publicClient.getBytecode({ address: addr }),
      });
  }, [publicClient]);

  const sendPreparedSweepTx = useCallback(
    async ({
      signerAccount,
      to,
      value,
      gas,
      feeParams,
    }: {
      signerAccount: PrivateKeyAccount;
      to: EvmAddress;
      value: bigint;
      gas: bigint;
      feeParams:
        | { type: "eip1559"; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
        | { type: "legacy"; gasPrice: bigint };
    }): Promise<Hash> => {
      const sessionWalletClient = createWalletClient({
        account: signerAccount,
        chain: activeChain,
        transport: http(getRpcUrl(activeChain.id)),
      });

      if (feeParams.type === "eip1559") {
        return sessionWalletClient.sendTransaction({
          account: signerAccount,
          chain: activeChain,
          to,
          value,
          gas,
          maxFeePerGas: feeParams.maxFeePerGas,
          maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        });
      }

      return sessionWalletClient.sendTransaction({
        account: signerAccount,
        chain: activeChain,
        to,
        value,
        gas,
        gasPrice: feeParams.gasPrice,
      });
    },
    [activeChain]
  );

  const performRevokeOnChainUnlocked =
    useCallback(async (): Promise<RevocationResult> => {
      if (!publicClient) {
        throw new Error("RPC client unavailable for session key revocation.");
      }
      const locksOk = isWebLocksAvailable();
      // R-03: Emergency revocation without Web Locks avoids unsafe unlocked storage mutations
      const storage = locksOk ? getDefaultLocalStorage() : null;

      const result = await executeSessionRevocation({
        expectedChainId: activeChain.id,
        vaultHeistAddress,
        sessionAddressForJournal: sessionStateRef.current?.account.address ?? null,
        storage,
        getValidatedContext: () =>
          assertTransactionReady(() => getLatestTxContext(true)),
        readOnChainSessionKey: async (player) =>
          publicClient.readContract({
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "sessionKeyOf",
            args: [player],
          }),
        submitRevokeTx: async ({ account, chainId }) =>
          writeContractAsync({
            account,
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "setSessionKey",
            args: [zeroAddress],
            chainId,
          }),
        waitForReceipt: waitTrackedReceipt,
        onRevocationConfirmed: () => {
          signerEpochRef.current += 1;
          setOnChainSessionKey(zeroAddress);
          setDelegationStatus("none");
          useSessionKeyRef.current = false;
          setUseSessionKeyState(false);
          const owner = addressRef.current;
          if (owner && locksOk) {
            writeStoredSessionMode(activeChain.id, owner, false, storage);
            defaultSessionCoordinator.emitSessionSync({
              chainId: activeChain.id,
              walletAddress: owner,
              reason: "revoked",
              sourceId: instanceIdRef.current,
            });
          }
        },
      });

      await refreshSessionStatus();
      return result;
    }, [
      publicClient,
      activeChain.id,
      vaultHeistAddress,
      getLatestTxContext,
      writeContractAsync,
      waitTrackedReceipt,
      refreshSessionStatus,
    ]);

  const revokeSessionKey = useCallback(async (): Promise<RevocationResult> => {
    setLastError(null);
    const ctx = assertTransactionReady(() => getLatestTxContext(true));
    setIsRevoking(true);
    try {
      return await defaultSessionCoordinator.runExclusive(
        { chainId: activeChain.id, walletAddress: ctx.account },
        "revoke",
        performRevokeOnChainUnlocked
      );
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to revoke session key on-chain.";
      setLastError(message);
      await refreshSessionStatus();
      throw err;
    } finally {
      setIsRevoking(false);
    }
  }, [
    activeChain.id,
    getLatestTxContext,
    performRevokeOnChainUnlocked,
    refreshSessionStatus,
  ]);

  const sweepSessionFunds = useCallback(
    async (userConfirmed: boolean): Promise<SweepResult> => {
      setLastError(null);
      const ctx = assertTransactionReady(() => getLatestTxContext(false));
      setIsSweeping(true);
      try {
        return await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: ctx.account },
          "sweep",
          async () => {
            const currentBound = sessionStateRef.current;
            if (!currentBound || !publicClient) {
              throw new Error(
                "No local ephemeral session wallet available to sweep."
              );
            }
            const capturedEpoch = signerEpochRef.current;
            const storage = getDefaultLocalStorage();

            const result = await executeSessionSweep({
              expectedChainId: activeChain.id,
              sessionAddress: currentBound.account.address,
              sessionOwnerAddress: currentBound.ownerAddress,
              userConfirmed,
              storage,
              getValidatedContext: () =>
                assertTransactionReady(() => getLatestTxContext(false)),
              getSessionBalance: (addr) =>
                publicClient.getBalance({ address: addr }),
              prepareSweep: makeSweepPreparer(),
              sendSweepTx: async ({ to, value, gas, feeParams }) => {
                if (
                  capturedEpoch !== signerEpochRef.current ||
                  sessionStateRef.current?.account.address.toLowerCase() !==
                    currentBound.account.address.toLowerCase()
                ) {
                  throw new Error(
                    "Session signer changed during sweep preparation; aborted."
                  );
                }
                return sendPreparedSweepTx({
                  signerAccount: currentBound.account,
                  to,
                  value,
                  gas,
                  feeParams,
                });
              },
              waitForReceipt: waitTrackedReceipt,
            });

            setSessionBalance(result.remainingBalance);
            await refreshSessionStatus();
            return result;
          }
        );
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to sweep session wallet balance.";
        setLastError(message);
        await refreshSessionStatus();
        throw err;
      } finally {
        setIsSweeping(false);
      }
    },
    [
      activeChain.id,
      getLatestTxContext,
      publicClient,
      makeSweepPreparer,
      sendPreparedSweepTx,
      waitTrackedReceipt,
      refreshSessionStatus,
    ]
  );

  const sweepRetiredSessionKey = useCallback(
    async (
      retiredAddress: EvmAddress,
      userConfirmed: boolean
    ): Promise<SweepResult> => {
      setLastError(null);
      const ctx = assertTransactionReady(() => getLatestTxContext(false));
      setIsSweeping(true);
      try {
        return await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: ctx.account },
          "sweep",
          async () => {
            if (!publicClient) {
              throw new Error("RPC client unavailable to sweep retired key.");
            }
            const storage = getDefaultLocalStorage();
            const retiredEntry = readRetiredSessionKeys(
              activeChain.id,
              ctx.account,
              storage
            ).find(
              (entry) =>
                entry.address.toLowerCase() === retiredAddress.toLowerCase()
            );

            if (!retiredEntry) {
              throw new Error(
                "Retired session key was not found in local recovery storage."
              );
            }

            const retiredAccount = privateKeyToAccount(retiredEntry.privateKey);
            const result = await executeSessionSweep({
              expectedChainId: activeChain.id,
              sessionAddress: retiredAccount.address,
              sessionOwnerAddress: retiredEntry.ownerAddress,
              userConfirmed,
              storage,
              getValidatedContext: () =>
                assertTransactionReady(() => getLatestTxContext(false)),
              getSessionBalance: (addr) =>
                publicClient.getBalance({ address: addr }),
              prepareSweep: makeSweepPreparer(),
              sendSweepTx: async ({ to, value, gas, feeParams }) =>
                sendPreparedSweepTx({
                  signerAccount: retiredAccount,
                  to,
                  value,
                  gas,
                  feeParams,
                }),
              waitForReceipt: waitTrackedReceipt,
            });

            const pendingForRetired = readPendingSessionOperations(
              activeChain.id,
              ctx.account,
              storage
            ).some(
              (op) =>
                op.sessionAddress.toLowerCase() ===
                retiredAccount.address.toLowerCase()
            );

            if (result.remainingBalance === 0n && !pendingForRetired) {
              removeRetiredSessionKey(
                activeChain.id,
                ctx.account,
                retiredAccount.address,
                storage
              );
            }

            await refreshSessionStatus();
            return result;
          }
        );
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to sweep retired session wallet.";
        setLastError(message);
        await refreshSessionStatus();
        throw err;
      } finally {
        setIsSweeping(false);
      }
    },
    [
      activeChain.id,
      getLatestTxContext,
      publicClient,
      makeSweepPreparer,
      sendPreparedSweepTx,
      waitTrackedReceipt,
      refreshSessionStatus,
    ]
  );

  const rotateSessionKey = useCallback(
    async (options?: {
      allowDustDiscard?: boolean;
    }): Promise<SafeRotationResult> => {
      setLastError(null);
      const ctx = assertTransactionReady(() => getLatestTxContext(true));
      setIsRotating(true);
      try {
        return await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: ctx.account },
          "rotate",
          async () => {
            const currentBound = sessionStateRef.current;
            if (!currentBound || !publicClient) {
              throw new Error(
                `Connect your wallet on ${activeChain.name} before rotating session keys.`
              );
            }
            const storage = getDefaultLocalStorage();

            const rotationResult = await executeSafeSessionRotation({
              expectedChainId: activeChain.id,
              currentSessionAddress: currentBound.account.address,
              currentPrivateKey: currentBound.privateKey,
              allowDustDiscard: options?.allowDustDiscard,
              storage,
              getValidatedContext: () =>
                assertTransactionReady(() => getLatestTxContext(true)),
              getSignerEpoch: () => signerEpochRef.current,
              readStoredPrivateKey: (walletAddr) =>
                readStoredSessionPrivateKey(activeChain.id, walletAddr, storage),
              readOnChainSessionKey: (player) =>
                publicClient.readContract({
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: "sessionKeyOf",
                  args: [player],
                }),
              getSessionBalance: (addr) =>
                publicClient.getBalance({ address: addr }),
              getTransactionCount: (addr, blockTag) =>
                publicClient.getTransactionCount({ address: addr, blockTag }),
              reconcilePendingOps: (walletAddr) =>
                reconcilePendingSessionOperations({
                  chainId: activeChain.id,
                  walletAddress: walletAddr,
                  storage,
                  lookupTransactionStatus: lookupTxStatus,
                }),
              checkArchiveCapacity: () =>
                canArchiveRetiredSessionKey({
                  chainId: activeChain.id,
                  walletAddress: ctx.account,
                  candidateAddress: currentBound.account.address,
                  storage,
                }),
              prepareSweep: makeSweepPreparer(),
              revokeOnChain: performRevokeOnChainUnlocked,
              generateReplacementKey: () => {
                const privateKey = generatePrivateKey();
                const account = privateKeyToAccount(privateKey);
                return { privateKey, address: account.address };
              },
              persistNewKey: (walletAddr, privateKey) =>
                writeStoredSessionPrivateKey(
                  activeChain.id,
                  walletAddr,
                  privateKey,
                  storage
                ),
              verifyStoredKey: (walletAddr) =>
                readStoredSessionPrivateKey(activeChain.id, walletAddr, storage),
              onRotationCommitted: ({ privateKey, address: nextAddr }) => {
                signerEpochRef.current += 1;
                const nextBound: BoundSessionState = {
                  ownerAddress: ctx.account,
                  chainId: activeChain.id,
                  account: privateKeyToAccount(privateKey),
                  privateKey,
                };
                sessionStateRef.current = nextBound;
                setSessionState(nextBound);
                setSessionBalance(0n);
                setOnChainSessionKey(zeroAddress);
                setDelegationStatus("none");
                defaultSessionCoordinator.emitSessionSync({
                  chainId: activeChain.id,
                  walletAddress: ctx.account,
                  reason: "rotated",
                  sessionAddress: nextAddr,
                  sourceId: instanceIdRef.current,
                });
              },
            });

            if (rotationResult.rotated) {
              await refreshSessionStatus();
            }
            return rotationResult;
          }
        );
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to rotate ephemeral session key.";
        setLastError(message);
        await refreshSessionStatus();
        throw err;
      } finally {
        setIsRotating(false);
      }
    },
    [
      activeChain.id,
      activeChain.name,
      getLatestTxContext,
      publicClient,
      vaultHeistAddress,
      lookupTxStatus,
      makeSweepPreparer,
      performRevokeOnChainUnlocked,
      refreshSessionStatus,
    ]
  );

  const fundSessionIfNeededUnlocked = useCallback(
    async (options?: {
      minBalance?: bigint;
      topUpAmount?: bigint;
      force?: boolean;
    }): Promise<FundSessionResult> => {
      const currentBound = sessionStateRef.current;
      if (!currentBound) {
        return { funded: false, skippedReason: "no-session-key" };
      }
      if (!useSessionKeyRef.current && !options?.force) {
        return { funded: false, skippedReason: "standard-wallet-mode" };
      }
      if (!publicClient) {
        throw new Error("RPC client unavailable to fund session wallet.");
      }

      const storage = getDefaultLocalStorage();
      setIsFunding(true);
      try {
        const res = await executeSessionFunding({
          expectedChainId: activeChain.id,
          sessionAddress: currentBound.account.address,
          minBalance: options?.minBalance ?? DEFAULT_MIN_SESSION_BALANCE,
          topUpAmount: options?.topUpAmount ?? DEFAULT_SESSION_TOP_UP,
          force: options?.force,
          storage,
          getValidatedContext: () =>
            assertTransactionReady(() => getLatestTxContext(true)),
          getSignerEpoch: () => signerEpochRef.current,
          getSessionBalance: (addr) =>
            publicClient.getBalance({ address: addr }),
          sendFundingTx: async ({ account, to, value, chainId }) =>
            sendTransactionAsync({
              account,
              to,
              value,
              chainId,
            }),
          waitForReceipt: waitTrackedReceipt,
        });
        setSessionBalance(res.balance);
        await refreshSessionStatus();
        return res;
      } finally {
        setIsFunding(false);
      }
    },
    [
      publicClient,
      activeChain.id,
      getLatestTxContext,
      sendTransactionAsync,
      waitTrackedReceipt,
      refreshSessionStatus,
    ]
  );

  const fundSessionIfNeeded = useCallback(
    async (options?: {
      minBalance?: bigint;
      topUpAmount?: bigint;
      force?: boolean;
    }): Promise<FundSessionResult> => {
      setLastError(null);
      const initialCtx = assertTransactionReady(() => getLatestTxContext(true));
      try {
        return await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: initialCtx.account },
          "fund",
          () => fundSessionIfNeededUnlocked(options)
        );
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to fund ephemeral session key.";
        setLastError(message);
        await refreshSessionStatus();
        throw err;
      }
    },
    [
      activeChain.id,
      getLatestTxContext,
      fundSessionIfNeededUnlocked,
      refreshSessionStatus,
    ]
  );

  const getLiveSessionSnapshot = useCallback((): LiveSessionSnapshot => {
    const owner = addressRef.current ?? zeroAddress;
    const bound = sessionStateRef.current;
    const locksOk = isWebLocksAvailable();
    const validForOwner =
      locksOk &&
      bound &&
      owner !== zeroAddress &&
      bound.ownerAddress.toLowerCase() === owner.toLowerCase() &&
      bound.chainId === activeChain.id
        ? bound
        : null;
    return {
      chainId: activeChain.id,
      ownerAddress: owner,
      useSessionKey:
        locksOk && useSessionKeyRef.current && Boolean(validForOwner),
      sessionAddress: validForOwner?.account.address ?? null,
      signerEpoch: signerEpochRef.current,
      storedPrivateKey: validForOwner?.privateKey ?? null,
    };
  }, [activeChain.id]);

  const runMatchAuthorization = useCallback(
    async <TReceipt = TransactionReceipt>({
      onBeforeFund,
      onBeforeSubmit,
      submitMatchTx,
      waitForReceipt,
    }: {
      onBeforeFund?: () => void;
      onBeforeSubmit?: (sessionKeyArg: EvmAddress) => void;
      submitMatchTx: (params: {
        account: EvmAddress;
        chainId: number;
        sessionKeyArg: EvmAddress;
      }) => Promise<Hash>;
      waitForReceipt?: (hash: Hash) => Promise<TReceipt>;
    }): Promise<{
      hash: Hash;
      sessionKeyArg: EvmAddress;
      receipt?: TReceipt;
    }> => {
      setLastError(null);
      const initialCtx = assertTransactionReady(() => getLatestTxContext(true));

      // R-03: Standard main-wallet createMatch/joinMatch with zeroAddress does NOT require Web Locks
      const shouldUseSessionPath =
        isWebLocksAvailable() &&
        useSessionKeyRef.current &&
        Boolean(sessionStateRef.current);

      if (!shouldUseSessionPath) {
        const preSendCtx = assertTransactionReady(() => getLatestTxContext(true));
        if (
          preSendCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
        ) {
          throw new Error(
            "Wallet account changed before match submission."
          );
        }
        onBeforeSubmit?.(zeroAddress);
        const hash = await submitMatchTx({
          account: preSendCtx.account,
          chainId: activeChain.id,
          sessionKeyArg: zeroAddress,
        });
        const receipt = waitForReceipt ? await waitForReceipt(hash) : undefined;
        const receiptStatus = (receipt as { status?: string } | undefined)
          ?.status;
        if (receiptStatus === "reverted") {
          throw new Error(`Match transaction reverted on-chain (${hash}).`);
        }
        await refreshSessionStatus();
        return { hash, sessionKeyArg: zeroAddress, receipt };
      }

      try {
        return await defaultSessionCoordinator.runExclusive(
          { chainId: activeChain.id, walletAddress: initialCtx.account },
          "authorize_match",
          () =>
            executeMatchAuthorization<TReceipt>({
              expectedChainId: activeChain.id,
              getValidatedContext: () =>
                assertTransactionReady(() => getLatestTxContext(true)),
              getSessionSnapshot: getLiveSessionSnapshot,
              fundSessionIfNeededUnlocked: async () => {
                onBeforeFund?.();
                await fundSessionIfNeededUnlocked();
              },
              submitMatchTx: async ({ account, chainId, sessionKeyArg }) => {
                onBeforeSubmit?.(sessionKeyArg);
                return submitMatchTx({ account, chainId, sessionKeyArg });
              },
              waitForReceipt,
              onCompleted: refreshSessionStatus,
            })
        );
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Match authorization transaction failed.";
        setLastError(message);
        await refreshSessionStatus();
        throw err;
      }
    },
    [
      activeChain.id,
      getLatestTxContext,
      getLiveSessionSnapshot,
      fundSessionIfNeededUnlocked,
      refreshSessionStatus,
    ]
  );

  const writeWithSessionKey = useCallback(
    async (request: SessionWriteRequest): Promise<SessionWriteResult> => {
      setLastError(null);
      const initialCtx = assertTransactionReady(() => getLatestTxContext(true));
      const shouldWait = request.waitForReceipt ?? true;

      // R-03: Standard main-wallet writes work directly without the disabled session lock
      const wantsMainWalletDirect =
        Boolean(request.forceMainWallet) ||
        !useSessionKeyRef.current ||
        !isWebLocksAvailable();

      if (wantsMainWalletDirect) {
        const expectedLower = request.expectedSignerAddress?.toLowerCase();
        if (
          expectedLower &&
          expectedLower !== initialCtx.account.toLowerCase()
        ) {
          throw new Error(
            "Encrypted proof is bound to an ephemeral session key that is unavailable; please re-encrypt and retry."
          );
        }
        setIsSigning(true);
        try {
          const preFallbackCtx = assertTransactionReady(() =>
            getLatestTxContext(true)
          );
          if (
            preFallbackCtx.account.toLowerCase() !==
            initialCtx.account.toLowerCase()
          ) {
            throw new Error(
              "Wallet account changed before main wallet submission."
            );
          }
          const hash = await writeContractAsync({
            account: preFallbackCtx.account,
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: request.functionName,
            args: request.args as never,
            chainId: activeChain.id,
          });
          const receipt =
            shouldWait && publicClient
              ? await publicClient.waitForTransactionReceipt({ hash })
              : undefined;
          if (receipt && receipt.status === "reverted") {
            throw new Error(`Wallet transaction reverted on-chain (${hash}).`);
          }
          await refreshSessionStatus();
          return { hash, signerMode: "wallet", receipt };
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : "Transaction execution failed.";
          setLastError(message);
          throw err;
        } finally {
          setIsSigning(false);
        }
      }

      return defaultSessionCoordinator.runExclusive(
        { chainId: activeChain.id, walletAddress: initialCtx.account },
        "write",
        async () => {
          const capturedEpoch = signerEpochRef.current;
          setIsSigning(true);
          try {
            return await executeBoundSessionWrite<TransactionReceipt>({
              expectedChainId: activeChain.id,
              minSessionGasBalance: MIN_TX_GAS_BALANCE,
              expectedSignerAddress: request.expectedSignerAddress,
              allowMainWalletFallback: request.allowMainWalletFallback ?? true,
              forceMainWallet: request.forceMainWallet ?? false,
              getValidatedContext: () =>
                assertTransactionReady(() => getLatestTxContext(true)),
              getLiveSessionState: () => ({
                useSessionKey: useSessionKeyRef.current,
                sessionAddress: sessionStateRef.current?.account.address ?? null,
                signerEpoch: signerEpochRef.current,
              }),
              readSessionBalance: async (addr) => {
                if (!publicClient) return 0n;
                const bal = await publicClient.getBalance({ address: addr });
                setSessionBalance(bal);
                return bal;
              },
              readOnChainSessionKey: async (owner) => {
                if (!publicClient) return zeroAddress;
                const onChain = await publicClient.readContract({
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: "sessionKeyOf",
                  args: [owner],
                });
                setOnChainSessionKey(onChain);
                setDelegationStatus(
                  classifyOnChainDelegation(
                    onChain,
                    sessionStateRef.current?.account.address ?? null,
                    true
                  )
                );
                return onChain;
              },
              submitWithSession: async (expectedSessionAddr) => {
                const currentBound = sessionStateRef.current;
                if (
                  !currentBound ||
                  !publicClient ||
                  currentBound.account.address.toLowerCase() !==
                    expectedSessionAddr.toLowerCase()
                ) {
                  throw new Error("Session key became unavailable before broadcast.");
                }

                const sim = await publicClient.simulateContract({
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: request.functionName,
                  args: request.args as never,
                  account: currentBound.account,
                });

                const postSimCtx = assertTransactionReady(() =>
                  getLatestTxContext(true)
                );
                if (
                  postSimCtx.account.toLowerCase() !==
                    initialCtx.account.toLowerCase() ||
                  signerEpochRef.current !== capturedEpoch ||
                  sessionStateRef.current?.account.address.toLowerCase() !==
                    expectedSessionAddr.toLowerCase()
                ) {
                  throw new Error(
                    "Session key or wallet context changed during simulation; aborted."
                  );
                }

                const sessionWalletClient = createWalletClient({
                  account: currentBound.account,
                  chain: activeChain,
                  transport: http(getRpcUrl(activeChain.id)),
                });
                return sessionWalletClient.writeContract(sim.request);
              },
              submitWithMainWallet: async (account) =>
                writeContractAsync({
                  account,
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: request.functionName,
                  args: request.args as never,
                  chainId: activeChain.id,
                }),
              waitForReceipt:
                shouldWait && publicClient
                  ? (hash) => publicClient.waitForTransactionReceipt({ hash })
                  : undefined,
              onCompleted: refreshSessionStatus,
            });
          } catch (err) {
            const message =
              err instanceof Error
                ? err.message
                : "Transaction execution failed.";
            setLastError(message);
            throw err;
          } finally {
            setIsSigning(false);
          }
        }
      );
    },
    [
      activeChain,
      getLatestTxContext,
      publicClient,
      vaultHeistAddress,
      writeContractAsync,
      refreshSessionStatus,
    ]
  );

  const acknowledgePendingOperation = useCallback(
    async ({
      operationId,
      sessionAddress: targetSessionAddress,
      userConfirmed,
    }: {
      operationId: string;
      sessionAddress: EvmAddress;
      userConfirmed: boolean;
    }): Promise<void> => {
      setLastError(null);
      const ctx = assertTransactionReady(() => getLatestTxContext(false));
      const storage = getDefaultLocalStorage();

      await defaultSessionCoordinator.runExclusive(
        { chainId: activeChain.id, walletAddress: ctx.account },
        "journal",
        async () => {
          await acknowledgeUnresolvedSessionOperation({
            expectedChainId: activeChain.id,
            operationId,
            sessionAddress: targetSessionAddress,
            userConfirmed,
            storage,
            getValidatedContext: () =>
              assertTransactionReady(() => getLatestTxContext(false)),
            refreshOnChainState: async (account) => {
              if (!publicClient || !isContractDeployed(vaultHeistAddress)) return;
              const [authorizedKey, bal] = await Promise.all([
                publicClient.readContract({
                  address: vaultHeistAddress,
                  abi: VAULT_HEIST_ABI,
                  functionName: "sessionKeyOf",
                  args: [account],
                }),
                sessionStateRef.current
                  ? publicClient.getBalance({
                      address: sessionStateRef.current.account.address,
                    })
                  : Promise.resolve(null),
              ]);
              setOnChainSessionKey(authorizedKey);
              setDelegationStatus(
                classifyOnChainDelegation(
                  authorizedKey,
                  sessionStateRef.current?.account.address ?? null,
                  true
                )
              );
              if (bal !== null) {
                setSessionBalance(bal);
              }
            },
            disableSessionMode: () => {
              useSessionKeyRef.current = false;
              setUseSessionKeyState(false);
              writeStoredSessionMode(activeChain.id, ctx.account, false, storage);
            },
          });

          setUnresolvedOperations(
            readPendingSessionOperations(activeChain.id, ctx.account, storage)
          );
          defaultSessionCoordinator.emitSessionSync({
            chainId: activeChain.id,
            walletAddress: ctx.account,
            reason: "journal_acknowledged",
            sourceId: instanceIdRef.current,
          });
        }
      );
    },
    [activeChain.id, getLatestTxContext, publicClient, vaultHeistAddress]
  );

  const isSessionFunded =
    sessionBalance !== null && sessionBalance >= MIN_TX_GAS_BALANCE;

  const formattedSessionBalance =
    sessionBalance !== null
      ? Number(formatEther(sessionBalance)).toFixed(4)
      : "0.0000";

  const activeSignerAddress: EvmAddress =
    webLocksAvailable && useSessionKey && sessionAddress
      ? sessionAddress
      : (address ?? zeroAddress);

  const isOperationBusy =
    isFunding || isSigning || isRevoking || isSweeping || isRotating;

  return {
    sessionAddress,
    activeSignerAddress,
    useSessionKey,
    setUseSessionKey,
    sessionBalance,
    formattedSessionBalance,
    isSessionFunded,
    isSessionAuthorizedOnChain,
    onChainSessionKey,
    delegationStatus,
    storageError,
    archiveError,
    webLocksAvailable,
    unresolvedOperations,
    retiredKeys,
    isWrongNetwork,
    walletChainId,
    expectedChain: activeChain,
    isFunding,
    isSigning,
    isRevoking,
    isSweeping,
    isRotating,
    isOperationBusy,
    lastError,
    fundSessionIfNeeded,
    writeWithSessionKey,
    executeMatchAuthorization: runMatchAuthorization,
    getLiveSessionSnapshot,
    refreshSessionStatus,
    revokeSessionKey,
    sweepSessionFunds,
    sweepRetiredSessionKey,
    rotateSessionKey,
    acknowledgePendingOperation,
  };
}
