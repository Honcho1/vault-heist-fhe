"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bytesToHex, getAddress, isHex, zeroHash, type Hex } from "viem";
import { useAccount, useChainId, useSignTypedData } from "wagmi";
import { sepolia } from "wagmi/chains";
import type {
  ClearValueType,
  FhevmInstance,
  HandleContractPair,
  PublicDecryptResults,
} from "@zama-fhe/relayer-sdk/web";
import type { EvmAddress } from "@/lib/contracts";
import {
  getHeistLootTokenAddress,
  getVaultHeistAddress,
  isContractDeployed,
  SEPOLIA_RPC_URL,
} from "@/lib/wagmi";

const DECRYPT_SESSION_STORAGE_PREFIX = "vault-heist:fhe-decrypt-sig:v1:";
const DEFAULT_DURATION_DAYS = 1;
const EXPIRY_SAFETY_BUFFER_SECONDS = 300;
const CLOCK_SKEW_BUFFER_SECONDS = 5;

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
const inFlightSignatureCache = new Map<string, Promise<CachedDecryptSession>>();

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

function getSessionStorageKey(chainId: number, userAddress: EvmAddress): string {
  return `${DECRYPT_SESSION_STORAGE_PREFIX}${chainId}:${userAddress.toLowerCase()}`;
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
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(
      getSessionStorageKey(chainId, userAddress)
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
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.setItem(
      getSessionStorageKey(session.chainId, session.userAddress),
      JSON.stringify(session)
    );
  } catch {
    // Ignore sessionStorage quota or privacy-mode errors
  }
}

function removeCachedDecryptSession(
  chainId: number,
  userAddress: EvmAddress
): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.removeItem(getSessionStorageKey(chainId, userAddress));
  } catch {
    // Ignore storage errors
  }
}

function dedupeChecksummedAddresses(addresses: readonly EvmAddress[]): EvmAddress[] {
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

  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const { signTypedDataAsync } = useSignTypedData();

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

  const isSepoliaNetwork = chainId === sepolia.id;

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
      // Error state is captured in initRelayer; callers can retry via initRelayer().
      if (cancelled) return;
    });

    return () => {
      cancelled = true;
    };
  }, [autoInit, initRelayer]);

  useEffect(() => {
    if (!address || !isConnected) {
      setHasCachedDecryptSession(false);
      return;
    }
    const cached = readCachedDecryptSession(
      sepolia.id,
      address,
      defaultAuthorizedContracts
    );
    setHasCachedDecryptSession(Boolean(cached));
  }, [address, isConnected, defaultAuthorizedContracts]);

  const clearDecryptSession = useCallback(() => {
    if (address) {
      removeCachedDecryptSession(sepolia.id, address);
    }
    setHasCachedDecryptSession(false);
  }, [address]);

  const ensureDecryptSession = useCallback(
    async (
      requiredContracts: readonly EvmAddress[] = defaultAuthorizedContracts
    ): Promise<CachedDecryptSession> => {
      if (!address || !isConnected) {
        throw new Error(
          "Connect your wallet to authorize private FHE decryption."
        );
      }

      const fheInstance = await initRelayer();
      const checksummedUser = getAddress(address) as EvmAddress;
      const targetChainId = Number(fheInstance.config.chainId);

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

      const lockKey = `${targetChainId}:${checksummedUser.toLowerCase()}`;
      const inFlight = inFlightSignatureCache.get(lockKey);
      if (inFlight) {
        return inFlight;
      }

      const signingPromise = (async (): Promise<CachedDecryptSession> => {
        setIsSigningEip712(true);
        setError(null);
        try {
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

          const session: CachedDecryptSession = {
            publicKey: keypair.publicKey,
            privateKey: keypair.privateKey,
            signature,
            userAddress: checksummedUser,
            contractAddresses: mergedContracts,
            startTimestamp,
            durationDays,
            chainId: targetChainId,
          };

          writeCachedDecryptSession(session);
          setHasCachedDecryptSession(true);
          return session;
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : "EIP-712 decryption authorization was rejected.";
          setError(message);
          throw err;
        } finally {
          setIsSigningEip712(false);
          inFlightSignatureCache.delete(lockKey);
        }
      })();

      inFlightSignatureCache.set(lockKey, signingPromise);
      return signingPromise;
    },
    [
      address,
      isConnected,
      defaultAuthorizedContracts,
      initRelayer,
      signTypedDataAsync,
    ]
  );

  /**
   * Encrypts a packed VaultHeist turn move (`targetVault`, `bidAmount`, `useSmokeBomb`)
   * using `instance.createEncryptedInput(contractAddr, signerAddr)` (`add8`, `add16`, `add8` -> `.encrypt()`).
   *
   * Note: `signerAddr` MUST match `msg.sender` on-chain (ephemeral session key when enabled,
   * or the player's connected wallet address otherwise).
   */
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

  /**
   * Decrypts ACL-protected private ciphertexts (`encryptedEnergy`, `encryptedLoot`,
   * `hasUsedSmoke`, scanned `mysteryVault`) using the cached sessionStorage EIP-712 signature.
   */
  const decryptPrivateHandles = useCallback(
    async (
      handlesAndContracts: readonly PrivateHandleRequest[]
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

      setIsDecrypting(true);
      setError(null);
      try {
        const fheInstance = await initRelayer();
        const session = await ensureDecryptSession(contractSet);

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

        return normalizeClearValuesMap(decrypted);
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to decrypt private FHE handles.";
        setError(message);
        throw err;
      } finally {
        setIsDecrypting(false);
      }
    },
    [initRelayer, ensureDecryptSession]
  );

  /**
   * Decrypts publicly revealed ciphertexts (`turnVaultWinnerCode`, `revealedMysteryLoot`,
   * and end-of-match `finalScore`) via `instance.publicDecrypt`.
   */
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
    error,
    initRelayer,
    ensureDecryptSession,
    clearDecryptSession,
    encryptHeistMove,
    decryptPrivateHandles,
    decryptPublicRoundSummary,
  };
}
