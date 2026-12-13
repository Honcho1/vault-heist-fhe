import {
  isAddress,
  isHex,
  parseAbiItem,
  parseEventLogs,
  type Abi,
  type Hash,
  type Hex,
  type Log,
  type TransactionReceipt,
} from "viem";

export const SCANNER_METADATA_SCHEMA_VERSION = 1 as const;
export const MATCH_ANCHOR_SCHEMA_VERSION = 1 as const;
export const SCANNER_RECOVERY_CURSOR_SCHEMA_VERSION = 1 as const;

export const SCANNER_METADATA_STORAGE_PREFIX = "vault-heist:scanner-meta:v1:";
export const MATCH_ANCHOR_STORAGE_PREFIX = "vault-heist:match-anchor:v1:";
export const SCANNER_RECOVERY_CURSOR_STORAGE_PREFIX =
  "vault-heist:scanner-cursor:v1:";

export const MAX_HEIST_TURNS = 5;
export const TURN_TIMEOUT_SECONDS = 120n;
export const DEFAULT_MAX_LOGS_BLOCK_RANGE = 10n;
export const DEFAULT_RECOVERY_REQUEST_BUDGET = 20;
export const DEFAULT_RECOVERY_CONCURRENCY = 1;
export const MAX_RECOVERY_CONCURRENCY = 2;
export const DEFAULT_TRANSIENT_MAX_RETRIES = 1;
export const DEFAULT_RETRY_BASE_DELAY_MS = 350;
export const DEFAULT_FALLBACK_LOOKBACK_BLOCKS = 2000n;
export const MAX_ANCHOR_BLOCK_PROBES = 6;
export const MAX_WATCHER_CATCHUP_CHUNKS = 3;

export const WATCHED_VAULT_HEIST_EVENT_NAMES: ReadonlySet<string> = new Set([
  "MatchCreated",
  "MatchStarted",
  "MoveSubmitted",
  "TurnResolved",
  "TurnForceResolved",
  "ScannerActivated",
  "MatchFinalized",
]);

export const KNOWN_VAULT_HEIST_DEPLOYMENT_BLOCKS: Readonly<
  Record<string, bigint>
> = {
  "11155111:0xe490b54f3b1747cb222d436f376b23816fbe54b3": 12297950n,
};

export const SCANNER_ACTIVATED_EVENT = parseAbiItem(
  "event ScannerActivated(uint256 indexed matchId, address indexed player, uint8 turn)"
);
export const SCANNER_ACTIVATED_ABI = [SCANNER_ACTIVATED_EVENT] as const;

export const GET_TURN_VAULTS_ABI = [
  parseAbiItem(
    "function getTurnVaults(uint256 matchId, uint8 turn) view returns (uint16[2] publicVaults, bytes32 mysteryVault)"
  ),
] as const;

const HASH_32_BYTES_REGEX = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL_UINT_REGEX = /^(0|[1-9][0-9]*)$/;

export type ScannerMetadataSource =
  | "receipt"
  | "watcher"
  | "historical_logs"
  | "tx_hash_recovery";

export interface ScannerIdentity {
  chainId: number;
  contractAddress: `0x${string}`;
  matchId: bigint;
  playerAddress: `0x${string}`;
}

export interface MatchAnchorIdentity {
  chainId: number;
  contractAddress: `0x${string}`;
  matchId: bigint;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedScannerMetadata {
  version: 1;
  chainId: number;
  contractAddress: `0x${string}`;
  matchId: string;
  playerAddress: `0x${string}`;
  turn: number;
  txHash: `0x${string}` | null;
  blockNumber: string | null;
  blockHash: `0x${string}` | null;
  logIndex: number | null;
  source: ScannerMetadataSource;
  updatedAt: number;
}

export interface PersistedMatchAnchor {
  version: 1;
  chainId: number;
  contractAddress: `0x${string}`;
  matchId: string;
  createdBlockNumber: string;
  createdBlockHash: `0x${string}` | null;
  createdTxHash: `0x${string}` | null;
  updatedAt: number;
}

export interface PersistedScannerRecoveryCursor {
  version: 1;
  chainId: number;
  contractAddress: `0x${string}`;
  matchId: string;
  playerAddress: `0x${string}`;
  lowerBoundBlock: string;
  highestScannedBlock: string;
  nextBackwardToBlock: string | null;
  nextForwardFromBlock: string | null;
  forwardStopBlock: string | null;
  chunksScanned: number;
  updatedAt: number;
}

export type DecodeReceiptResult =
  | {
      ok: true;
      metadata: PersistedScannerMetadata;
    }
  | {
      ok: false;
      reason: "missing_receipt" | "reverted" | "event_not_found" | "invalid_event";
      message: string;
    };

export type RpcErrorKind =
  | "deterministic_invalid_range"
  | "transient"
  | "aborted"
  | "fatal";

export interface ScannerRecoveryProgress {
  chunksScanned: number;
  requestsUsed: number;
  remainingBlocks: bigint;
  currentFromBlock?: bigint;
  currentToBlock?: bigint;
}

export interface ScannerRecoveryClient {
  getBlockNumber: () => Promise<bigint>;
  getContractEvents: (params: {
    address: `0x${string}`;
    abi: typeof SCANNER_ACTIVATED_ABI | Abi;
    eventName?: "ScannerActivated";
    args?: {
      matchId?: bigint;
      player?: `0x${string}`;
    };
    fromBlock: bigint;
    toBlock: bigint;
  }) => Promise<readonly Log[]>;
  getTransactionReceipt?: (params: { hash: Hash }) => Promise<TransactionReceipt>;
  getBlock?: (params: { blockNumber: bigint }) => Promise<{
    number: bigint | null;
    hash: `0x${string}` | null;
    timestamp: bigint;
  }>;
  readContract?: (params: {
    address: `0x${string}`;
    abi: typeof GET_TURN_VAULTS_ABI;
    functionName: "getTurnVaults";
    args: readonly [bigint, number];
  }) => Promise<readonly [readonly [number, number], Hex]>;
}

export interface WatcherPollStepResult {
  nextLastBlock: bigint | null;
  logs: readonly Log[];
  gapTooLarge: boolean;
  reorgDetected: boolean;
  requestsUsed: number;
  error?: unknown;
}

export interface RecoverScannerOptions {
  storage?: StorageLike | null;
  maxBlocksPerRequest?: bigint;
  maxRequests?: number;
  concurrency?: number;
  maxRetriesPerChunk?: number;
  baseDelayMs?: number;
  knownTxHash?: `0x${string}` | null;
  matchAnchorBlock?: bigint | null;
  deploymentBlock?: bigint | null;
  currentTurn?: number | null;
  turnDeadline?: bigint | null;
  resumeFromCursor?: boolean;
  skipCache?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ScannerRecoveryProgress) => void;
}

export type ScannerRecoveryResult =
  | {
      status: "recovered";
      metadata: PersistedScannerMetadata;
      requestsUsed: number;
      chunksScanned: number;
      fromCache: boolean;
    }
  | {
      status: "unavailable";
      canResume: boolean;
      requestsUsed: number;
      chunksScanned: number;
      remainingBlocks: bigint;
      message: string;
    }
  | {
      status: "error";
      errorKind: RpcErrorKind;
      canResume: boolean;
      requestsUsed: number;
      chunksScanned: number;
      remainingBlocks: bigint;
      message: string;
    }
  | {
      status: "aborted";
      requestsUsed: number;
      chunksScanned: number;
    };

export interface TurnVaultRef {
  turn: number;
  mysteryVaultHandle: Hex;
}

export type MetadataVerificationResult =
  | {
      valid: true;
      verified: boolean;
      metadata: PersistedScannerMetadata;
      updated?: boolean;
    }
  | {
      valid: false;
      verified: true;
      reason:
        | "reorg_detected"
        | "invalid_or_orphaned_receipt"
        | "receipt_not_found"
        | "event_not_found_in_block"
        | "unverifiable_metadata";
    };

const VALID_SOURCES = new Set<ScannerMetadataSource>([
  "receipt",
  "watcher",
  "historical_logs",
  "tx_hash_recovery",
]);

const inFlightRecoveries = new Map<string, Promise<ScannerRecoveryResult>>();

export function clearInFlightRecoveries(): void {
  inFlightRecoveries.clear();
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) {
    return storage;
  }
  return getDefaultStorage();
}

function isNormalizedHexHash(value: unknown): value is `0x${string}` {
  return (
    typeof value === "string" &&
    isHex(value) &&
    HASH_32_BYTES_REGEX.test(value)
  );
}

