"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bytesToHex, getAddress, isHex, zeroHash, type Hex } from "viem";
import { useAccount, useSignTypedData } from "wagmi";
import { sepolia } from "wagmi/chains";
import type {
  ClearValueType,
  FhevmInstance,
  HandleContractPair,
  PublicDecryptResults,
} from "@zama-fhe/relayer-sdk/web";
import type { EvmAddress } from "@/lib/contracts";
import {
  DecryptCancelledError,
  InFlightSignatureCoordinator,
  clearAllDecryptSessions,
  evaluateWalletDecryptSessionTransition,
  getDecryptSessionStorageKey,
  isDecryptEpochCurrent,
  pruneIncompatibleDecryptSessions,
  type DecryptCancelReason,
  type DecryptContextSnapshot,
} from "@/lib/decryptSession";
import { assertDecryptContextReady } from "@/lib/networkGuard";
import {
  ACTIVE_CHAIN,
  CHAIN_CONFIG_ERROR,
  getHeistLootTokenAddress,
  getVaultHeistAddress,
  isContractDeployed,
  SEPOLIA_RPC_URL,
} from "@/lib/wagmi";

const DEFAULT_DURATION_DAYS = 1;
const EXPIRY_SAFETY_BUFFER_SECONDS = 300;
const CLOCK_SKEW_BUFFER_SECONDS = 5;

function getDefaultSessionStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export interface CachedDecryptSession {
  publicKey: string;
  privateKey: string;
  signature: string;
  userAddress: EvmAddress;
  contractAddresses: EvmAddress[];
  startTimestamp: number;
  durationDays: number;
  chainId: number;
}

export interface EncryptedHeistMove {
  handles: [Hex, Hex, Hex];
  targetVaultHandle: Hex;
  bidAmountHandle: Hex;
  useSmokeBombHandle: Hex;
  inputProof: Hex;
}

export interface PrivateHandleRequest {
  handle: Hex | Uint8Array;
  contractAddress: EvmAddress;
}

export interface PublicDecryptSummaryResult {
  clearValues: Record<Hex, ClearValueType>;
  abiEncodedClearValues: Hex;
  decryptionProof: Hex;
}

export interface UseFheRelayerOptions {
  /** Automatically warm up the Zama Relayer SDK on mount when on Sepolia. Defaults to true. */
  autoInit?: boolean;
  /** Optional custom RPC URL override for SepoliaConfig.network. Defaults to SEPOLIA_RPC_URL. */
  networkUrl?: string;
}

// Module-level singletons so WASM & FhevmInstance are initialized once per browser tab.
let sdkModulePromise: Promise<typeof import("@zama-fhe/relayer-sdk/web")> | null =
  null;
let sdkWasmInitPromise: Promise<boolean> | null = null;
const instanceCache = new Map<string, Promise<FhevmInstance>>();
const signatureCoordinator =
  new InFlightSignatureCoordinator<CachedDecryptSession>();

async function loadRelayerSdk() {
  if (typeof window === "undefined") {
    throw new Error("Zama Relayer SDK can only be initialized in the browser.");
  }

  if (!sdkModulePromise) {
    sdkModulePromise = import("@zama-fhe/relayer-sdk/web").catch((err) => {
      sdkModulePromise = null;
      throw err;
    });
  }

  const sdk = await sdkModulePromise;

  if (!sdkWasmInitPromise) {
    sdkWasmInitPromise = sdk.initSDK().catch((err) => {
      sdkWasmInitPromise = null;
      throw err;
    });
  }

  await sdkWasmInitPromise;
  return sdk;
}

async function getOrCreateRelayerInstance(
  networkUrl: string
): Promise<FhevmInstance> {
  const existing = instanceCache.get(networkUrl);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const sdk = await loadRelayerSdk();
    return sdk.createInstance({
      ...sdk.SepoliaConfig,
      network: networkUrl,
    });
  })().catch((err) => {
    instanceCache.delete(networkUrl);
    throw err;
  });

  instanceCache.set(networkUrl, promise);
  return promise;
}

export function normalizeHandleHex(handle: Hex | Uint8Array): Hex {
  if (typeof handle === "string") {
    return handle.toLowerCase() as Hex;
  }
  return bytesToHex(handle).toLowerCase() as Hex;
}

export function isZeroHandle(handle?: Hex | Uint8Array | null): boolean {
  if (!handle) {
    return true;
  }
  const hex = normalizeHandleHex(handle);
  return hex === zeroHash || /^0x0+$/.test(hex);
}

