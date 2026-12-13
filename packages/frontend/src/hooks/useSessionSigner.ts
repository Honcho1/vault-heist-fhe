"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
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
  useChainId,
  usePublicClient,
  useSendTransaction,
  useWriteContract,
} from "wagmi";
import { VAULT_HEIST_ABI, type EvmAddress } from "@/lib/contracts";
import {
  getChainById,
  getRpcUrl,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";

const SESSION_PK_STORAGE_PREFIX = "vault-heist:session-pk:v1:";
const SESSION_MODE_STORAGE_PREFIX = "vault-heist:session-mode:v1:";

export const DEFAULT_SESSION_TOP_UP = parseEther("0.005");
export const DEFAULT_MIN_SESSION_BALANCE = parseEther("0.002");
export const MIN_TX_GAS_BALANCE = parseEther("0.0002");

const PRIVATE_KEY_REGEX = /^0x[0-9a-fA-F]{64}$/;

export type SessionWriteRequest =
  | {
      functionName: "activateScanner";
      args: readonly [bigint];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
    }
  | {
      functionName: "submitMove";
      args: readonly [bigint, EvmAddress, Hex, Hex, Hex, Hex];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
    }
  | {
      functionName: "startMultiplayerMatch";
      args: readonly [bigint];
      waitForReceipt?: boolean;
      forceMainWallet?: boolean;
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

function getOrCreateSessionAccount(walletAddress: EvmAddress): PrivateKeyAccount | null {
  if (typeof window === "undefined") {
    return null;
  }

  const storageKey = `${SESSION_PK_STORAGE_PREFIX}${walletAddress.toLowerCase()}`;
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing && PRIVATE_KEY_REGEX.test(existing)) {
      return privateKeyToAccount(existing as Hex);
    }

    const freshKey = generatePrivateKey();
    window.localStorage.setItem(storageKey, freshKey);
    return privateKeyToAccount(freshKey);
  } catch {
    // Fallback in memory if localStorage is blocked
    return privateKeyToAccount(generatePrivateKey());
  }
}

