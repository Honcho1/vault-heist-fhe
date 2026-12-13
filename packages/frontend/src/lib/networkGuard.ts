import { isAddress, zeroAddress, type Chain } from "viem";
import { hardhat, sepolia } from "viem/chains";

export type EvmAddress = `0x${string}`;

export interface ChainEnvironmentResolution {
  valid: boolean;
  isLocal: boolean;
  normalizedEnv: string;
  error: string | null;
}

export interface WalletNetworkContext {
  isConnected: boolean;
  address?: string | null;
  walletChainId?: number | null;
  expectedChainId: number;
  expectedChainName: string;
  contractAddress?: string | null;
  requireDeployedContract?: boolean;
  configError?: string | null;
}

export type NetworkGuardErrorCode =
  | "invalid_config"
  | "disconnected"
  | "unknown_chain"
  | "wrong_network"
  | "contract_not_deployed";

export type NetworkValidationResult =
  | {
      ok: true;
      account: EvmAddress;
      chainId: number;
    }
  | {
      ok: false;
      code: NetworkGuardErrorCode;
      message: string;
      actualChainId: number | null;
      expectedChainId: number;
    };

export class NetworkGuardError extends Error {
  readonly code: NetworkGuardErrorCode;
  readonly actualChainId: number | null;
  readonly expectedChainId: number;

  constructor(
    code: NetworkGuardErrorCode,
    message: string,
    actualChainId: number | null,
    expectedChainId: number
  ) {
    super(message);
    this.name = "NetworkGuardError";
    this.code = code;
    this.actualChainId = actualChainId;
    this.expectedChainId = expectedChainId;
  }
}

export const ZERO_WALLETCONNECT_PROJECT_ID =
  "00000000000000000000000000000000";

const LOCAL_ENV_VALUES = new Set(["hardhat", "localhost", "local"]);

export function resolveChainEnvironment(
  rawEnv?: string | null
): ChainEnvironmentResolution {
  const normalized = (rawEnv ?? "").trim().toLowerCase();
  if (!normalized || normalized === "sepolia") {
    return {
      valid: true,
      isLocal: false,
      normalizedEnv: "sepolia",
      error: null,
    };
  }
  if (LOCAL_ENV_VALUES.has(normalized)) {
    return {
      valid: true,
      isLocal: true,
      normalizedEnv: normalized,
      error: null,
    };
  }
  return {
    valid: false,
    isLocal: false,
    normalizedEnv: normalized,
    error: `Unsupported NEXT_PUBLIC_CHAIN_ENV "${rawEnv?.trim()}". Production only supports "sepolia" (or "hardhat" for local development).`,
  };
}

export function getSupportedChainsForEnv(
  isLocal: boolean
): readonly [Chain, ...Chain[]] {
  return isLocal ? ([hardhat, sepolia] as const) : ([sepolia] as const);
}

export function getRequiredChain(isLocal: boolean): Chain {
  return isLocal ? hardhat : sepolia;
}

export function getSupportedChainById(
  chainId: number | null | undefined,
  supportedChains: readonly Chain[]
): Chain | null {
  if (typeof chainId !== "number" || !Number.isInteger(chainId)) {
    return null;
  }
  return supportedChains.find((c) => c.id === chainId) ?? null;
}

export function isValidNonZeroAddress(
  addr?: string | null
): addr is EvmAddress {
  if (!addr || !isAddress(addr)) {
    return false;
  }
  return addr.toLowerCase() !== zeroAddress;
}