export function readClearNumber(
  clearValues: Record<Hex, ClearValueType> | null | undefined,
  handle?: Hex | Uint8Array | null
): number | null {
  if (!clearValues || !handle || isZeroHandle(handle)) {
    return null;
  }
  const normalized = normalizeHandleHex(handle);
  const raw =
    clearValues[normalized] ??
    (typeof handle === "string" ? clearValues[handle] : undefined);
  if (typeof raw === "bigint") {
    return Number(raw);
  }
  if (typeof raw === "boolean") {
    return raw ? 1 : 0;
  }
  if (typeof raw === "string" && isHex(raw)) {
    return Number(BigInt(raw));
  }
  return null;
}

export function readClearBoolean(
  clearValues: Record<Hex, ClearValueType> | null | undefined,
  handle?: Hex | Uint8Array | null
): boolean | null {
  if (!clearValues || !handle || isZeroHandle(handle)) {
    return null;
  }
  const normalized = normalizeHandleHex(handle);
  const raw =
    clearValues[normalized] ??
    (typeof handle === "string" ? clearValues[handle] : undefined);
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "bigint") {
    return raw !== 0n;
  }
  return null;
}

function normalizeClearValuesMap(
  raw: Readonly<Record<`0x${string}`, ClearValueType>>
): Record<Hex, ClearValueType> {
  const normalized: Record<Hex, ClearValueType> = {};
  for (const [key, value] of Object.entries(raw)) {
    normalized[key.toLowerCase() as Hex] = value;
  }
  return normalized;
}

function isDecryptSessionValid(
  session: CachedDecryptSession,
  userAddress: EvmAddress,
  chainId: number,
  requiredContracts: readonly EvmAddress[]
): boolean {
  if (session.chainId !== chainId) {
    return false;
  }
  if (session.userAddress.toLowerCase() !== userAddress.toLowerCase()) {
    return false;
  }
  if (!session.publicKey || !session.privateKey || !session.signature) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (session.startTimestamp > nowSeconds) {
    return false;
  }

  const expiresAt = session.startTimestamp + session.durationDays * 86400;
  if (nowSeconds >= expiresAt - EXPIRY_SAFETY_BUFFER_SECONDS) {
    return false;
  }

  const allowedSet = new Set(
    session.contractAddresses.map((addr) => addr.toLowerCase())
  );
  for (const required of requiredContracts) {
    if (!allowedSet.has(required.toLowerCase())) {
      return false;
    }
  }

  return true;
}

function readCachedDecryptSession(
  chainId: number,
  userAddress: EvmAddress,
  requiredContracts: readonly EvmAddress[]
): CachedDecryptSession | null {
  const storage = getDefaultSessionStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(
      getDecryptSessionStorageKey(chainId, userAddress)
    );
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as CachedDecryptSession;
    if (isDecryptSessionValid(parsed, userAddress, chainId, requiredContracts)) {
      return parsed;
    }
  } catch {
    // Ignore storage read/JSON parse failures
  }
  return null;
}

function writeCachedDecryptSession(session: CachedDecryptSession): void {
  const storage = getDefaultSessionStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(
      getDecryptSessionStorageKey(session.chainId, session.userAddress),
      JSON.stringify(session)
    );
  } catch {
    // Ignore sessionStorage quota or privacy-mode errors
  }
}

function dedupeChecksummedAddresses(
  addresses: readonly EvmAddress[]
): EvmAddress[] {
  const seen = new Set<string>();
  const result: EvmAddress[] = [];
  for (const addr of addresses) {
    const checksummed = getAddress(addr) as EvmAddress;
    const key = checksummed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(checksummed);
    }
  }
  return result;
}

