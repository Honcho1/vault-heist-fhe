import { getDefaultConfig } from "@rainbow-me/rainbowkit";
import {
  metaMaskWallet,
  rainbowWallet,
  safeWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { cookieStorage, createStorage, http } from "wagmi";
import { hardhat, sepolia } from "wagmi/chains";
import { zeroAddress } from "viem";
import { getContractAddresses, type EvmAddress } from "@/lib/contracts";

const rawChainEnv = (process.env.NEXT_PUBLIC_CHAIN_ENV ?? "sepolia").trim().toLowerCase();

export const IS_LOCAL_CHAIN_ENV = ["hardhat", "localhost", "local"].includes(rawChainEnv);

export const ACTIVE_CHAIN = IS_LOCAL_CHAIN_ENV ? hardhat : sepolia;

export const SUPPORTED_CHAINS = IS_LOCAL_CHAIN_ENV
  ? ([hardhat, sepolia] as const)
  : ([sepolia, hardhat] as const);

export const SEPOLIA_RPC_URL =
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";

export const HARDHAT_RPC_URL =
  process.env.NEXT_PUBLIC_HARDHAT_RPC_URL || "http://127.0.0.1:8545";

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

export function getChainById(chainId?: number) {
  if (chainId === hardhat.id) {
    return hardhat;
  }
  if (chainId === sepolia.id) {
    return sepolia;
  }
  return ACTIVE_CHAIN;
}

export function getRpcUrl(chainId?: number): string {
  return getChainById(chainId).id === hardhat.id ? HARDHAT_RPC_URL : SEPOLIA_RPC_URL;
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

export const wagmiConfig = getDefaultConfig({
  appName: "Vault Heist",
  projectId:
    process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ||
    "00000000000000000000000000000000",
  wallets: [
    {
      groupName: "Popular",
      wallets: [
        metaMaskWallet,
        walletConnectWallet,
        rainbowWallet,
        safeWallet,
      ],
    },
  ],
  chains: SUPPORTED_CHAINS,
  transports: {
    [sepolia.id]: http(SEPOLIA_RPC_URL),
    [hardhat.id]: http(HARDHAT_RPC_URL),
  },
  ssr: true,
  storage: createStorage({
    storage: cookieStorage,
  }),
});