function isValidTurn(turn: unknown): turn is number {
  return (
    typeof turn === "number" &&
    Number.isInteger(turn) &&
    turn >= 1 &&
    turn <= MAX_HEIST_TURNS
  );
}

function parseNonNegativeBigIntString(value: unknown): bigint | null {
  if (typeof value !== "string" || !DECIMAL_UINT_REGEX.test(value)) {
    return null;
  }
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function isMatchingAddress(a: unknown, b: `0x${string}`): boolean {
  return typeof a === "string" && isAddress(a) && a.toLowerCase() === b.toLowerCase();
}

export function buildScannerIdentityKey(identity: ScannerIdentity): string {
  return `${identity.chainId}:${identity.contractAddress.toLowerCase()}:${identity.matchId.toString()}:${identity.playerAddress.toLowerCase()}`;
}

export function buildMatchAnchorKey(identity: MatchAnchorIdentity): string {
  return `${identity.chainId}:${identity.contractAddress.toLowerCase()}:${identity.matchId.toString()}`;
}

export function getConfiguredMaxLogsBlockRange(): bigint {
  const raw =
    typeof process !== "undefined"
      ? process.env?.NEXT_PUBLIC_RPC_MAX_LOG_BLOCK_RANGE
      : undefined;
  if (raw) {
    const trimmed = raw.trim();
    if (DECIMAL_UINT_REGEX.test(trimmed)) {
      const parsed = BigInt(trimmed);
      if (parsed >= 1n && parsed <= DEFAULT_MAX_LOGS_BLOCK_RANGE) {
        return parsed;
      }
      if (parsed > DEFAULT_MAX_LOGS_BLOCK_RANGE) {
        return DEFAULT_MAX_LOGS_BLOCK_RANGE;
      }
    }
  }
  return DEFAULT_MAX_LOGS_BLOCK_RANGE;
}

export function getDeploymentLowerBoundBlock(
  chainId: number,
  contractAddress: `0x${string}`
): bigint | null {
  const known =
    KNOWN_VAULT_HEIST_DEPLOYMENT_BLOCKS[
      `${chainId}:${contractAddress.toLowerCase()}`
    ];
  if (known !== undefined) {
    return known;
  }

  if (chainId === 31337) {
    return 0n;
  }

  const envBlock =
    typeof process !== "undefined"
      ? process.env?.NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK
      : undefined;
  if (envBlock) {
    const parsed = parseNonNegativeBigIntString(envBlock.trim());
    if (parsed !== null) {
      return parsed;
    }
  }

  return null;
}

function sanitizePersistedScannerMetadata(
  meta: PersistedScannerMetadata
): PersistedScannerMetadata {
  return {
    version: SCANNER_METADATA_SCHEMA_VERSION,
    chainId: meta.chainId,
    contractAddress: meta.contractAddress.toLowerCase() as `0x${string}`,
    matchId: meta.matchId,
    playerAddress: meta.playerAddress.toLowerCase() as `0x${string}`,
    turn: meta.turn,
    txHash: meta.txHash ? (meta.txHash.toLowerCase() as `0x${string}`) : null,
    blockNumber: meta.blockNumber,
    blockHash: meta.blockHash
      ? (meta.blockHash.toLowerCase() as `0x${string}`)
      : null,
    logIndex: meta.logIndex,
    source: meta.source,
    updatedAt: meta.updatedAt,
  };
}

export function validatePersistedScannerMetadata(
  raw: unknown,
  identity: ScannerIdentity
): PersistedScannerMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  if (obj.version !== SCANNER_METADATA_SCHEMA_VERSION) {
    return null;
  }
  if (obj.chainId !== identity.chainId) {
    return null;
  }
  if (!isMatchingAddress(obj.contractAddress, identity.contractAddress)) {
    return null;
  }
  if (obj.matchId !== identity.matchId.toString()) {
    return null;
  }
  if (!isMatchingAddress(obj.playerAddress, identity.playerAddress)) {
    return null;
  }
  if (!isValidTurn(obj.turn)) {
    return null;
  }

  let txHash: `0x${string}` | null = null;
  if (obj.txHash !== null && obj.txHash !== undefined) {
    if (!isNormalizedHexHash(obj.txHash)) {
      return null;
    }
    txHash = obj.txHash.toLowerCase() as `0x${string}`;
  }

  let blockNumber: string | null = null;
  if (obj.blockNumber !== null && obj.blockNumber !== undefined) {
    const parsedBlock = parseNonNegativeBigIntString(obj.blockNumber);
    if (parsedBlock === null) {
      return null;
    }
    blockNumber = parsedBlock.toString();
  }

  let blockHash: `0x${string}` | null = null;
  if (obj.blockHash !== null && obj.blockHash !== undefined) {
    if (!isNormalizedHexHash(obj.blockHash) || blockNumber === null) {
      return null;
    }
    blockHash = obj.blockHash.toLowerCase() as `0x${string}`;
  }

  let logIndex: number | null = null;
  if (obj.logIndex !== null && obj.logIndex !== undefined) {
    if (
      typeof obj.logIndex !== "number" ||
      !Number.isInteger(obj.logIndex) ||
      obj.logIndex < 0
    ) {
      return null;
    }
    logIndex = obj.logIndex;
  }

  if (
    typeof obj.source !== "string" ||
    !VALID_SOURCES.has(obj.source as ScannerMetadataSource)
  ) {
    return null;
  }

  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) {
    return null;
  }

  return sanitizePersistedScannerMetadata({
    version: SCANNER_METADATA_SCHEMA_VERSION,
    chainId: identity.chainId,
    contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
    matchId: identity.matchId.toString(),
    playerAddress: identity.playerAddress.toLowerCase() as `0x${string}`,
    turn: obj.turn,
    txHash,
    blockNumber,
    blockHash,
    logIndex,
    source: obj.source as ScannerMetadataSource,
    updatedAt: obj.updatedAt,
  });
}

