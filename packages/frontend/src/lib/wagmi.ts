import { getDefaultConfig } from "@rainbow-me/rainbowkit";
import {
  metaMaskWallet,
  rainbowWallet,
  safeWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { cookieStorage, createStorage, http } from "wagmi";
import { hardhat, sepolia } from "wagmi/chains";
import { zeroAddress, type Chain } from "viem";
import { getContractAddresses, type EvmAddress } from "@/lib/contracts";
import {
  evaluateWalletConnectConfig,
  getRequiredChain,
  getSupportedChainById as findSupportedChainById,
  getSupportedChainsForEnv,
  resolveChainEnvironment,
} from "@/lib/networkGuard";
import { SEPOLIA_HTTP_BATCH_CONFIG } from "@/lib/rpcPolling";

const CHAIN_ENV_RESOLUTION = resolveChainEnvironment(
  process.env.NEXT_PUBLIC_CHAIN_ENV
);

export const CHAIN_CONFIG_ERROR: string | null = CHAIN_ENV_RESOLUTION.error;

export const IS_LOCAL_CHAIN_ENV = CHAIN_ENV_RESOLUTION.isLocal;

export const ACTIVE_CHAIN = getRequiredChain(IS_LOCAL_CHAIN_ENV);

export const SUPPORTED_CHAINS = getSupportedChainsForEnv(IS_LOCAL_CHAIN_ENV);

export const SEPOLIA_RPC_URL =
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";

export const HARDHAT_RPC_URL =
  process.env.NEXT_PUBLIC_HARDHAT_RPC_URL || "http://127.0.0.1:8545";

export const WALLETCONNECT_CONFIG = evaluateWalletConnectConfig({
  projectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID,
  nodeEnv: process.env.NODE_ENV,
  isLocalChainEnv: IS_LOCAL_CHAIN_ENV,
});

if (CHAIN_CONFIG_ERROR) {
  console.error(`[VaultHeist] ${CHAIN_CONFIG_ERROR}`);
}
if (WALLETCONNECT_CONFIG.warning) {
  console.warn(`[VaultHeist] ${WALLETCONNECT_CONFIG.warning}`);
}

const ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;

export function isValidAddress(addr?: string | null): addr is EvmAddress {
  if (!addr || !ADDRESS_REGEX.test(addr)) {
    return false;
  }
  return addr.toLowerCase() !== zeroAddress;
}

export function isContractDeployed(address?: EvmAddress | null): boolean {
  return Boolean(address && address.toLowerCase() !== zeroAddress);
}

export function getSupportedChainById(chainId?: number | null): Chain | null {
  return findSupportedChainById(chainId, SUPPORTED_CHAINS);
}

/**
 * Returns the supported chain matching `chainId` when active, or `ACTIVE_CHAIN`
 * for read-only public views when disconnected. Write/sign operations MUST
 * validate `useAccount().chainId` strictly against `ACTIVE_CHAIN.id` instead.
 */
export function getChainById(chainId?: number): Chain {
  return getSupportedChainById(chainId) ?? ACTIVE_CHAIN;
}

export function getRpcUrl(chainId?: number): string {
  const targetId = chainId ?? ACTIVE_CHAIN.id;
  if (IS_LOCAL_CHAIN_ENV && targetId === hardhat.id) {
    return HARDHAT_RPC_URL;
  }
  if (targetId === sepolia.id) {
    return SEPOLIA_RPC_URL;
  }
  throw new Error(
    `Unsupported chain ID ${targetId}. Active environment requires ${ACTIVE_CHAIN.name} (${ACTIVE_CHAIN.id}).`
  );
}

export function getVaultHeistAddress(chainId?: number): EvmAddress {
  const envOverride = process.env.NEXT_PUBLIC_VAULT_HEIST_ADDRESS;
  if (isValidAddress(envOverride)) {
    return envOverride;
  }
  return getContractAddresses(chainId ?? ACTIVE_CHAIN.id).VaultHeist;
}

export function getHeistLootTokenAddress(chainId?: number): EvmAddress {
  const envOverride = process.env.NEXT_PUBLIC_HEIST_LOOT_TOKEN_ADDRESS;
  if (isValidAddress(envOverride)) {
    return envOverride;
  }
  return getContractAddresses(chainId ?? ACTIVE_CHAIN.id).HeistLootToken;
}

const POPULAR_WALLETS = WALLETCONNECT_CONFIG.enabled
  ? [metaMaskWallet, walletConnectWallet, rainbowWallet, safeWallet]
  : [metaMaskWallet, rainbowWallet, safeWallet];

const SHARED_WAGMI_OPTIONS = {
  appName: "Vault Heist",
  projectId: WALLETCONNECT_CONFIG.projectId,
  wallets: [
    {
      groupName: "Popular",
      wallets: POPULAR_WALLETS,
    },
  ],
  ssr: true,
  storage: createStorage({
    storage: cookieStorage,
  }),
};

export const wagmiConfig = IS_LOCAL_CHAIN_ENV
  ? getDefaultConfig({
      ...SHARED_WAGMI_OPTIONS,
      chains: [hardhat, sepolia] as const,
      transports: {
        [hardhat.id]: http(HARDHAT_RPC_URL),
        [sepolia.id]: http(SEPOLIA_RPC_URL, {
          batch: SEPOLIA_HTTP_BATCH_CONFIG,
        }),
      },
    })
  : getDefaultConfig({
      ...SHARED_WAGMI_OPTIONS,
      chains: [sepolia] as const,
      transports: {
        [sepolia.id]: http(SEPOLIA_RPC_URL, {
          batch: SEPOLIA_HTTP_BATCH_CONFIG,
        }),
      },
    });