export function validateWalletNetworkContext(
  ctx: WalletNetworkContext
): NetworkValidationResult {
  if (ctx.configError) {
    return {
      ok: false,
      code: "invalid_config",
      message: ctx.configError,
      actualChainId:
        typeof ctx.walletChainId === "number" ? ctx.walletChainId : null,
      expectedChainId: ctx.expectedChainId,
    };
  }

  if (!ctx.isConnected || !isValidNonZeroAddress(ctx.address)) {
    return {
      ok: false,
      code: "disconnected",
      message: "Connect your wallet before continuing.",
      actualChainId:
        typeof ctx.walletChainId === "number" ? ctx.walletChainId : null,
      expectedChainId: ctx.expectedChainId,
    };
  }

  if (
    typeof ctx.walletChainId !== "number" ||
    !Number.isInteger(ctx.walletChainId) ||
    ctx.walletChainId <= 0
  ) {
    return {
      ok: false,
      code: "unknown_chain",
      message: `Unable to verify connected wallet network. Switch your wallet to ${ctx.expectedChainName} (Chain ID ${ctx.expectedChainId}).`,
      actualChainId: null,
      expectedChainId: ctx.expectedChainId,
    };
  }

  if (ctx.walletChainId !== ctx.expectedChainId) {
    const chainLabel =
      ctx.walletChainId === 1
        ? "Ethereum Mainnet (1)"
        : `Chain ID ${ctx.walletChainId}`;
    return {
      ok: false,
      code: "wrong_network",
      message: `Wrong network: wallet is connected to ${chainLabel}. Switch to ${ctx.expectedChainName} (Chain ID ${ctx.expectedChainId}) before submitting transactions.`,
      actualChainId: ctx.walletChainId,
      expectedChainId: ctx.expectedChainId,
    };
  }

  if (
    ctx.requireDeployedContract &&
    !isValidNonZeroAddress(ctx.contractAddress)
  ) {
    return {
      ok: false,
      code: "contract_not_deployed",
      message: `VaultHeist is not deployed on ${ctx.expectedChainName} (${ctx.expectedChainId}).`,
      actualChainId: ctx.walletChainId,
      expectedChainId: ctx.expectedChainId,
    };
  }

  return {
    ok: true,
    account: ctx.address,
    chainId: ctx.walletChainId,
  };
}

export function assertTransactionReady(
  getLatestContext: () => WalletNetworkContext
): { account: EvmAddress; chainId: number } {
  const result = validateWalletNetworkContext(getLatestContext());
  if (!result.ok) {
    throw new NetworkGuardError(
      result.code,
      result.message,
      result.actualChainId,
      result.expectedChainId
    );
  }
  return { account: result.account, chainId: result.chainId };
}

export function assertDecryptContextReady(
  ctx: Omit<WalletNetworkContext, "contractAddress" | "requireDeployedContract">
): { account: EvmAddress; chainId: number } {
  const result = validateWalletNetworkContext({
    ...ctx,
    requireDeployedContract: false,
  });
  if (!result.ok) {
    throw new NetworkGuardError(
      result.code,
      result.message,
      result.actualChainId,
      result.expectedChainId
    );
  }
  return { account: result.account, chainId: result.chainId };
}

export interface WalletConnectConfigState {
  enabled: boolean;
  projectId: string;
  warning: string | null;
}

export function evaluateWalletConnectConfig(params: {
  projectId?: string | null;
  nodeEnv?: string | null;
  isLocalChainEnv: boolean;
}): WalletConnectConfigState {
  const trimmed = (params.projectId ?? "").trim();
  const isPlaceholder =
    trimmed.length === 0 || trimmed === ZERO_WALLETCONNECT_PROJECT_ID;
  const isProd = params.nodeEnv === "production" && !params.isLocalChainEnv;

  if (!isPlaceholder) {
    return {
      enabled: true,
      projectId: trimmed,
      warning: null,
    };
  }

  if (isProd) {
    return {
      enabled: false,
      projectId: ZERO_WALLETCONNECT_PROJECT_ID,
      warning:
        "NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is missing or placeholder in production. WalletConnect QR pairing is disabled; injected wallets remain available.",
    };
  }

  return {
    enabled: true,
    projectId: ZERO_WALLETCONNECT_PROJECT_ID,
    warning:
      "NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is not set. Using local development placeholder; WalletConnect Cloud pairing requires a real Project ID.",
  };
}