export function useSessionSigner() {
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const publicClient = usePublicClient({ chainId });
  const { sendTransactionAsync } = useSendTransaction();
  const { writeContractAsync } = useWriteContract();

  const [sessionAccount, setSessionAccount] = useState<PrivateKeyAccount | null>(null);
  const [useSessionKey, setUseSessionKeyState] = useState<boolean>(true);
  const [sessionBalance, setSessionBalance] = useState<bigint | null>(null);
  const [isSessionAuthorizedOnChain, setIsSessionAuthorizedOnChain] = useState<boolean>(false);
  const [isFunding, setIsFunding] = useState<boolean>(false);
  const [isSigning, setIsSigning] = useState<boolean>(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const activeChain = useMemo(() => getChainById(chainId), [chainId]);
  const vaultHeistAddress = useMemo(
    () => getVaultHeistAddress(activeChain.id),
    [activeChain.id]
  );

  useEffect(() => {
    if (!address || !isConnected) {
      setSessionAccount(null);
      setSessionBalance(null);
      setIsSessionAuthorizedOnChain(false);
      return;
    }

    const account = getOrCreateSessionAccount(address);
    setSessionAccount(account);

    if (typeof window !== "undefined") {
      try {
        const storedMode = window.localStorage.getItem(
          `${SESSION_MODE_STORAGE_PREFIX}${address.toLowerCase()}`
        );
        setUseSessionKeyState(storedMode === null ? true : storedMode === "true");
      } catch {
        setUseSessionKeyState(true);
      }
    }
  }, [address, isConnected]);

  const setUseSessionKey = useCallback(
    (enabled: boolean) => {
      setUseSessionKeyState(enabled);
      if (address && typeof window !== "undefined") {
        try {
          window.localStorage.setItem(
            `${SESSION_MODE_STORAGE_PREFIX}${address.toLowerCase()}`,
            String(enabled)
          );
        } catch {
          // Ignore storage write errors
        }
      }
    },
    [address]
  );

  const sessionAddress = sessionAccount?.address ?? null;

  const refreshSessionStatus = useCallback(async () => {
    if (!publicClient || !address || !sessionAddress) {
      setSessionBalance(null);
      setIsSessionAuthorizedOnChain(false);
      return;
    }

    try {
      const balance = await publicClient.getBalance({ address: sessionAddress });
      setSessionBalance(balance);

      if (isContractDeployed(vaultHeistAddress)) {
        const authorizedKey = await publicClient.readContract({
          address: vaultHeistAddress,
          abi: VAULT_HEIST_ABI,
          functionName: "sessionKeyOf",
          args: [address],
        });
        setIsSessionAuthorizedOnChain(
          authorizedKey.toLowerCase() === sessionAddress.toLowerCase()
        );
      } else {
        setIsSessionAuthorizedOnChain(false);
      }
    } catch {
      // Keep previous status if RPC temporarily fails
    }
  }, [publicClient, address, sessionAddress, vaultHeistAddress]);

  useEffect(() => {
    void refreshSessionStatus();
  }, [refreshSessionStatus]);

  const rotateSessionKey = useCallback((): EvmAddress | null => {
    if (!address || typeof window === "undefined") {
      return null;
    }

    const freshKey = generatePrivateKey();
    try {
      window.localStorage.setItem(
        `${SESSION_PK_STORAGE_PREFIX}${address.toLowerCase()}`,
        freshKey
      );
    } catch {
      // Ignore storage write errors
    }
    const nextAccount = privateKeyToAccount(freshKey);
    setSessionAccount(nextAccount);
    setSessionBalance(0n);
    setIsSessionAuthorizedOnChain(false);
    setLastError(null);
    return nextAccount.address;
  }, [address]);

  const fundSessionIfNeeded = useCallback(
    async (options?: {
      minBalance?: bigint;
      topUpAmount?: bigint;
      force?: boolean;
    }): Promise<FundSessionResult> => {
      setLastError(null);

      if (!isConnected || !address) {
        return { funded: false, skippedReason: "wallet-disconnected" };
      }
      if (!sessionAddress) {
        return { funded: false, skippedReason: "no-session-key" };
      }
      if (!useSessionKey && !options?.force) {
        return { funded: false, skippedReason: "standard-wallet-mode" };
      }

      const minBalance = options?.minBalance ?? DEFAULT_MIN_SESSION_BALANCE;
      const topUpAmount = options?.topUpAmount ?? DEFAULT_SESSION_TOP_UP;

      setIsFunding(true);
      try {
        let currentBalance = sessionBalance ?? 0n;
        if (publicClient) {
          currentBalance = await publicClient.getBalance({ address: sessionAddress });
          setSessionBalance(currentBalance);
        }

        if (!options?.force && currentBalance >= minBalance) {
          return {
            funded: false,
            balance: currentBalance,
            skippedReason: "sufficient-balance",
          };
        }

        const hash = await sendTransactionAsync({
          to: sessionAddress,
          value: topUpAmount,
        });

        if (publicClient) {
          await publicClient.waitForTransactionReceipt({ hash });
          const updatedBalance = await publicClient.getBalance({ address: sessionAddress });
          setSessionBalance(updatedBalance);
          return { funded: true, hash, balance: updatedBalance };
        }

        return { funded: true, hash };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to fund ephemeral session key.";
        setLastError(message);
        throw err;
      } finally {
        setIsFunding(false);
      }
    },
    [
      isConnected,
      address,
      sessionAddress,
      useSessionKey,
      sessionBalance,
      publicClient,
      sendTransactionAsync,
    ]
  );

  const writeWithSessionKey = useCallback(
    async (request: SessionWriteRequest): Promise<SessionWriteResult> => {
      setLastError(null);

      if (!isConnected || !address) {
        throw new Error("Connect your wallet before submitting transactions.");
      }
      if (!isContractDeployed(vaultHeistAddress)) {
        throw new Error(
          `VaultHeist is not deployed on ${activeChain.name} (${activeChain.id}).`
        );
      }

      const shouldWait = request.waitForReceipt ?? true;
      setIsSigning(true);

      try {
        let canUseSession =
          useSessionKey &&
          !request.forceMainWallet &&
          Boolean(sessionAccount) &&
          Boolean(publicClient);

        if (canUseSession && sessionAccount && publicClient) {
          const [balance, registeredSigner] = await Promise.all([
            publicClient.getBalance({ address: sessionAccount.address }),
            publicClient.readContract({
              address: vaultHeistAddress,
              abi: VAULT_HEIST_ABI,
              functionName: "sessionKeyOf",
              args: [address],
            }),
          ]);
          setSessionBalance(balance);

          const isRegistered =
            registeredSigner.toLowerCase() === sessionAccount.address.toLowerCase();
          setIsSessionAuthorizedOnChain(isRegistered);

          if (!isRegistered || balance < MIN_TX_GAS_BALANCE) {
            canUseSession = false;
          }
        }

        if (canUseSession && sessionAccount && publicClient) {
          const sessionWalletClient = createWalletClient({
            account: sessionAccount,
            chain: activeChain,
            transport: http(getRpcUrl(activeChain.id)),
          });

          const sim = await publicClient.simulateContract({
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: request.functionName,
            args: request.args as never,
            account: sessionAccount,
          });

          const hash = await sessionWalletClient.writeContract(sim.request);
          const receipt = shouldWait
            ? await publicClient.waitForTransactionReceipt({ hash })
            : undefined;

          if (receipt && receipt.status === "reverted") {
            throw new Error(
              `${request.functionName} transaction reverted on-chain (${hash}).`
            );
          }

          await refreshSessionStatus();
          return { hash, signerMode: "session", receipt };
        }

        // Automatic fallback to main connected wagmi wallet
        const hash = await writeContractAsync({
          address: vaultHeistAddress,
          abi: VAULT_HEIST_ABI,
          functionName: request.functionName,
          args: request.args as never,
        });

        const receipt =
          shouldWait && publicClient
            ? await publicClient.waitForTransactionReceipt({ hash })
            : undefined;

        if (receipt && receipt.status === "reverted") {
          throw new Error(
            `${request.functionName} transaction reverted on-chain (${hash}).`
          );
        }

        return { hash, signerMode: "wallet", receipt };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Transaction execution failed.";
        setLastError(message);
        throw err;
      } finally {
        setIsSigning(false);
      }
    },
    [
      isConnected,
      address,
      vaultHeistAddress,
      activeChain,
      useSessionKey,
      sessionAccount,
      publicClient,
      refreshSessionStatus,
      writeContractAsync,
    ]
  );

  const isSessionFunded =
    sessionBalance !== null && sessionBalance >= MIN_TX_GAS_BALANCE;

  const formattedSessionBalance =
    sessionBalance !== null ? Number(formatEther(sessionBalance)).toFixed(4) : "0.0000";

  const activeSignerAddress: EvmAddress =
    useSessionKey && sessionAddress ? sessionAddress : (address ?? zeroAddress);

  return {
    sessionAddress,
    activeSignerAddress,
    useSessionKey,
    setUseSessionKey,
    sessionBalance,
    formattedSessionBalance,
    isSessionFunded,
    isSessionAuthorizedOnChain,
    isFunding,
    isSigning,
    lastError,
    fundSessionIfNeeded,
    writeWithSessionKey,
    refreshSessionStatus,
    rotateSessionKey,
  };
}