export function readPersistedScannerMetadata(
  identity: ScannerIdentity,
  storage?: StorageLike | null
): PersistedScannerMetadata | null {
  const store = resolveStorage(storage);
  if (!store) {
    return null;
  }
  const key = `${SCANNER_METADATA_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    const raw = store.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    const validated = validatePersistedScannerMetadata(parsed, identity);
    if (!validated) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore cleanup errors
      }
      return null;
    }
    return validated;
  } catch {
    try {
      store.removeItem(key);
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }
}

export function writePersistedScannerMetadata(
  metadata: PersistedScannerMetadata,
  storage?: StorageLike | null
): PersistedScannerMetadata | null {
  if (
    !isAddress(metadata.contractAddress) ||
    !isAddress(metadata.playerAddress)
  ) {
    return null;
  }
  const matchIdParsed = parseNonNegativeBigIntString(metadata.matchId);
  if (matchIdParsed === null || matchIdParsed <= 0n) {
    return null;
  }
  const identity: ScannerIdentity = {
    chainId: metadata.chainId,
    contractAddress: metadata.contractAddress,
    matchId: matchIdParsed,
    playerAddress: metadata.playerAddress,
  };
  const validated = validatePersistedScannerMetadata(metadata, identity);
  if (!validated) {
    return null;
  }

  const sanitized = sanitizePersistedScannerMetadata(validated);
  const store = resolveStorage(storage);
  if (!store) {
    return sanitized;
  }

  const key = `${SCANNER_METADATA_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    store.setItem(key, JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
  return sanitized;
}

export function clearPersistedScannerMetadata(
  identity: ScannerIdentity,
  storage?: StorageLike | null
): void {
  const store = resolveStorage(storage);
  if (!store) {
    return;
  }
  const key = `${SCANNER_METADATA_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    store.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }
}

function validatePersistedMatchAnchor(
  raw: unknown,
  identity: MatchAnchorIdentity
): PersistedMatchAnchor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== MATCH_ANCHOR_SCHEMA_VERSION) {
    return null;
  }
  if (obj.chainId !== identity.chainId) {
    return null;
  }
  if (!isMatchingAddress(obj.contractAddress, identity.contractAddress)) {
    return null;
  }
  if (obj.matchId !== identity.matchId.toString()) {
    return null;
  }
  const createdBlock = parseNonNegativeBigIntString(obj.createdBlockNumber);
  if (createdBlock === null) {
    return null;
  }

  let createdBlockHash: `0x${string}` | null = null;
  if (obj.createdBlockHash !== null && obj.createdBlockHash !== undefined) {
    if (!isNormalizedHexHash(obj.createdBlockHash)) {
      return null;
    }
    createdBlockHash = obj.createdBlockHash.toLowerCase() as `0x${string}`;
  }

  let createdTxHash: `0x${string}` | null = null;
  if (obj.createdTxHash !== null && obj.createdTxHash !== undefined) {
    if (!isNormalizedHexHash(obj.createdTxHash)) {
      return null;
    }
    createdTxHash = obj.createdTxHash.toLowerCase() as `0x${string}`;
  }

  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) {
    return null;
  }

  return {
    version: MATCH_ANCHOR_SCHEMA_VERSION,
    chainId: identity.chainId,
    contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
    matchId: identity.matchId.toString(),
    createdBlockNumber: createdBlock.toString(),
    createdBlockHash,
    createdTxHash,
    updatedAt: obj.updatedAt,
  };
}

export function readPersistedMatchAnchor(
  identity: MatchAnchorIdentity,
  storage?: StorageLike | null
): PersistedMatchAnchor | null {
  const store = resolveStorage(storage);
  if (!store) {
    return null;
  }
  const key = `${MATCH_ANCHOR_STORAGE_PREFIX}${buildMatchAnchorKey(identity)}`;
  try {
    const raw = store.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    const validated = validatePersistedMatchAnchor(parsed, identity);
    if (!validated) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore cleanup errors
      }
      return null;
    }
    return validated;
  } catch {
    try {
      store.removeItem(key);
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }
}

export function writePersistedMatchAnchor(
  anchor: {
    chainId: number;
    contractAddress: `0x${string}`;
    matchId: bigint;
    createdBlockNumber: bigint;
    createdBlockHash?: `0x${string}` | null;
    createdTxHash?: `0x${string}` | null;
  },
  storage?: StorageLike | null
): PersistedMatchAnchor | null {
  if (!isAddress(anchor.contractAddress) || anchor.matchId <= 0n || anchor.createdBlockNumber < 0n) {
    return null;
  }
  const identity: MatchAnchorIdentity = {
    chainId: anchor.chainId,
    contractAddress: anchor.contractAddress,
    matchId: anchor.matchId,
  };
  const existing = readPersistedMatchAnchor(identity, storage);
  if (existing) {
    const existingBlock = BigInt(existing.createdBlockNumber);
    if (existingBlock < anchor.createdBlockNumber) {
      return existing;
    }
  }

  const candidate: PersistedMatchAnchor = {
    version: MATCH_ANCHOR_SCHEMA_VERSION,
    chainId: anchor.chainId,
    contractAddress: anchor.contractAddress.toLowerCase() as `0x${string}`,
    matchId: anchor.matchId.toString(),
    createdBlockNumber: anchor.createdBlockNumber.toString(),
    createdBlockHash:
      anchor.createdBlockHash && isNormalizedHexHash(anchor.createdBlockHash)
        ? (anchor.createdBlockHash.toLowerCase() as `0x${string}`)
        : null,
    createdTxHash:
      anchor.createdTxHash && isNormalizedHexHash(anchor.createdTxHash)
        ? (anchor.createdTxHash.toLowerCase() as `0x${string}`)
        : null,
    updatedAt: Date.now(),
  };

  const store = resolveStorage(storage);
  if (!store) {
    return candidate;
  }

  const key = `${MATCH_ANCHOR_STORAGE_PREFIX}${buildMatchAnchorKey(identity)}`;
  try {
    store.setItem(key, JSON.stringify(candidate));
  } catch {
    // Ignore storage errors
  }
  return candidate;
}

export function clearPersistedMatchAnchor(
  identity: MatchAnchorIdentity,
  storage?: StorageLike | null
): void {
  const store = resolveStorage(storage);
  if (!store) {
    return;
  }
  const key = `${MATCH_ANCHOR_STORAGE_PREFIX}${buildMatchAnchorKey(identity)}`;
  try {
    store.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function validatePersistedRecoveryCursor(
  raw: unknown,
  identity: ScannerIdentity
): PersistedScannerRecoveryCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== SCANNER_RECOVERY_CURSOR_SCHEMA_VERSION) {
    return null;
  }
  if (obj.chainId !== identity.chainId) {
    return null;
  }
  if (!isMatchingAddress(obj.contractAddress, identity.contractAddress)) {
    return null;
  }
  if (obj.matchId !== identity.matchId.toString()) {
    return null;
  }
  if (!isMatchingAddress(obj.playerAddress, identity.playerAddress)) {
    return null;
  }
  const lower = parseNonNegativeBigIntString(obj.lowerBoundBlock);
  const highest = parseNonNegativeBigIntString(obj.highestScannedBlock);
  if (lower === null || highest === null || highest < lower) {
    return null;
  }

  let nextBackwardToBlock: string | null = null;
  if (obj.nextBackwardToBlock !== null && obj.nextBackwardToBlock !== undefined) {
    const parsed = parseNonNegativeBigIntString(obj.nextBackwardToBlock);
    if (parsed === null) {
      return null;
    }
    nextBackwardToBlock = parsed.toString();
  }

  let nextForwardFromBlock: string | null = null;
  if (obj.nextForwardFromBlock !== null && obj.nextForwardFromBlock !== undefined) {
    const parsed = parseNonNegativeBigIntString(obj.nextForwardFromBlock);
    if (parsed === null) {
      return null;
    }
    nextForwardFromBlock = parsed.toString();
  }

  let forwardStopBlock: string | null = null;
  if (obj.forwardStopBlock !== null && obj.forwardStopBlock !== undefined) {
    const parsed = parseNonNegativeBigIntString(obj.forwardStopBlock);
    if (parsed === null) {
      return null;
    }
    forwardStopBlock = parsed.toString();
  }

  if (
    typeof obj.chunksScanned !== "number" ||
    !Number.isInteger(obj.chunksScanned) ||
    obj.chunksScanned < 0
  ) {
    return null;
  }

  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) {
    return null;
  }

  return {
    version: SCANNER_RECOVERY_CURSOR_SCHEMA_VERSION,
    chainId: identity.chainId,
    contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
    matchId: identity.matchId.toString(),
    playerAddress: identity.playerAddress.toLowerCase() as `0x${string}`,
    lowerBoundBlock: lower.toString(),
    highestScannedBlock: highest.toString(),
    nextBackwardToBlock,
    nextForwardFromBlock,
    forwardStopBlock,
    chunksScanned: obj.chunksScanned,
    updatedAt: obj.updatedAt,
  };
}

export function readPersistedScannerRecoveryCursor(
  identity: ScannerIdentity,
  storage?: StorageLike | null
): PersistedScannerRecoveryCursor | null {
  const store = resolveStorage(storage);
  if (!store) {
    return null;
  }
  const key = `${SCANNER_RECOVERY_CURSOR_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    const raw = store.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    const validated = validatePersistedRecoveryCursor(parsed, identity);
    if (!validated) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore cleanup errors
      }
      return null;
    }
    return validated;
  } catch {
    try {
      store.removeItem(key);
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }
}

export function writePersistedScannerRecoveryCursor(
  cursor: PersistedScannerRecoveryCursor,
  storage?: StorageLike | null
): PersistedScannerRecoveryCursor | null {
  const matchIdParsed = parseNonNegativeBigIntString(cursor.matchId);
  if (matchIdParsed === null || matchIdParsed <= 0n) {
    return null;
  }
  const identity: ScannerIdentity = {
    chainId: cursor.chainId,
    contractAddress: cursor.contractAddress,
    matchId: matchIdParsed,
    playerAddress: cursor.playerAddress,
  };
  const validated = validatePersistedRecoveryCursor(cursor, identity);
  if (!validated) {
    return null;
  }
  const store = resolveStorage(storage);
  if (!store) {
    return validated;
  }
  const key = `${SCANNER_RECOVERY_CURSOR_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    store.setItem(key, JSON.stringify(validated));
  } catch {
    // Ignore storage errors
  }
  return validated;
}

export function clearPersistedScannerRecoveryCursor(
  identity: ScannerIdentity,
  storage?: StorageLike | null
): void {
  const store = resolveStorage(storage);
  if (!store) {
    return;
  }
  const key = `${SCANNER_RECOVERY_CURSOR_STORAGE_PREFIX}${buildScannerIdentityKey(identity)}`;
  try {
    store.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

export function decodeScannerActivatedFromLog(
  log: Pick<
    Log,
    | "address"
    | "topics"
    | "data"
    | "blockNumber"
    | "blockHash"
    | "transactionHash"
    | "logIndex"
    | "removed"
  > & {
    eventName?: string;
    args?: {
      matchId?: bigint;
      player?: `0x${string}`;
      turn?: number | bigint;
    };
  },
  identity: ScannerIdentity,
  source: ScannerMetadataSource
): PersistedScannerMetadata | null {
  if (log.removed === true) {
    return null;
  }
  if (!isMatchingAddress(log.address, identity.contractAddress)) {
    return null;
  }

  let matchIdArg: bigint | undefined = log.args?.matchId;
  let playerArg: `0x${string}` | undefined = log.args?.player;
  let turnArg: number | bigint | undefined = log.args?.turn;

  if (
    matchIdArg === undefined ||
    playerArg === undefined ||
    turnArg === undefined
  ) {
    try {
      const parsed = parseEventLogs({
        abi: SCANNER_ACTIVATED_ABI,
        eventName: "ScannerActivated",
        logs: [log as Log],
        strict: true,
      });
      const first = parsed[0];
      if (!first) {
        return null;
      }
      matchIdArg = first.args.matchId;
      playerArg = first.args.player;
      turnArg = first.args.turn;
    } catch {
      return null;
    }
  }

  if (matchIdArg !== identity.matchId) {
    return null;
  }
  if (!isMatchingAddress(playerArg, identity.playerAddress)) {
    return null;
  }

  const turn = Number(turnArg);
  if (!isValidTurn(turn)) {
    return null;
  }

  const txHash =
    log.transactionHash && isNormalizedHexHash(log.transactionHash)
      ? (log.transactionHash.toLowerCase() as `0x${string}`)
      : null;

  const blockNumber =
    typeof log.blockNumber === "bigint" && log.blockNumber >= 0n
      ? log.blockNumber.toString()
      : null;

  const blockHash =
    blockNumber !== null && log.blockHash && isNormalizedHexHash(log.blockHash)
      ? (log.blockHash.toLowerCase() as `0x${string}`)
      : null;

  const logIndex =
    typeof log.logIndex === "number" &&
    Number.isInteger(log.logIndex) &&
    log.logIndex >= 0
      ? log.logIndex
      : null;

  return sanitizePersistedScannerMetadata({
    version: SCANNER_METADATA_SCHEMA_VERSION,
    chainId: identity.chainId,
    contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
    matchId: identity.matchId.toString(),
    playerAddress: identity.playerAddress.toLowerCase() as `0x${string}`,
    turn,
    txHash,
    blockNumber,
    blockHash,
    logIndex,
    source,
    updatedAt: Date.now(),
  });
}

export function decodeScannerActivatedFromReceipt(
  receipt: TransactionReceipt | null | undefined,
  identity: ScannerIdentity
): DecodeReceiptResult {
  if (!receipt) {
    return {
      ok: false,
      reason: "missing_receipt",
      message: "Transaction receipt was not available to verify Scanner activation.",
    };
  }
  if (receipt.status !== "success") {
    return {
      ok: false,
      reason: "reverted",
      message: `Scanner activation transaction reverted on-chain (${receipt.transactionHash}).`,
    };
  }

  const contractLogs = receipt.logs.filter(
    (log) =>
      log.removed !== true &&
      isMatchingAddress(log.address, identity.contractAddress)
  );

  const decodedLogs = parseEventLogs({
    abi: SCANNER_ACTIVATED_ABI,
    eventName: "ScannerActivated",
    logs: contractLogs,
    strict: true,
  });

  const matchingLog = decodedLogs.find(
    (log) =>
      log.args.matchId === identity.matchId &&
      isMatchingAddress(log.args.player, identity.playerAddress)
  );

  if (!matchingLog) {
    return {
      ok: false,
      reason: "event_not_found",
      message:
        "Confirmed receipt did not emit a matching ScannerActivated event for this match and player.",
    };
  }

  const turn = Number(matchingLog.args.turn);
  if (!isValidTurn(turn)) {
    return {
      ok: false,
      reason: "invalid_event",
      message: `Decoded ScannerActivated event had an invalid turn (${String(matchingLog.args.turn)}).`,
    };
  }

  const metadata = sanitizePersistedScannerMetadata({
    version: SCANNER_METADATA_SCHEMA_VERSION,
    chainId: identity.chainId,
    contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
    matchId: identity.matchId.toString(),
    playerAddress: identity.playerAddress.toLowerCase() as `0x${string}`,
    turn,
    txHash: receipt.transactionHash.toLowerCase() as `0x${string}`,
    blockNumber: receipt.blockNumber.toString(),
    blockHash: receipt.blockHash.toLowerCase() as `0x${string}`,
    logIndex:
      typeof matchingLog.logIndex === "number" && matchingLog.logIndex >= 0
        ? matchingLog.logIndex
        : null,
    source: "receipt",
    updatedAt: Date.now(),
  });

  return {
    ok: true,
    metadata,
  };
}

export function classifyRpcError(err: unknown): RpcErrorKind {
  if (!err) {
    return "fatal";
  }

  const messages: string[] = [];
  const codes = new Set<number>();
  const statuses = new Set<number>();
  const visited = new Set<unknown>();

  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const record = current as Record<string, unknown>;
    if (record.name === "AbortError") {
      return "aborted";
    }
    if (typeof record.message === "string") {
      messages.push(record.message.toLowerCase());
    }
    if (typeof record.shortMessage === "string") {
      messages.push(record.shortMessage.toLowerCase());
    }
    if (typeof record.details === "string") {
      messages.push(record.details.toLowerCase());
    }
    if (typeof record.code === "number") {
      codes.add(record.code);
    }
    if (typeof record.status === "number") {
      statuses.add(record.status);
    }
    if (record.cause) {
      queue.push(record.cause);
    }
    if (record.error) {
      queue.push(record.error);
    }
  }

  const combined = messages.join(" | ");
  if (combined.includes("aborted") || combined.includes("aborterror")) {
    return "aborted";
  }

  // Deterministic invalid-range / unsupported-request errors must NEVER be retried.
  if (
    codes.has(-32600) ||
    codes.has(-32602) ||
    codes.has(-32601) ||
    codes.has(-32004) ||
    statuses.has(400) ||
    statuses.has(401) ||
    statuses.has(404) ||
    statuses.has(422) ||
    combined.includes("10 block range") ||
    combined.includes("upgrade to payg") ||
    combined.includes("block range") ||
    combined.includes("query returned more than") ||
    combined.includes("exceeds max") ||
    combined.includes("invalid block range")
  ) {
    return "deterministic_invalid_range";
  }

  // Transient rate limits / timeouts / 5xx server faults.
  if (
    statuses.has(408) ||
    statuses.has(429) ||
    statuses.has(500) ||
    statuses.has(502) ||
    statuses.has(503) ||
    statuses.has(504) ||
    codes.has(429) ||
    codes.has(-32005) ||
    codes.has(-32007) ||
    codes.has(-32603) ||
    codes.has(-32002) ||
    combined.includes("rate limit") ||
    combined.includes("too many requests") ||
    combined.includes("timeout") ||
    combined.includes("timed out") ||
    combined.includes("network error") ||
    combined.includes("failed to fetch") ||
    combined.includes("econnreset") ||
    combined.includes("etimedout") ||
    combined.includes("503") ||
    combined.includes("502")
  ) {
    return "transient";
  }

  return "fatal";
}

function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withBoundedRpcRetry<T>(
  fn: () => Promise<T>,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    canAttempt?: () => boolean;
  }
): Promise<T> {
  const maxRetries = Math.max(0, options?.maxRetries ?? DEFAULT_TRANSIENT_MAX_RETRIES);
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const signal = options?.signal;

  let attempt = 0;
  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      return await fn();
    } catch (err) {
      const kind = classifyRpcError(err);
      if (
        kind !== "transient" ||
        attempt >= maxRetries ||
        (options?.canAttempt && !options.canAttempt())
      ) {
        throw err;
      }
      attempt += 1;
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      await waitForDelay(delayMs, signal);
    }
  }
}

export function buildInclusiveChunkBackward(
  toBlock: bigint,
  lowerBound: bigint,
  maxBlocksPerRequest: bigint = DEFAULT_MAX_LOGS_BLOCK_RANGE
): { fromBlock: bigint; toBlock: bigint } {
  const limit = maxBlocksPerRequest >= 1n ? maxBlocksPerRequest : 1n;
  const span = limit - 1n;
  const clampedTo = toBlock >= lowerBound ? toBlock : lowerBound;
  const fromBlock = clampedTo > lowerBound + span ? clampedTo - span : lowerBound;

  if (fromBlock < lowerBound || clampedTo < fromBlock) {
    throw new Error("Invalid backward block chunk bounds.");
  }
  if (clampedTo - fromBlock + 1n > limit) {
    throw new Error("Inclusive block chunk exceeds configured RPC limit.");
  }
  return { fromBlock, toBlock: clampedTo };
}

export function buildInclusiveChunkForward(
  fromBlock: bigint,
  upperBound: bigint,
  maxBlocksPerRequest: bigint = DEFAULT_MAX_LOGS_BLOCK_RANGE
): { fromBlock: bigint; toBlock: bigint } {
  const limit = maxBlocksPerRequest >= 1n ? maxBlocksPerRequest : 1n;
  const span = limit - 1n;
  const clampedFrom = fromBlock <= upperBound ? fromBlock : upperBound;
  const toBlock = clampedFrom + span < upperBound ? clampedFrom + span : upperBound;

  if (toBlock > upperBound || toBlock < clampedFrom) {
    throw new Error("Invalid forward block chunk bounds.");
  }
  if (toBlock - clampedFrom + 1n > limit) {
    throw new Error("Inclusive block chunk exceeds configured RPC limit.");
  }
  return { fromBlock: clampedFrom, toBlock };
}

async function estimateTurn1StartBlock(
  client: ScannerRecoveryClient,
  lowerBound: bigint,
  latestBlock: bigint,
  turnDeadline: bigint,
  consumeBudget: () => boolean,
  signal?: AbortSignal
): Promise<bigint | null> {
  if (!client.getBlock || turnDeadline <= TURN_TIMEOUT_SECONDS || latestBlock <= lowerBound) {
    return null;
  }

  const targetTimestamp = turnDeadline - TURN_TIMEOUT_SECONDS;
  try {
    if (!consumeBudget()) {
      return null;
    }
    const latestHeader = await client.getBlock({ blockNumber: latestBlock });
    if (latestHeader.timestamp <= targetTimestamp) {
      return lowerBound;
    }

    let low = lowerBound;
    let high = latestBlock;
    let lowTs: bigint | null = null;
    let highTs = latestHeader.timestamp;

    for (let probe = 0; probe < MAX_ANCHOR_BLOCK_PROBES && high - low > 12n; probe++) {
      if (signal?.aborted || !consumeBudget()) {
        return null;
      }

      let candidate: bigint;
      if (lowTs !== null && highTs > lowTs && targetTimestamp > lowTs && targetTimestamp < highTs) {
        const numerator = (targetTimestamp - lowTs) * (high - low);
        const estimatedOffset = numerator / (highTs - lowTs);
        candidate = low + estimatedOffset;
        if (candidate <= low) candidate = low + 1n;
        if (candidate >= high) candidate = high - 1n;
      } else {
        candidate = low + (high - low) / 2n;
      }

      const header = await client.getBlock({ blockNumber: candidate });
      if (header.timestamp <= targetTimestamp) {
        low = candidate;
        lowTs = header.timestamp;
      } else {
        high = candidate;
        highTs = header.timestamp;
      }
    }

    const padded = low > 5n ? low - 5n : 0n;
    return padded > lowerBound ? padded : lowerBound;
  } catch {
    return null;
  }
}

export async function verifyScannerMetadataAgainstChain(
  client: Pick<
    ScannerRecoveryClient,
    "getBlock" | "getTransactionReceipt" | "getContractEvents"
  >,
  identity: ScannerIdentity,
  metadata: PersistedScannerMetadata
): Promise<MetadataVerificationResult> {
  if (!metadata.txHash && !metadata.blockNumber) {
    return {
      valid: false,
      verified: true,
      reason: "unverifiable_metadata",
    };
  }

  // 1. Prefer verifying the authoritative receipt via txHash so tampered turn/match/player
  //    or orphaned transactions cannot pass merely because a blockHash exists.
  if (metadata.txHash && client.getTransactionReceipt) {
    try {
      const receipt = await client.getTransactionReceipt({
        hash: metadata.txHash,
      });
      const decoded = decodeScannerActivatedFromReceipt(receipt, identity);
      if (!decoded.ok) {
        return {
          valid: false,
          verified: true,
          reason: "invalid_or_orphaned_receipt",
        };
      }

      // Optionally double-check blockHash when receipt matches cached blockNumber
      if (
        metadata.blockNumber &&
        metadata.blockHash &&
        decoded.metadata.blockNumber === metadata.blockNumber &&
        decoded.metadata.blockHash !== metadata.blockHash &&
        client.getBlock
      ) {
        // Canonical receipt hash supersedes stale cached blockHash
        return {
          valid: true,
          verified: true,
          metadata: decoded.metadata,
          updated: true,
        };
      }

      const needsUpdate =
        decoded.metadata.turn !== metadata.turn ||
        decoded.metadata.blockNumber !== metadata.blockNumber ||
        decoded.metadata.blockHash !== metadata.blockHash ||
        decoded.metadata.logIndex !== metadata.logIndex;

      if (needsUpdate) {
        return {
          valid: true,
          verified: true,
          metadata: decoded.metadata,
          updated: true,
        };
      }

      return { valid: true, verified: true, metadata };
    } catch (err) {
      if (classifyRpcError(err) === "transient") {
        return { valid: true, verified: false, metadata };
      }
      return {
        valid: false,
        verified: true,
        reason: "receipt_not_found",
      };
    }
  }

  // 2. Fallback: verify single-block log when txHash is absent (1 inclusive block query).
  if (metadata.blockNumber && client.getContractEvents) {
    const blockNum = BigInt(metadata.blockNumber);
    try {
      if (metadata.blockHash && client.getBlock) {
        const block = await client.getBlock({ blockNumber: blockNum });
        if (
          !block?.hash ||
          block.hash.toLowerCase() !== metadata.blockHash.toLowerCase()
        ) {
          return { valid: false, verified: true, reason: "reorg_detected" };
        }
      }

      const logs = await client.getContractEvents({
        address: identity.contractAddress,
        abi: SCANNER_ACTIVATED_ABI,
        eventName: "ScannerActivated",
        args: {
          matchId: identity.matchId,
          player: identity.playerAddress,
        },
        fromBlock: blockNum,
        toBlock: blockNum,
      });

      const matched = logs
        .map((log) =>
          decodeScannerActivatedFromLog(log, identity, metadata.source)
        )
        .find((entry) => entry !== null);

      if (!matched || matched.turn !== metadata.turn) {
        return {
          valid: false,
          verified: true,
          reason: "event_not_found_in_block",
        };
      }

      if (
        metadata.blockHash &&
        matched.blockHash &&
        matched.blockHash !== metadata.blockHash
      ) {
        return { valid: false, verified: true, reason: "reorg_detected" };
      }

      return {
        valid: true,
        verified: true,
        metadata: matched,
        updated: matched.txHash !== metadata.txHash,
      };
    } catch (err) {
      if (classifyRpcError(err) === "transient") {
        return { valid: true, verified: false, metadata };
      }
      return {
        valid: false,
        verified: true,
        reason: "event_not_found_in_block",
      };
    }
  }

  return { valid: true, verified: false, metadata };
}

export async function recoverScannerMetadataFromTxHash(
  client: Pick<ScannerRecoveryClient, "getTransactionReceipt">,
  identity: ScannerIdentity,
  txHash: string,
  options?: {
    storage?: StorageLike | null;
    maxRetries?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
  }
): Promise<ScannerRecoveryResult> {
  const trimmed = txHash.trim();
  if (!isNormalizedHexHash(trimmed)) {
    return {
      status: "error",
      errorKind: "fatal",
      canResume: false,
      requestsUsed: 0,
      chunksScanned: 0,
      remainingBlocks: 0n,
      message: "Enter a valid 32-byte transaction hash (0x...).",
    };
  }

  if (!client.getTransactionReceipt) {
    return {
      status: "error",
      errorKind: "fatal",
      canResume: false,
      requestsUsed: 0,
      chunksScanned: 0,
      remainingBlocks: 0n,
      message: "RPC client cannot fetch transaction receipts.",
    };
  }

  let requestsUsed = 0;
  try {
    const receipt = await withBoundedRpcRetry(
      async () => {
        requestsUsed += 1;
        return client.getTransactionReceipt!({
          hash: trimmed as Hash,
        });
      },
      {
        maxRetries: options?.maxRetries ?? DEFAULT_TRANSIENT_MAX_RETRIES,
        baseDelayMs: options?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
        signal: options?.signal,
      }
    );

    if (options?.signal?.aborted) {
      return {
        status: "aborted",
        requestsUsed,
        chunksScanned: 0,
      };
    }

    const decoded = decodeScannerActivatedFromReceipt(receipt, identity);
    if (!decoded.ok) {
      return {
        status: "error",
        errorKind: "fatal",
        canResume: false,
        requestsUsed,
        chunksScanned: 0,
        remainingBlocks: 0n,
        message: decoded.message,
      };
    }

    const persisted: PersistedScannerMetadata = {
      ...decoded.metadata,
      source: "tx_hash_recovery",
      updatedAt: Date.now(),
    };
    const stored = writePersistedScannerMetadata(persisted, options?.storage);
    clearPersistedScannerRecoveryCursor(identity, options?.storage);

    return {
      status: "recovered",
      metadata: stored ?? persisted,
      requestsUsed,
      chunksScanned: 0,
      fromCache: false,
    };
  } catch (err) {
    const errorKind = classifyRpcError(err);
    if (errorKind === "aborted") {
      return {
        status: "aborted",
        requestsUsed,
        chunksScanned: 0,
      };
    }
    return {
      status: "error",
      errorKind,
      canResume: false,
      requestsUsed,
      chunksScanned: 0,
      remainingBlocks: 0n,
      message:
        err instanceof Error
          ? err.message
          : "Failed to recover scanner metadata from transaction hash.",
    };
  }
}

export async function recoverScannerMetadataBounded(
  client: ScannerRecoveryClient,
  identity: ScannerIdentity,
  options?: RecoverScannerOptions
): Promise<ScannerRecoveryResult> {
  if (options?.signal?.aborted) {
    return {
      status: "aborted",
      requestsUsed: 0,
      chunksScanned: 0,
    };
  }

  if (!options?.skipCache) {
    const cached = readPersistedScannerMetadata(identity, options?.storage);
    if (cached) {
      return {
        status: "recovered",
        metadata: cached,
        requestsUsed: 0,
        chunksScanned: 0,
        fromCache: true,
      };
    }
  }

  const dedupeMode = options?.resumeFromCursor === false ? "fresh" : "resume";
  const dedupeKey = `${buildScannerIdentityKey(identity)}:${dedupeMode}`;
  const existingInFlight = inFlightRecoveries.get(dedupeKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = runBoundedRecovery(client, identity, options).finally(() => {
    inFlightRecoveries.delete(dedupeKey);
  });

  inFlightRecoveries.set(dedupeKey, promise);
  return promise;
}

async function runBoundedRecovery(
  client: ScannerRecoveryClient,
  identity: ScannerIdentity,
  options?: RecoverScannerOptions
): Promise<ScannerRecoveryResult> {
  const signal = options?.signal;
  const storage = options?.storage;
  const maxBlocksPerRequest =
    options?.maxBlocksPerRequest && options.maxBlocksPerRequest >= 1n
      ? options.maxBlocksPerRequest
      : getConfiguredMaxLogsBlockRange();
  const maxRequests = Math.max(
    1,
    options?.maxRequests ?? DEFAULT_RECOVERY_REQUEST_BUDGET
  );
  const concurrency = Math.min(
    MAX_RECOVERY_CONCURRENCY,
    Math.max(1, options?.concurrency ?? DEFAULT_RECOVERY_CONCURRENCY)
  );
  const maxRetries = Math.max(
    0,
    options?.maxRetriesPerChunk ?? DEFAULT_TRANSIENT_MAX_RETRIES
  );
  const baseDelayMs = Math.max(
    0,
    options?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  );

  let passRequestsUsed = 0;
  let chunksScanned = 0;

  const hasBudget = () => passRequestsUsed < maxRequests;
  const consumeBudget = (): boolean => {
    if (passRequestsUsed >= maxRequests) {
      return false;
    }
    passRequestsUsed += 1;
    return true;
  };

  if (options?.knownTxHash && client.getTransactionReceipt) {
    let txLookupAttempts = 0;
    const byTx = await recoverScannerMetadataFromTxHash(
      {
        getTransactionReceipt: async (params) => {
          if (!consumeBudget()) {
            throw new Error("RPC request budget exhausted.");
          }
          txLookupAttempts += 1;
          return client.getTransactionReceipt!(params);
        },
      },
      identity,
      options.knownTxHash,
      {
        storage,
        maxRetries: hasBudget() ? maxRetries : 0,
        baseDelayMs,
        signal,
      }
    );
    if (byTx.status === "recovered" || byTx.status === "aborted") {
      return {
        ...byTx,
        requestsUsed: passRequestsUsed,
      };
    }
    // If budget ran out right on knownTxHash, return unavailable with 0 remaining blocks unknown
    if (!hasBudget() && txLookupAttempts > 0) {
      return {
        status: "unavailable",
        canResume: false,
        requestsUsed: passRequestsUsed,
        chunksScanned,
        remainingBlocks: 0n,
        message: `Scanner event recovery exhausted the ${maxRequests}-request RPC budget.`,
      };
    }
  }

  if (signal?.aborted) {
    return { status: "aborted", requestsUsed: passRequestsUsed, chunksScanned };
  }

  if (!hasBudget()) {
    return {
      status: "unavailable",
      canResume: false,
      requestsUsed: passRequestsUsed,
      chunksScanned,
      remainingBlocks: 0n,
      message: `Scanner event recovery exhausted the ${maxRequests}-request RPC budget.`,
    };
  }

  let latestBlock: bigint;
  try {
    latestBlock = await withBoundedRpcRetry(
      () => {
        if (!consumeBudget()) {
          throw new Error("RPC request budget exhausted.");
        }
        return client.getBlockNumber();
      },
      {
        maxRetries,
        baseDelayMs,
        signal,
        canAttempt: hasBudget,
      }
    );
  } catch (err) {
    const errorKind = classifyRpcError(err);
    if (errorKind === "aborted") {
      return { status: "aborted", requestsUsed: passRequestsUsed, chunksScanned };
    }
    return {
      status: "error",
      errorKind,
      canResume: false,
      requestsUsed: passRequestsUsed,
      chunksScanned,
      remainingBlocks: 0n,
      message:
        err instanceof Error
          ? err.message
          : "Failed to resolve latest block number for scanner recovery.",
    };
  }

  const deploymentLowerBound =
    options?.deploymentBlock ??
    getDeploymentLowerBoundBlock(identity.chainId, identity.contractAddress);

  const fallbackLowerBound =
    latestBlock > DEFAULT_FALLBACK_LOOKBACK_BLOCKS
      ? latestBlock - DEFAULT_FALLBACK_LOOKBACK_BLOCKS
      : 0n;

  let hardLowerBound = deploymentLowerBound ?? fallbackLowerBound;
  if (hardLowerBound < 0n) {
    hardLowerBound = 0n;
  }
  if (hardLowerBound > latestBlock) {
    hardLowerBound = latestBlock;
  }

  let lowerBoundBlock = hardLowerBound;
  let softForwardHintBlock: bigint | null = null;

  if (options?.matchAnchorBlock !== undefined && options.matchAnchorBlock !== null) {
    const clampedOptionAnchor =
      options.matchAnchorBlock > latestBlock
        ? latestBlock
        : options.matchAnchorBlock < 0n
          ? 0n
          : options.matchAnchorBlock;
    lowerBoundBlock =
      clampedOptionAnchor > hardLowerBound ? clampedOptionAnchor : hardLowerBound;
  } else {
    const anchorIdentity: MatchAnchorIdentity = {
      chainId: identity.chainId,
      contractAddress: identity.contractAddress,
      matchId: identity.matchId,
    };
    const persistedAnchor = readPersistedMatchAnchor(anchorIdentity, storage);
    if (persistedAnchor) {
      const anchorBlock = BigInt(persistedAnchor.createdBlockNumber);
      if (anchorBlock > latestBlock) {
        // Rewound chain or future block anchor: discard invalid anchor.
        clearPersistedMatchAnchor(anchorIdentity, storage);
      } else if (persistedAnchor.createdBlockHash && client.getBlock && hasBudget()) {
        try {
          consumeBudget();
          const block = await client.getBlock({ blockNumber: anchorBlock });
          if (
            block?.hash &&
            block.hash.toLowerCase() ===
              persistedAnchor.createdBlockHash.toLowerCase()
          ) {
            if (anchorBlock > lowerBoundBlock) {
              lowerBoundBlock = anchorBlock;
            }
          } else {
            // Canonical block hash mismatch -> tampered or reorged anchor.
            clearPersistedMatchAnchor(anchorIdentity, storage);
          }
        } catch {
          // Unverified anchor due to RPC error: treat only as soft optimization hint,
          // never as a hard lower bound that could exclude earlier events.
          if (anchorBlock > lowerBoundBlock) {
            softForwardHintBlock = anchorBlock;
          }
        }
      } else if (anchorBlock > lowerBoundBlock) {
        // Anchor lacks verifiable blockHash or client lacks getBlock:
        // treat only as soft optimization hint, keeping hardLowerBound intact.
        softForwardHintBlock = anchorBlock;
      }
    }
  }

  const existingCursor =
    options?.resumeFromCursor !== false
      ? readPersistedScannerRecoveryCursor(identity, storage)
      : null;

  let nextBackwardToBlock: bigint | null = latestBlock;
  let nextForwardFromBlock: bigint | null = null;
  let forwardStopBlock: bigint | null = null;
  let highestScannedBlock = latestBlock;

  if (
    existingCursor &&
    BigInt(existingCursor.highestScannedBlock) > latestBlock
  ) {
    // Chain rewound below previously scanned block: discard stale cursor.
    clearPersistedScannerRecoveryCursor(identity, storage);
  } else if (
    existingCursor &&
    BigInt(existingCursor.lowerBoundBlock) === lowerBoundBlock
  ) {
    chunksScanned = existingCursor.chunksScanned;
    highestScannedBlock = BigInt(existingCursor.highestScannedBlock);
    nextBackwardToBlock = existingCursor.nextBackwardToBlock
      ? BigInt(existingCursor.nextBackwardToBlock)
      : null;
    if (nextBackwardToBlock !== null && nextBackwardToBlock > latestBlock) {
      nextBackwardToBlock = latestBlock;
    }
    nextForwardFromBlock = existingCursor.nextForwardFromBlock
      ? BigInt(existingCursor.nextForwardFromBlock)
      : null;
    forwardStopBlock = existingCursor.forwardStopBlock
      ? BigInt(existingCursor.forwardStopBlock)
      : null;

    if (latestBlock > highestScannedBlock) {
      nextForwardFromBlock = highestScannedBlock + 1n;
      forwardStopBlock = latestBlock;
      highestScannedBlock = latestBlock;
    }
  } else if (softForwardHintBlock !== null) {
    nextForwardFromBlock = softForwardHintBlock;
    forwardStopBlock = latestBlock;
  } else if (
    options?.matchAnchorBlock === undefined &&
    options?.currentTurn === 1 &&
    options?.turnDeadline &&
    latestBlock - lowerBoundBlock > BigInt(maxRequests) * maxBlocksPerRequest
  ) {
    const estimatedStart = await estimateTurn1StartBlock(
      client,
      lowerBoundBlock,
      latestBlock,
      options.turnDeadline,
      consumeBudget,
      signal
    );
    if (estimatedStart !== null && estimatedStart > lowerBoundBlock) {
      nextForwardFromBlock = estimatedStart;
      forwardStopBlock = latestBlock;
    }
  }

  const computeRemainingBlocks = (): bigint => {
    let remaining = 0n;
    if (nextBackwardToBlock !== null && nextBackwardToBlock >= lowerBoundBlock) {
      remaining += nextBackwardToBlock - lowerBoundBlock + 1n;
    }
    if (
      nextForwardFromBlock !== null &&
      forwardStopBlock !== null &&
      nextForwardFromBlock <= forwardStopBlock
    ) {
      remaining += forwardStopBlock - nextForwardFromBlock + 1n;
    }
    return remaining;
  };

  const persistCursorState = () => {
    if (signal?.aborted) {
      return;
    }
    writePersistedScannerRecoveryCursor(
      {
        version: SCANNER_RECOVERY_CURSOR_SCHEMA_VERSION,
        chainId: identity.chainId,
        contractAddress: identity.contractAddress.toLowerCase() as `0x${string}`,
        matchId: identity.matchId.toString(),
        playerAddress: identity.playerAddress.toLowerCase() as `0x${string}`,
        lowerBoundBlock: lowerBoundBlock.toString(),
        highestScannedBlock: highestScannedBlock.toString(),
        nextBackwardToBlock:
          nextBackwardToBlock !== null ? nextBackwardToBlock.toString() : null,
        nextForwardFromBlock:
          nextForwardFromBlock !== null ? nextForwardFromBlock.toString() : null,
        forwardStopBlock:
          forwardStopBlock !== null ? forwardStopBlock.toString() : null,
        chunksScanned,
        updatedAt: Date.now(),
      },
      storage
    );
  };

  let preferForwardNext = nextForwardFromBlock !== null;

  const takeNextChunk = (): { fromBlock: bigint; toBlock: bigint } | null => {
    const canForward =
      nextForwardFromBlock !== null &&
      forwardStopBlock !== null &&
      nextForwardFromBlock <= forwardStopBlock;
    const canBackward =
      nextBackwardToBlock !== null && nextBackwardToBlock >= lowerBoundBlock;

    if (!canForward && !canBackward) {
      return null;
    }

    const useForward = (preferForwardNext && canForward) || !canBackward;
    preferForwardNext = !preferForwardNext;

    if (useForward && nextForwardFromBlock !== null && forwardStopBlock !== null) {
      const effectiveStop =
        nextBackwardToBlock !== null && nextBackwardToBlock < forwardStopBlock
          ? nextBackwardToBlock
          : forwardStopBlock;
      if (nextForwardFromBlock > effectiveStop) {
        nextForwardFromBlock = null;
        forwardStopBlock = null;
        return takeNextChunk();
      }
      const chunk = buildInclusiveChunkForward(
        nextForwardFromBlock,
        effectiveStop,
        maxBlocksPerRequest
      );
      nextForwardFromBlock =
        chunk.toBlock < effectiveStop ? chunk.toBlock + 1n : null;
      if (nextForwardFromBlock === null) {
        forwardStopBlock = null;
      }
      return chunk;
    }

    if (nextBackwardToBlock !== null) {
      const chunk = buildInclusiveChunkBackward(
        nextBackwardToBlock,
        lowerBoundBlock,
        maxBlocksPerRequest
      );
      nextBackwardToBlock =
        chunk.fromBlock > lowerBoundBlock ? chunk.fromBlock - 1n : null;
      if (
        nextForwardFromBlock !== null &&
        forwardStopBlock !== null &&
        chunk.fromBlock <= forwardStopBlock
      ) {
        if (chunk.fromBlock <= nextForwardFromBlock) {
          nextForwardFromBlock = null;
          forwardStopBlock = null;
        } else {
          forwardStopBlock = chunk.fromBlock - 1n;
        }
      }
      return chunk;
    }

    return null;
  };

  class BudgetExhaustedError extends Error {
    constructor() {
      super("RPC request budget exhausted.");
    }
  }

  while (hasBudget()) {
    if (signal?.aborted) {
      return { status: "aborted", requestsUsed: passRequestsUsed, chunksScanned };
    }

    const batchChunks: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
    const remainingBudget = maxRequests - passRequestsUsed;
    const targetBatchSize = Math.min(concurrency, remainingBudget);

    for (let i = 0; i < targetBatchSize; i++) {
      const next = takeNextChunk();
      if (!next) {
        break;
      }
      if (next.toBlock - next.fromBlock + 1n > maxBlocksPerRequest) {
        throw new Error(
          `Chunk [${next.fromBlock}, ${next.toBlock}] violates max inclusive range ${maxBlocksPerRequest}.`
        );
      }
      batchChunks.push(next);
    }

    if (batchChunks.length === 0) {
      break;
    }

    // Track cursor rollback in case budget runs out mid-batch on a transient retry
    const uncompletedChunks: Array<{ fromBlock: bigint; toBlock: bigint }> = [];

    try {
      const batchResults = await Promise.all(
        batchChunks.map(async (chunk) => {
          try {
            const logs = await withBoundedRpcRetry(
              async () => {
                if (!consumeBudget()) {
                  throw new BudgetExhaustedError();
                }
                return client.getContractEvents({
                  address: identity.contractAddress,
                  abi: SCANNER_ACTIVATED_ABI,
                  eventName: "ScannerActivated",
                  args: {
                    matchId: identity.matchId,
                    player: identity.playerAddress,
                  },
                  fromBlock: chunk.fromBlock,
                  toBlock: chunk.toBlock,
                });
              },
              { maxRetries, baseDelayMs, signal, canAttempt: hasBudget }
            );
            return { chunk, logs };
          } catch (chunkErr) {
            uncompletedChunks.push(chunk);
            throw chunkErr;
          }
        })
      );

      if (signal?.aborted) {
        return { status: "aborted", requestsUsed: passRequestsUsed, chunksScanned };
      }

      chunksScanned += batchChunks.length;

      let matchedMetadata: PersistedScannerMetadata | null = null;
      for (const result of batchResults) {
        for (let i = result.logs.length - 1; i >= 0; i--) {
          const decoded = decodeScannerActivatedFromLog(
            result.logs[i],
            identity,
            "historical_logs"
          );
          if (decoded) {
            matchedMetadata = decoded;
            break;
          }
        }
        if (matchedMetadata) {
          break;
        }
      }

      const lastChunk = batchChunks[batchChunks.length - 1];
      options?.onProgress?.({
        chunksScanned,
        requestsUsed: passRequestsUsed,
        remainingBlocks: computeRemainingBlocks(),
        currentFromBlock: lastChunk?.fromBlock,
        currentToBlock: lastChunk?.toBlock,
      });

      if (matchedMetadata) {
        const stored = writePersistedScannerMetadata(matchedMetadata, storage);
        clearPersistedScannerRecoveryCursor(identity, storage);
        return {
          status: "recovered",
          metadata: stored ?? matchedMetadata,
          requestsUsed: passRequestsUsed,
          chunksScanned,
          fromCache: false,
        };
      }
    } catch (err) {
      // Re-enqueue uncompleted chunk if it wasn't scanned so cursor never skips blocks
      for (const missed of uncompletedChunks) {
        if (
          nextBackwardToBlock === null ||
          missed.toBlock > nextBackwardToBlock
        ) {
          nextBackwardToBlock = missed.toBlock;
        }
      }

      if (err instanceof BudgetExhaustedError) {
        break;
      }

      const errorKind = classifyRpcError(err);
      if (errorKind === "aborted") {
        return { status: "aborted", requestsUsed: passRequestsUsed, chunksScanned };
      }

      const remainingBlocks = computeRemainingBlocks();
      const canResume =
        errorKind !== "deterministic_invalid_range" && remainingBlocks > 0n;
      if (canResume) {
        persistCursorState();
      }

      return {
        status: "error",
        errorKind,
        canResume,
        requestsUsed: passRequestsUsed,
        chunksScanned,
        remainingBlocks,
        message:
          err instanceof Error
            ? err.message
            : "Bounded historical scanner recovery failed.",
      };
    }
  }

  const remainingBlocks = computeRemainingBlocks();
  const canResume = remainingBlocks > 0n;
  if (canResume) {
    persistCursorState();
  } else {
    clearPersistedScannerRecoveryCursor(identity, storage);
  }

  return {
    status: "unavailable",
    canResume,
    requestsUsed: passRequestsUsed,
    chunksScanned,
    remainingBlocks,
    message: canResume
      ? `Scanner event not found within the bounded ${maxRequests}-request (${maxBlocksPerRequest}-block/req) recovery pass (${remainingBlocks.toString()} earlier blocks remain).`
      : "Scanner event could not be located within the searched block range.",
  };
}

export async function pollVaultHeistEventsStep(params: {
  client: Pick<ScannerRecoveryClient, "getBlockNumber" | "getContractEvents">;
  address: `0x${string}`;
  abi: Abi;
  lastBlock: bigint | null;
  maxBlocksPerRequest?: bigint;
  maxCatchupChunks?: number;
  signal?: AbortSignal;
}): Promise<WatcherPollStepResult> {
  const {
    client,
    address,
    abi,
    lastBlock,
    maxBlocksPerRequest: configuredMaxBlocks,
    maxCatchupChunks: configuredMaxChunks,
    signal,
  } = params;

  const maxBlocksPerRequest =
    configuredMaxBlocks && configuredMaxBlocks >= 1n
      ? configuredMaxBlocks
      : getConfiguredMaxLogsBlockRange();
  const maxCatchupChunks = Math.max(
    1,
    configuredMaxChunks ?? MAX_WATCHER_CATCHUP_CHUNKS
  );

  let requestsUsed = 0;

  try {
    if (signal?.aborted) {
      return {
        nextLastBlock: lastBlock,
        logs: [],
        gapTooLarge: false,
        reorgDetected: false,
        requestsUsed,
      };
    }

    requestsUsed += 1;
    const currentBlock = await client.getBlockNumber();

    if (signal?.aborted) {
      return {
        nextLastBlock: lastBlock,
        logs: [],
        gapTooLarge: false,
        reorgDetected: false,
        requestsUsed,
      };
    }

    if (lastBlock === null) {
      return {
        nextLastBlock: currentBlock,
        logs: [],
        gapTooLarge: false,
        reorgDetected: false,
        requestsUsed,
      };
    }

    if (currentBlock < lastBlock) {
      return {
        nextLastBlock: currentBlock,
        logs: [],
        gapTooLarge: true,
        reorgDetected: true,
        requestsUsed,
      };
    }

    if (currentBlock === lastBlock) {
      return {
        nextLastBlock: currentBlock,
        logs: [],
        gapTooLarge: false,
        reorgDetected: false,
        requestsUsed,
      };
    }

    const gap = currentBlock - lastBlock;
    const maxCatchupBlocks = BigInt(maxCatchupChunks) * maxBlocksPerRequest;

    if (gap > maxCatchupBlocks) {
      const chunk = buildInclusiveChunkBackward(
        currentBlock,
        0n,
        maxBlocksPerRequest
      );
      requestsUsed += 1;
      const logs = await client.getContractEvents({
        address,
        abi,
        fromBlock: chunk.fromBlock,
        toBlock: chunk.toBlock,
      });
      const reorgDetected = logs.some((log) => log.removed === true);
      return {
        nextLastBlock: currentBlock,
        logs,
        gapTooLarge: true,
        reorgDetected,
        requestsUsed,
      };
    }

    const collected: Log[] = [];
    let cursor = lastBlock + 1n;
    let reorgDetected = false;

    while (cursor <= currentBlock) {
      if (signal?.aborted) {
        return {
          nextLastBlock: cursor - 1n,
          logs: collected,
          gapTooLarge: false,
          reorgDetected,
          requestsUsed,
        };
      }
      const chunk = buildInclusiveChunkForward(
        cursor,
        currentBlock,
        maxBlocksPerRequest
      );
      requestsUsed += 1;
      const chunkLogs = await client.getContractEvents({
        address,
        abi,
        fromBlock: chunk.fromBlock,
        toBlock: chunk.toBlock,
      });
      for (const log of chunkLogs) {
        if (log.removed === true) {
          reorgDetected = true;
        }
        collected.push(log);
      }
      cursor = chunk.toBlock + 1n;
    }

    return {
      nextLastBlock: currentBlock,
      logs: collected,
      gapTooLarge: false,
      reorgDetected,
      requestsUsed,
    };
  } catch (error) {
    return {
      nextLastBlock: lastBlock,
      logs: [],
      gapTooLarge: false,
      reorgDetected: false,
      requestsUsed,
      error,
    };
  }
}

export async function resolveScannedMysteryHandle(params: {
  client: Pick<ScannerRecoveryClient, "readContract"> | null | undefined;
  contractAddress: `0x${string}`;
  matchId: bigint;
  confirmedTurn: number;
  currentTurnVaults?: TurnVaultRef | null;
  fallbackTurnVaults?: TurnVaultRef | null;
}): Promise<Hex | null> {
  const {
    client,
    contractAddress,
    matchId,
    confirmedTurn,
    currentTurnVaults,
    fallbackTurnVaults,
  } = params;

  if (!isValidTurn(confirmedTurn)) {
    return null;
  }

  if (currentTurnVaults && currentTurnVaults.turn === confirmedTurn) {
    return currentTurnVaults.mysteryVaultHandle;
  }

  if (fallbackTurnVaults && fallbackTurnVaults.turn === confirmedTurn) {
    return fallbackTurnVaults.mysteryVaultHandle;
  }

  if (!client?.readContract) {
    return null;
  }

  const tv = await client.readContract({
    address: contractAddress,
    abi: GET_TURN_VAULTS_ABI,
    functionName: "getTurnVaults",
    args: [matchId, confirmedTurn],
  });
  return tv[1];
}