export function useFheRelayer(options?: UseFheRelayerOptions) {
  const autoInit = options?.autoInit ?? true;
  const networkUrl = options?.networkUrl ?? SEPOLIA_RPC_URL;

  const {
    address,
    isConnected,
    chainId: walletChainId,
    status: accountStatus,
  } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();

  const addressRef = useRef(address);
  const isConnectedRef = useRef(isConnected);
  const walletChainIdRef = useRef(walletChainId);
  const accountStatusRef = useRef(accountStatus);
  addressRef.current = address;
  isConnectedRef.current = isConnected;
  walletChainIdRef.current = walletChainId;
  accountStatusRef.current = accountStatus;

  const decryptEpochRef = useRef<number>(0);
  const [decryptEpoch, setDecryptEpoch] = useState<number>(0);
  const prevContextIdentityRef = useRef<string | null>(null);
  const manuallyLockedRef = useRef<boolean>(false);
  const [isManuallyLocked, setIsManuallyLocked] = useState<boolean>(false);
  const latestDecryptRequestIdRef = useRef<number>(0);

  const getLiveDecryptContext = useCallback(
    (): DecryptContextSnapshot => ({
      epoch: decryptEpochRef.current,
      isConnected:
        isConnectedRef.current && accountStatusRef.current === "connected",
      address: addressRef.current,
      chainId: walletChainIdRef.current,
    }),
    []
  );

  const classifyContextMismatchReason = useCallback(
    (captured: DecryptContextSnapshot): DecryptCancelReason => {
      if (manuallyLockedRef.current) {
        return "manual_lock";
      }
      if (!isConnectedRef.current || accountStatusRef.current === "disconnected") {
        return "disconnected";
      }
      if (
        addressRef.current &&
        captured.address &&
        addressRef.current.toLowerCase() !== captured.address.toLowerCase()
      ) {
        return "account_changed";
      }
      if (walletChainIdRef.current !== captured.chainId) {
        return "chain_changed";
      }
      return "epoch_invalidated";
    },
    []
  );

  const [instance, setInstance] = useState<FhevmInstance | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(false);
  const [isEncrypting, setIsEncrypting] = useState<boolean>(false);
  const [isDecrypting, setIsDecrypting] = useState<boolean>(false);
  const [isSigningEip712, setIsSigningEip712] = useState<boolean>(false);
  const [hasCachedDecryptSession, setHasCachedDecryptSession] =
    useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const instanceRef = useRef<FhevmInstance | null>(null);

  const defaultAuthorizedContracts = useMemo(() => {
    const list: EvmAddress[] = [];
    const vaultAddr = getVaultHeistAddress(sepolia.id);
    if (isContractDeployed(vaultAddr)) {
      list.push(vaultAddr);
    }
    const tokenAddr = getHeistLootTokenAddress(sepolia.id);
    if (isContractDeployed(tokenAddr)) {
      list.push(tokenAddr);
    }
    return dedupeChecksummedAddresses(list);
  }, []);

  const isSepoliaNetwork = walletChainId === sepolia.id && !CHAIN_CONFIG_ERROR;

  const initRelayer = useCallback(async (): Promise<FhevmInstance> => {
    if (typeof window === "undefined") {
      throw new Error("FHE Relayer can only run in a browser context.");
    }
    if (instanceRef.current) {
      return instanceRef.current;
    }

    setIsInitializing(true);
    setError(null);
    try {
      const fheInstance = await getOrCreateRelayerInstance(networkUrl);
      instanceRef.current = fheInstance;
      setInstance(fheInstance);
      return fheInstance;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to initialize Zama FHE Relayer SDK.";
      setError(message);
      throw err;
    } finally {
      setIsInitializing(false);
    }
  }, [networkUrl]);

  useEffect(() => {
    if (typeof window === "undefined" || !autoInit) {
      return;
    }
    let cancelled = false;

    void initRelayer().catch(() => {
      if (cancelled) return;
    });

    return () => {
      cancelled = true;
    };
  }, [autoInit, initRelayer]);

  useEffect(() => {
    const decision = evaluateWalletDecryptSessionTransition({
      status: accountStatus,
      isConnected,
      address,
      walletChainId,
      expectedChainId: ACTIVE_CHAIN.id,
      configError: CHAIN_CONFIG_ERROR,
      prevIdentity: prevContextIdentityRef.current,
      manuallyLocked: manuallyLockedRef.current,
    });

    prevContextIdentityRef.current = decision.nextPrevIdentity;

    if (decision.action === "preserve_pending_hydration") {
      setHasCachedDecryptSession(false);
      return;
    }

    if (decision.bumpEpoch) {
      decryptEpochRef.current += 1;
      setDecryptEpoch(decryptEpochRef.current);
    }

    if (decision.resetManualLock) {
      manuallyLockedRef.current = false;
      setIsManuallyLocked(false);
    }

    if (decision.clearAllSessions) {
      clearAllDecryptSessions(getDefaultSessionStorage());
      signatureCoordinator.clear();
    }

    if (decision.action !== "restore_connected") {
      setHasCachedDecryptSession(false);
      return;
    }

    if (decision.pruneOtherSessions && address) {
      pruneIncompatibleDecryptSessions(
        ACTIVE_CHAIN.id,
        address as EvmAddress,
        getDefaultSessionStorage()
      );
    }

    if (manuallyLockedRef.current) {
      setHasCachedDecryptSession(false);
      return;
    }

    const cached = readCachedDecryptSession(
      ACTIVE_CHAIN.id,
      address as EvmAddress,
      defaultAuthorizedContracts
    );
    setHasCachedDecryptSession(Boolean(cached));
  }, [
    accountStatus,
    address,
    isConnected,
    walletChainId,
    defaultAuthorizedContracts,
  ]);

  const clearDecryptSession = useCallback(
    (clearOpts?: { manualLock?: boolean }) => {
      decryptEpochRef.current += 1;
      setDecryptEpoch(decryptEpochRef.current);
      if (clearOpts?.manualLock) {
        manuallyLockedRef.current = true;
        setIsManuallyLocked(true);
      }
      clearAllDecryptSessions(getDefaultSessionStorage());
      signatureCoordinator.clear();
      setHasCachedDecryptSession(false);
    },
    []
  );

  const ensureDecryptSession = useCallback(
    async (
      requiredContracts: readonly EvmAddress[] = defaultAuthorizedContracts,
      sessionOptions?: { interactive?: boolean }
    ): Promise<CachedDecryptSession> => {
      const interactive = sessionOptions?.interactive ?? true;

      if (!interactive && manuallyLockedRef.current) {
        throw new DecryptCancelledError(
          "manual_lock",
          "Private HUD is locked; click Unlock Private HUD to decrypt."
        );
      }

      if (interactive && manuallyLockedRef.current) {
        manuallyLockedRef.current = false;
        setIsManuallyLocked(false);
      }

      const validated = assertDecryptContextReady({
        isConnected:
          isConnectedRef.current && accountStatusRef.current === "connected",
        address: addressRef.current,
        walletChainId: walletChainIdRef.current,
        expectedChainId: ACTIVE_CHAIN.id,
        expectedChainName: ACTIVE_CHAIN.name,
        configError: CHAIN_CONFIG_ERROR,
      });

      const capturedContext: DecryptContextSnapshot = {
        epoch: decryptEpochRef.current,
        isConnected: true,
        address: validated.account,
        chainId: validated.chainId,
      };

      const fheInstance = await initRelayer();
      const checksummedUser = getAddress(validated.account) as EvmAddress;
      const targetChainId = Number(fheInstance.config.chainId);
      if (targetChainId !== ACTIVE_CHAIN.id) {
        throw new DecryptCancelledError(
          "chain_changed",
          `Private FHE decryption is bound to ${ACTIVE_CHAIN.name} (${ACTIVE_CHAIN.id}), not chain ${targetChainId}.`
        );
      }

      assertDecryptContextReady({
        isConnected:
          isConnectedRef.current && accountStatusRef.current === "connected",
        address: addressRef.current,
        walletChainId: walletChainIdRef.current,
        expectedChainId: ACTIVE_CHAIN.id,
        expectedChainName: ACTIVE_CHAIN.name,
        configError: CHAIN_CONFIG_ERROR,
      });
      if (!isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
        throw new DecryptCancelledError(
          classifyContextMismatchReason(capturedContext),
          "Connected wallet context changed during decryption setup."
        );
      }

      const mergedContracts = dedupeChecksummedAddresses([
        ...defaultAuthorizedContracts,
        ...requiredContracts,
      ]);

      if (mergedContracts.length === 0) {
        throw new Error(
          "At least one deployed contract address is required for private decryption."
        );
      }

      const cached = readCachedDecryptSession(
        targetChainId,
        checksummedUser,
        mergedContracts
      );
      if (cached) {
        setHasCachedDecryptSession(true);
        return cached;
      }

      if (!interactive) {
        throw new DecryptCancelledError(
          "interactive_auth_required",
          "Background decryption skipped because no authorized EIP-712 session is cached."
        );
      }

      const lockKey = `${targetChainId}:${checksummedUser.toLowerCase()}`;
      return signatureCoordinator.runOrJoin({
        lockKey,
        capturedEpoch: capturedContext.epoch,
        getCurrentEpoch: () => decryptEpochRef.current,
        onSigningStart: () => {
          setIsSigningEip712(true);
          setError(null);
        },
        onSigningEnd: () => {
          setIsSigningEip712(false);
        },
        onError: (err) => {
          const message =
            err instanceof Error
              ? err.message
              : "EIP-712 decryption authorization was rejected.";
          setError(message);
        },
        onSuccess: (session) => {
          if (isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
            writeCachedDecryptSession(session);
            setHasCachedDecryptSession(true);
          }
        },
        execute: async () => {
          const keypair = fheInstance.generateKeypair();
          const startTimestamp = Math.max(
            0,
            Math.floor(Date.now() / 1000) - CLOCK_SKEW_BUFFER_SECONDS
          );
          const durationDays = DEFAULT_DURATION_DAYS;

          const eip712 = fheInstance.createEIP712(
            keypair.publicKey,
            mergedContracts,
            startTimestamp,
            durationDays
          );

          assertDecryptContextReady({
            isConnected:
              isConnectedRef.current && accountStatusRef.current === "connected",
            address: addressRef.current,
            walletChainId: walletChainIdRef.current,
            expectedChainId: ACTIVE_CHAIN.id,
            expectedChainName: ACTIVE_CHAIN.name,
            configError: CHAIN_CONFIG_ERROR,
          });
          if (!isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
            throw new DecryptCancelledError(
              classifyContextMismatchReason(capturedContext),
              "Wallet context changed before EIP-712 signature."
            );
          }

          const signature = await signTypedDataAsync({
            account: checksummedUser,
            domain: {
              name: eip712.domain.name,
              version: eip712.domain.version,
              chainId: Number(eip712.domain.chainId),
              verifyingContract: eip712.domain.verifyingContract,
            },
            types: {
              UserDecryptRequestVerification:
                eip712.types.UserDecryptRequestVerification,
            },
            primaryType: eip712.primaryType,
            message: {
              publicKey: eip712.message.publicKey,
              contractAddresses: [...eip712.message.contractAddresses],
              startTimestamp: BigInt(eip712.message.startTimestamp),
              durationDays: BigInt(eip712.message.durationDays),
              extraData: eip712.message.extraData,
            },
          });

          if (!isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
            throw new DecryptCancelledError(
              classifyContextMismatchReason(capturedContext),
              "Wallet context changed before EIP-712 signature completed; discarded."
            );
          }

          return {
            publicKey: keypair.publicKey,
            privateKey: keypair.privateKey,
            signature,
            userAddress: checksummedUser,
            contractAddresses: mergedContracts,
            startTimestamp,
            durationDays,
            chainId: targetChainId,
          };
        },
      });
    },
    [
      defaultAuthorizedContracts,
      initRelayer,
      signTypedDataAsync,
      getLiveDecryptContext,
      classifyContextMismatchReason,
    ]
  );

  const encryptHeistMove = useCallback(
    async (
      contractAddr: EvmAddress,
      signerAddr: EvmAddress,
      targetVault: number,
      bidAmount: number,
      useSmokeBomb: boolean
    ): Promise<EncryptedHeistMove> => {
      setIsEncrypting(true);
      setError(null);
      try {
        const fheInstance = await initRelayer();
        const checksummedContract = getAddress(contractAddr);
        const checksummedSigner = getAddress(signerAddr);

        const clampedVault = Math.min(3, Math.max(1, Math.trunc(targetVault)));
        const clampedBid = Math.min(65535, Math.max(0, Math.trunc(bidAmount)));
        const smokeFlag = useSmokeBomb ? 1 : 0;

        const input = fheInstance.createEncryptedInput(
          checksummedContract,
          checksummedSigner
        );
        input.add8(clampedVault);
        input.add16(clampedBid);
        input.add8(smokeFlag);

        const encrypted = await input.encrypt();
        if (encrypted.handles.length < 3) {
          throw new Error(
            `Expected 3 encrypted move handles, received ${encrypted.handles.length}.`
          );
        }

        const targetVaultHandle = bytesToHex(encrypted.handles[0]);
        const bidAmountHandle = bytesToHex(encrypted.handles[1]);
        const useSmokeBombHandle = bytesToHex(encrypted.handles[2]);
        const inputProof = bytesToHex(encrypted.inputProof);

        return {
          handles: [targetVaultHandle, bidAmountHandle, useSmokeBombHandle],
          targetVaultHandle,
          bidAmountHandle,
          useSmokeBombHandle,
          inputProof,
        };
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to encrypt heist move proof.";
        setError(message);
        throw err;
      } finally {
        setIsEncrypting(false);
      }
    },
    [initRelayer]
  );

  const decryptPrivateHandles = useCallback(
    async (
      handlesAndContracts: readonly PrivateHandleRequest[],
      decryptOptions?: { interactive?: boolean }
    ): Promise<Record<Hex, ClearValueType>> => {
      const validPairs: HandleContractPair[] = [];
      const seenHandles = new Set<string>();
      const contractSet: EvmAddress[] = [];

      for (const item of handlesAndContracts) {
        if (isZeroHandle(item.handle)) {
          continue;
        }
        const normalizedHandle = normalizeHandleHex(item.handle);
        if (seenHandles.has(normalizedHandle)) {
          continue;
        }
        seenHandles.add(normalizedHandle);
        const checksummedContract = getAddress(item.contractAddress) as EvmAddress;
        contractSet.push(checksummedContract);
        validPairs.push({
          handle: normalizedHandle,
          contractAddress: checksummedContract,
        });
      }

      if (validPairs.length === 0) {
        return {};
      }

      const requestId = ++latestDecryptRequestIdRef.current;
      const capturedContext = getLiveDecryptContext();

      setIsDecrypting(true);
      setError(null);
      try {
        const fheInstance = await initRelayer();
        const session = await ensureDecryptSession(contractSet, {
          interactive: decryptOptions?.interactive ?? true,
        });

        if (!isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
          throw new DecryptCancelledError(
            classifyContextMismatchReason(capturedContext),
            "Wallet account, lock state, or network changed during FHE session setup; discarded."
          );
        }

        const decrypted = await fheInstance.userDecrypt(
          validPairs,
          session.privateKey,
          session.publicKey,
          session.signature,
          session.contractAddresses,
          session.userAddress,
          session.startTimestamp,
          session.durationDays
        );

        if (!isDecryptEpochCurrent(capturedContext, getLiveDecryptContext())) {
          throw new DecryptCancelledError(
            classifyContextMismatchReason(capturedContext),
            "Wallet disconnected, locked, or switched during FHE decryption; stale result discarded."
          );
        }

        return normalizeClearValuesMap(decrypted);
      } catch (err) {
        if (
          requestId === latestDecryptRequestIdRef.current &&
          !(err instanceof DecryptCancelledError)
        ) {
          const message =
            err instanceof Error
              ? err.message
              : "Failed to decrypt private FHE handles.";
          setError(message);
        }
        throw err;
      } finally {
        if (requestId === latestDecryptRequestIdRef.current) {
          setIsDecrypting(false);
        }
      }
    },
    [
      initRelayer,
      ensureDecryptSession,
      getLiveDecryptContext,
      classifyContextMismatchReason,
    ]
  );

  const decryptPublicRoundSummary = useCallback(
    async (
      handles: readonly (Hex | Uint8Array)[]
    ): Promise<PublicDecryptSummaryResult> => {
      const validHandles: Hex[] = [];
      const seen = new Set<string>();

      for (const h of handles) {
        if (isZeroHandle(h)) {
          continue;
        }
        const normalized = normalizeHandleHex(h);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          validHandles.push(normalized);
        }
      }

      if (validHandles.length === 0) {
        return {
          clearValues: {},
          abiEncodedClearValues: "0x",
          decryptionProof: "0x",
        };
      }

      setIsDecrypting(true);
      setError(null);
      try {
        const fheInstance = await initRelayer();
        const result: PublicDecryptResults =
          await fheInstance.publicDecrypt(validHandles);

        return {
          clearValues: normalizeClearValuesMap(result.clearValues),
          abiEncodedClearValues: result.abiEncodedClearValues,
          decryptionProof: result.decryptionProof,
        };
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to decrypt public round summary.";
        setError(message);
        throw err;
      } finally {
        setIsDecrypting(false);
      }
    },
    [initRelayer]
  );

  return {
    instance,
    isReady: Boolean(instance),
    isSepoliaNetwork,
    isInitializing,
    isEncrypting,
    isDecrypting,
    isSigningEip712,
    hasCachedDecryptSession,
    isManuallyLocked,
    decryptEpoch,
    error,
    initRelayer,
    ensureDecryptSession,
    clearDecryptSession,
    encryptHeistMove,
    decryptPrivateHandles,
    decryptPublicRoundSummary,
  };
}
