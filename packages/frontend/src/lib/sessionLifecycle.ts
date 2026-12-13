import { isAddress, zeroAddress, type Hash, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";

export const LEGACY_SESSION_PK_V1_PREFIX = "vault-heist:session-pk:v1:";
export const LEGACY_SESSION_MODE_V1_PREFIX = "vault-heist:session-mode:v1:";

export const SESSION_PK_STORAGE_PREFIX = "vault-heist:session-pk:v2:";
export const SESSION_MODE_STORAGE_PREFIX = "vault-heist:session-mode:v2:";
export const SESSION_JOURNAL_STORAGE_PREFIX = "vault-heist:session-journal:v2:";
export const SESSION_RETIRED_STORAGE_PREFIX = "vault-heist:session-retired:v2:";

const SESSION_LOCK_PREFIX = "vault-heist:session-lock:";
export const MAX_RETIRED_SESSION_KEYS = 20;
const PRIVATE_KEY_REGEX = /^0x[0-9a-fA-F]{64}$/;

export type EvmAddress = `0x${string}`;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type SessionOperationKind =
  | "init"
  | "migrate"
  | "fund"
  | "write"
  | "authorize_match"
  | "revoke"
  | "sweep"
  | "rotate"
  | "journal";

export type DelegationStatus =
  | "none"
  | "local_authorized"
  | "other_authorized"
  | "unknown";

export type PendingSessionOperationStatus =
  | "awaiting_signature"
  | "submitted"
  | "not_found"
  | "unknown";

export interface PendingSessionOperation {
  operationId: string;
  kind: "fund" | "revoke" | "sweep" | "rotate" | "authorize_match";
  chainId: number;
  ownerAddress: EvmAddress;
  sessionAddress: EvmAddress;
  status: PendingSessionOperationStatus;
  txHash?: Hash;
  replacementHash?: Hash;
  replacementReason?: "replaced" | "repriced" | "cancelled";
  lastError?: string;
  lastCheckedAt?: number;
  acknowledgedAt?: number;
  startedAt: number;
  updatedAt: number;
}

export interface RetiredSessionKeyEntry {
  privateKey: Hex;
  address: EvmAddress;
  chainId: number;
  ownerAddress: EvmAddress;
  retiredAt: number;
  reason: "rotated" | "legacy_preserved";
}

export interface RetiredSessionKeySummary {
  address: EvmAddress;
  chainId: number;
  ownerAddress: EvmAddress;
  retiredAt: number;
  reason: "rotated" | "legacy_preserved";
  balance: bigint | null;
}

export interface WebLocksLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown | null) => Promise<T>
  ): Promise<T>;
}

export interface SessionSyncEvent {
  chainId: number;
  walletAddress: EvmAddress;
  reason: string;
  sessionAddress?: EvmAddress | null;
  sourceId?: string;
}

export class SessionLockContentionError extends Error {
  constructor(operation: SessionOperationKind, detail?: string) {
    super(
      detail ??
        `Session operation "${operation}" is blocked while another tab or action is modifying this session wallet.`
    );
    this.name = "SessionLockContentionError";
  }
}

export class SessionCrossTabUnavailableError extends Error {
  constructor(operation: SessionOperationKind) {
    super(
      `Cannot perform "${operation}" safely because cross-tab Web Locks coordination requires a compatible browser and secure (HTTPS/localhost) context.`
    );
    this.name = "SessionCrossTabUnavailableError";
  }
}

function allowWithoutWebLocks(operation: SessionOperationKind): boolean {
  // Emergency main-wallet on-chain revocation is allowed even without Web Locks;
  // all ephemeral session wallet generation, migration, funding, writes, sweep, rotation, and journal mutations fail closed.
  return operation === "revoke";
}

function getDefaultWebLocks(): WebLocksLike | null {
  if (typeof navigator === "undefined") {
    return null;
  }
  const locks = (navigator as unknown as { locks?: WebLocksLike }).locks;
  if (!locks || typeof locks.request !== "function") {
    return null;
  }
  return locks;
}

export function isWebLocksAvailable(locks?: WebLocksLike | null): boolean {
  if (locks !== undefined) {
    return Boolean(locks && typeof locks.request === "function");
  }
  return getDefaultWebLocks() !== null;
}

export class SessionCoordinator {
  private readonly activeTabLocks = new Map<string, SessionOperationKind>();
  private readonly activeTabWaiters = new Map<string, Promise<unknown>>();
  private readonly subscribers = new Map<
    symbol,
    { listener: (event: SessionSyncEvent) => void; ignoreSourceId?: string }
  >();
  private readonly customLocks?: WebLocksLike | null;

  constructor(options?: { locks?: WebLocksLike | null }) {
    this.customLocks = options?.locks;
  }

  hasCrossTabLocks(): boolean {
    const locks =
      this.customLocks !== undefined ? this.customLocks : getDefaultWebLocks();
    return Boolean(locks && typeof locks.request === "function");
  }

  private getLockScopeKey(chainId: number, walletAddress: EvmAddress): string {
    return `${SESSION_LOCK_PREFIX}${chainId}:${walletAddress.toLowerCase()}`;
  }

  isBusy(chainId: number, walletAddress: EvmAddress): boolean {
    return this.activeTabLocks.has(this.getLockScopeKey(chainId, walletAddress));
  }

  current(chainId: number, walletAddress: EvmAddress): SessionOperationKind | null {
    return (
      this.activeTabLocks.get(this.getLockScopeKey(chainId, walletAddress)) ??
      null
    );
  }

  subscribeSessionSync(
    listener: (event: SessionSyncEvent) => void,
    options?: { ignoreSourceId?: string }
  ): () => void {
    const token = Symbol();
    this.subscribers.set(token, {
      listener,
      ignoreSourceId: options?.ignoreSourceId,
    });
    return () => {
      this.subscribers.delete(token);
    };
  }

  emitSessionSync(event: SessionSyncEvent): void {
    for (const sub of this.subscribers.values()) {
      if (
        sub.ignoreSourceId &&
        event.sourceId &&
        sub.ignoreSourceId === event.sourceId
      ) {
        continue;
      }
      try {
        sub.listener(event);
      } catch {
        // Isolate subscriber errors from mutation callers
      }
    }
  }

  async runExclusive<T>(
    scope: { chainId: number; walletAddress: EvmAddress },
    operation: SessionOperationKind,
    fn: () => Promise<T>,
    options?: { waitIfLocked?: boolean }
  ): Promise<T> {
    const scopeKey = this.getLockScopeKey(scope.chainId, scope.walletAddress);
    const waitIfLocked = options?.waitIfLocked ?? false;

    while (this.activeTabLocks.has(scopeKey)) {
      const active = this.activeTabLocks.get(scopeKey);
      if (!waitIfLocked) {
        throw new SessionLockContentionError(
          operation,
          `Session operation "${operation}" blocked while "${active}" is in progress.`
        );
      }
      const inFlight = this.activeTabWaiters.get(scopeKey);
      if (inFlight) {
        await inFlight.catch(() => undefined);
      } else {
        break;
      }
    }

    const locks =
      this.customLocks !== undefined ? this.customLocks : getDefaultWebLocks();

    if (!locks && !allowWithoutWebLocks(operation)) {
      throw new SessionCrossTabUnavailableError(operation);
    }

    this.activeTabLocks.set(scopeKey, operation);
    const runPromise = (async () => {
      if (!locks) {
        return await fn();
      }

      return await locks.request(
        scopeKey,
        { ifAvailable: !waitIfLocked },
        async (lock) => {
          if (!lock) {
            throw new SessionLockContentionError(operation);
          }
          return await fn();
        }
      );
    })();

    const settledWaiter = runPromise.then(
      () => undefined,
      () => undefined
    );
    this.activeTabWaiters.set(scopeKey, settledWaiter);

    try {
      return await runPromise;
    } finally {
      if (this.activeTabWaiters.get(scopeKey) === settledWaiter) {
        this.activeTabWaiters.delete(scopeKey);
      }
      this.activeTabLocks.delete(scopeKey);
    }
  }
}

export const defaultSessionCoordinator = new SessionCoordinator();

export class SessionOperationLock {
  private readonly coordinator = new SessionCoordinator({ locks: null });
  private readonly scope = {
    chainId: 1,
    walletAddress: zeroAddress as EvmAddress,
  };

  isBusy(): boolean {
    return this.coordinator.isBusy(this.scope.chainId, this.scope.walletAddress);
  }

  current(): SessionOperationKind | null {
    return this.coordinator.current(this.scope.chainId, this.scope.walletAddress);
  }

  async runExclusive<T>(
    operation: SessionOperationKind,
    fn: () => Promise<T>
  ): Promise<T> {
    return this.coordinator.runExclusive(this.scope, operation, fn);
  }
}

export function getLegacySessionPkStorageKey(walletAddress: EvmAddress): string {
  return `${LEGACY_SESSION_PK_V1_PREFIX}${walletAddress.toLowerCase()}`;
}

export function getLegacySessionModeStorageKey(walletAddress: EvmAddress): string {
  return `${LEGACY_SESSION_MODE_V1_PREFIX}${walletAddress.toLowerCase()}`;
}

export function getSessionPkStorageKey(
  chainId: number,
  walletAddress: EvmAddress
): string {
  return `${SESSION_PK_STORAGE_PREFIX}${chainId}:${walletAddress.toLowerCase()}`;
}

export function getSessionModeStorageKey(
  chainId: number,
  walletAddress: EvmAddress
): string {
  return `${SESSION_MODE_STORAGE_PREFIX}${chainId}:${walletAddress.toLowerCase()}`;
}

export function getSessionJournalStorageKey(
  chainId: number,
  walletAddress: EvmAddress
): string {
  return `${SESSION_JOURNAL_STORAGE_PREFIX}${chainId}:${walletAddress.toLowerCase()}`;
}

export function getSessionRetiredStorageKey(
  chainId: number,
  walletAddress: EvmAddress
): string {
  return `${SESSION_RETIRED_STORAGE_PREFIX}${chainId}:${walletAddress.toLowerCase()}`;
}

export function readStoredSessionPrivateKey(
  chainId: number,
  walletAddress: EvmAddress,
  storage?: StorageLike | null
): Hex | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(getSessionPkStorageKey(chainId, walletAddress));
    if (raw && PRIVATE_KEY_REGEX.test(raw)) {
      return raw as Hex;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeStoredSessionPrivateKey(
  chainId: number,
  walletAddress: EvmAddress,
  privateKey: Hex,
  storage?: StorageLike | null
): boolean {
  if (!storage || !PRIVATE_KEY_REGEX.test(privateKey)) {
    return false;
  }
  const key = getSessionPkStorageKey(chainId, walletAddress);
  try {
    storage.setItem(key, privateKey);
    const readBack = storage.getItem(key);
    return readBack === privateKey;
  } catch {
    return false;
  }
}

export function readStoredSessionMode(
  chainId: number,
  walletAddress: EvmAddress,
  storage?: StorageLike | null
): boolean | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(getSessionModeStorageKey(chainId, walletAddress));
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

export function writeStoredSessionMode(
  chainId: number,
  walletAddress: EvmAddress,
  enabled: boolean,
  storage?: StorageLike | null
): boolean {
  if (!storage) return false;
  const key = getSessionModeStorageKey(chainId, walletAddress);
  try {
    const val = String(enabled);
    storage.setItem(key, val);
    return storage.getItem(key) === val;
  } catch {
    return false;
  }
}

export interface LegacyMigrationResult {
  privateKey: Hex | null;
  migrated: boolean;
  error: string | null;
}

/**
 * Migrates legacy v1 session keys into chain-scoped v2 storage without overwriting
 * any existing v2 key and without deleting v1 key material (so multi-chain legacy
 * balances across Sepolia and Hardhat are never stranded).
 */
export function migrateLegacySessionStorage({
  chainId,
  walletAddress,
  storage,
}: {
  chainId: number;
  walletAddress: EvmAddress;
  storage?: StorageLike | null;
}): LegacyMigrationResult {
  if (!storage) {
    return { privateKey: null, migrated: false, error: null };
  }

  const existingV2 = readStoredSessionPrivateKey(chainId, walletAddress, storage);
  if (existingV2) {
    return { privateKey: existingV2, migrated: false, error: null };
  }

  let legacyPk: string | null = null;
  try {
    legacyPk = storage.getItem(getLegacySessionPkStorageKey(walletAddress));
  } catch {
    return {
      privateKey: null,
      migrated: false,
      error: "Failed to read browser localStorage for legacy session key migration.",
    };
  }

  if (!legacyPk || !PRIVATE_KEY_REGEX.test(legacyPk)) {
    return { privateKey: null, migrated: false, error: null };
  }

  const persisted = writeStoredSessionPrivateKey(
    chainId,
    walletAddress,
    legacyPk as Hex,
    storage
  );
  if (!persisted) {
    return {
      privateKey: null,
      migrated: false,
      error:
        "Failed to persist migrated chain-scoped session key in browser localStorage. Legacy key preserved; zero-popup session wallet disabled.",
    };
  }

  if (readStoredSessionMode(chainId, walletAddress, storage) === null) {
    try {
      const legacyMode = storage.getItem(
        getLegacySessionModeStorageKey(walletAddress)
      );
      if (legacyMode === "true" || legacyMode === "false") {
        writeStoredSessionMode(
          chainId,
          walletAddress,
          legacyMode === "true",
          storage
        );
      }
    } catch {
      // Non-fatal; default mode fallback handles missing mode flag
    }
  }

  return {
    privateKey: legacyPk as Hex,
    migrated: true,
    error: null,
  };
}

export type SessionInitializationResult =
  | {
      ok: true;
      privateKey: Hex;
      address: EvmAddress;
      created: boolean;
      migrated: boolean;
      error: null;
    }
  | {
      ok: false;
      privateKey: null;
      address: null;
      created: false;
      migrated: false;
      error: string;
    };

export function initializeOrLoadSessionAccount({
  chainId,
  walletAddress,
  storage,
  generateKey,
}: {
  chainId: number;
  walletAddress: EvmAddress;
  storage?: StorageLike | null;
  generateKey: () => Hex;
}): SessionInitializationResult {
  if (!storage) {
    return {
      ok: false,
      privateKey: null,
      address: null,
      created: false,
      migrated: false,
      error:
        "Browser localStorage is unavailable; ephemeral session wallet disabled. Standard main-wallet signing remains available.",
    };
  }

  const migration = migrateLegacySessionStorage({
    chainId,
    walletAddress,
    storage,
  });
  if (migration.error) {
    return {
      ok: false,
      privateKey: null,
      address: null,
      created: false,
      migrated: false,
      error: migration.error,
    };
  }

  if (migration.privateKey) {
    return {
      ok: true,
      privateKey: migration.privateKey,
      address: privateKeyToAddress(migration.privateKey),
      created: false,
      migrated: migration.migrated,
      error: null,
    };
  }

  const freshKey = generateKey();
  if (!writeStoredSessionPrivateKey(chainId, walletAddress, freshKey, storage)) {
    return {
      ok: false,
      privateKey: null,
      address: null,
      created: false,
      migrated: false,
      error:
        "Browser localStorage is full or blocked; refusing to create an unpersisted session key. Standard main-wallet signing remains available.",
    };
  }

  return {
    ok: true,
    privateKey: freshKey,
    address: privateKeyToAddress(freshKey),
    created: true,
    migrated: false,
    error: null,
  };
}

export function classifyOnChainDelegation(
  onChainSessionKey: EvmAddress | null,
  localSessionAddress: EvmAddress | null,
  readOk: boolean
): DelegationStatus {
  if (!readOk || !onChainSessionKey || !isAddress(onChainSessionKey)) {
    return "unknown";
  }
  if (onChainSessionKey.toLowerCase() === zeroAddress) {
    return "none";
  }
  if (
    localSessionAddress &&
    onChainSessionKey.toLowerCase() === localSessionAddress.toLowerCase()
  ) {
    return "local_authorized";
  }
  return "other_authorized";
}

export function readPendingSessionOperations(
  chainId: number,
  walletAddress: EvmAddress,
  storage?: StorageLike | null
): PendingSessionOperation[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(
      getSessionJournalStorageKey(chainId, walletAddress)
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PendingSessionOperation =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as PendingSessionOperation).operationId === "string" &&
            typeof (item as PendingSessionOperation).kind === "string" &&
            typeof (item as PendingSessionOperation).chainId === "number" &&
            isAddress((item as PendingSessionOperation).ownerAddress) &&
            isAddress((item as PendingSessionOperation).sessionAddress) &&
            typeof (item as PendingSessionOperation).status === "string"
        )
    );
  } catch {
    return [];
  }
}

function writePendingSessionOperations(
  chainId: number,
  walletAddress: EvmAddress,
  ops: PendingSessionOperation[],
  storage?: StorageLike | null
): boolean {
  if (!storage) return false;
  const key = getSessionJournalStorageKey(chainId, walletAddress);
  try {
    if (ops.length === 0) {
      storage.removeItem(key);
      return storage.getItem(key) === null;
    }
    const serialized = JSON.stringify(ops);
    storage.setItem(key, serialized);
    return storage.getItem(key) === serialized;
  } catch {
    return false;
  }
}

export function upsertPendingSessionOperation(
  op: PendingSessionOperation,
  storage?: StorageLike | null
): boolean {
  const existing = readPendingSessionOperations(
    op.chainId,
    op.ownerAddress,
    storage
  );
  const next = existing.filter((entry) => entry.operationId !== op.operationId);
  next.push(op);
  return writePendingSessionOperations(
    op.chainId,
    op.ownerAddress,
    next,
    storage
  );
}

export function removePendingSessionOperation(
  chainId: number,
  walletAddress: EvmAddress,
  operationId: string,
  storage?: StorageLike | null
): boolean {
  const existing = readPendingSessionOperations(chainId, walletAddress, storage);
  const next = existing.filter((entry) => entry.operationId !== operationId);
  return writePendingSessionOperations(chainId, walletAddress, next, storage);
}

export function isExplicitUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const maybeErr = err as {
    code?: unknown;
    message?: unknown;
    shortMessage?: unknown;
    cause?: unknown;
  };
  if (maybeErr.code === 4001) {
    return true;
  }
  if (
    maybeErr.cause &&
    typeof maybeErr.cause === "object" &&
    (maybeErr.cause as { code?: unknown }).code === 4001
  ) {
    return true;
  }
  const combined = `${String(maybeErr.message ?? "")} ${String(
    maybeErr.shortMessage ?? ""
  )}`.toLowerCase();
  return (
    combined.includes("user rejected") ||
    combined.includes("user denied") ||
    combined.includes("rejected the request") ||
    combined.includes("action_rejected") ||
    combined.includes("user cancelled") ||
    combined.includes("user canceled")
  );
}

export type PendingTxLookupOutcome =
  | { state: "confirmed_success" }
  | { state: "confirmed_reverted" }
  | { state: "pending" }
  | {
      state: "replaced";
      reason: "replaced" | "repriced" | "cancelled";
      replacementHash?: Hash;
    }
  | { state: "not_found" }
  | { state: "rpc_error"; message: string };

export interface ReceiptWaitHooks {
  onReplaced?: (info: {
    reason: "replaced" | "repriced" | "cancelled";
    hash?: Hash;
  }) => void;
}

export interface ReceiptOutcome {
  status: "success" | "reverted" | "cancelled";
  replacementHash?: Hash;
}

function recordSendFailureInJournal(
  op: PendingSessionOperation,
  err: unknown,
  storage?: StorageLike | null
): void {
  if (!storage) {
    return;
  }
  if (isExplicitUserRejection(err)) {
    removePendingSessionOperation(
      op.chainId,
      op.ownerAddress,
      op.operationId,
      storage
    );
    return;
  }
  upsertPendingSessionOperation(
    {
      ...op,
      status: "unknown",
      lastError:
        err instanceof Error
          ? err.message
          : "Transaction submission failed with an ambiguous outcome.",
      updatedAt: Date.now(),
    },
    storage
  );
}

export async function reconcilePendingSessionOperations({
  chainId,
  walletAddress,
  storage,
  lookupTransactionStatus,
  getTransactionReceipt,
}: {
  chainId: number;
  walletAddress: EvmAddress;
  storage?: StorageLike | null;
  lookupTransactionStatus?: (hash: Hash) => Promise<PendingTxLookupOutcome>;
  getTransactionReceipt?: (
    hash: Hash
  ) => Promise<{ status: "success" | "reverted" } | null>;
}): Promise<PendingSessionOperation[]> {
  const snapshotOps = readPendingSessionOperations(
    chainId,
    walletAddress,
    storage
  );
  if (
    snapshotOps.length === 0 ||
    (!lookupTransactionStatus && !getTransactionReceipt)
  ) {
    return snapshotOps;
  }

  const lookup: (hash: Hash) => Promise<PendingTxLookupOutcome> =
    lookupTransactionStatus ??
    (async (hash) => {
      const r = await getTransactionReceipt!(hash);
      if (r?.status === "success") return { state: "confirmed_success" };
      if (r?.status === "reverted") return { state: "confirmed_reverted" };
      return { state: "pending" };
    });

  const resolvedIds = new Set<string>();
  const updatedById = new Map<string, PendingSessionOperation>();
  const snapshotById = new Map<string, PendingSessionOperation>();
  const now = Date.now();

  for (const op of snapshotOps) {
    snapshotById.set(op.operationId, op);
    if (!op.txHash) {
      continue;
    }

    let outcome: PendingTxLookupOutcome;
    try {
      outcome = await lookup(op.txHash);
    } catch (err) {
      outcome = {
        state: "rpc_error",
        message:
          err instanceof Error ? err.message : "RPC receipt lookup failed.",
      };
    }

    if (
      outcome.state === "confirmed_success" ||
      outcome.state === "confirmed_reverted" ||
      (outcome.state === "replaced" && outcome.reason === "cancelled")
    ) {
      resolvedIds.add(op.operationId);
      continue;
    }

    if (outcome.state === "replaced") {
      updatedById.set(op.operationId, {
        ...op,
        status: "submitted",
        txHash: outcome.replacementHash ?? op.txHash,
        replacementHash: outcome.replacementHash,
        replacementReason: outcome.reason,
        lastCheckedAt: now,
        lastError: undefined,
        updatedAt: now,
      });
      continue;
    }

    if (outcome.state === "pending") {
      updatedById.set(op.operationId, {
        ...op,
        status: "submitted",
        lastCheckedAt: now,
        lastError: undefined,
        updatedAt: op.updatedAt,
      });
      continue;
    }

    if (outcome.state === "not_found") {
      updatedById.set(op.operationId, {
        ...op,
        status: "not_found",
        lastCheckedAt: now,
        lastError:
          "Transaction not yet found by RPC; may still be propagating, dropped, or replaced.",
        updatedAt: now,
      });
      continue;
    }

    updatedById.set(op.operationId, {
      ...op,
      status: "unknown",
      lastCheckedAt: now,
      lastError: outcome.message,
      updatedAt: now,
    });
  }

  // Merge against live storage immediately before write so concurrent insertions/updates are never lost
  const liveOps = readPendingSessionOperations(chainId, walletAddress, storage);
  const merged: PendingSessionOperation[] = [];
  for (const liveOp of liveOps) {
    const snapOp = snapshotById.get(liveOp.operationId);
    if (!snapOp) {
      // Newly inserted during async lookup — preserve intact
      merged.push(liveOp);
      continue;
    }
    if (
      liveOp.updatedAt > snapOp.updatedAt ||
      (Boolean(liveOp.txHash) && !snapOp.txHash)
    ) {
      // Live entry advanced concurrently — do not overwrite with stale reconciliation
      merged.push(liveOp);
      continue;
    }
    if (resolvedIds.has(liveOp.operationId)) {
      continue;
    }
    const updated = updatedById.get(liveOp.operationId);
    merged.push(updated ?? liveOp);
  }

  writePendingSessionOperations(chainId, walletAddress, merged, storage);
  return merged;
}

export async function acknowledgeUnresolvedSessionOperation({
  expectedChainId,
  operationId,
  sessionAddress,
  userConfirmed,
  storage,
  getValidatedContext,
  refreshOnChainState,
  disableSessionMode,
}: {
  expectedChainId: number;
  operationId: string;
  sessionAddress: EvmAddress;
  userConfirmed: boolean;
  storage?: StorageLike | null;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  refreshOnChainState: (account: EvmAddress) => Promise<void>;
  disableSessionMode: () => void;
}): Promise<PendingSessionOperation> {
  if (!userConfirmed) {
    throw new Error(
      "Explicit operator confirmation is required before acknowledging an uncertain session operation."
    );
  }
  const initialCtx = getValidatedContext();
  if (initialCtx.chainId !== expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${expectedChainId}.`
    );
  }
  const existing = readPendingSessionOperations(
    expectedChainId,
    initialCtx.account,
    storage
  ).find((op) => op.operationId === operationId);

  if (!existing) {
    throw new Error("Target pending session operation was not found in journal.");
  }
  if (
    existing.ownerAddress.toLowerCase() !== initialCtx.account.toLowerCase() ||
    existing.chainId !== expectedChainId ||
    existing.sessionAddress.toLowerCase() !== sessionAddress.toLowerCase()
  ) {
    throw new Error(
      "Operation acknowledgment does not match the active wallet account, chain, or session key."
    );
  }

  await refreshOnChainState(initialCtx.account);

  const postCtx = getValidatedContext();
  if (
    postCtx.chainId !== expectedChainId ||
    postCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error(
      "Wallet account or chain changed during unresolved operation verification."
    );
  }

  disableSessionMode();

  const updated: PendingSessionOperation = {
    ...existing,
    acknowledgedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (storage && !upsertPendingSessionOperation(updated, storage)) {
    throw new Error(
      "Failed to record acknowledgment in local browser journal; session key preserved."
    );
  }
  return updated;
}

export type RetiredArchiveInspectResult =
  | { ok: true; entries: RetiredSessionKeyEntry[] }
  | {
      ok: false;
      reason: "storage_unavailable" | "corrupted_archive";
      error: string;
    };

export function inspectRetiredSessionKeyArchive(
  chainId: number,
  walletAddress: EvmAddress,
  storage?: StorageLike | null
): RetiredArchiveInspectResult {
  if (!storage) {
    return {
      ok: false,
      reason: "storage_unavailable",
      error: "Browser localStorage is unavailable for retired-key archive.",
    };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(getSessionRetiredStorageKey(chainId, walletAddress));
  } catch {
    return {
      ok: false,
      reason: "storage_unavailable",
      error: "Failed to read retired-key archive from browser localStorage.",
    };
  }
  if (!raw) {
    return { ok: true, entries: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      reason: "corrupted_archive",
      error:
        "Retired session key archive contains corrupted JSON. Refusing to overwrite preserved storage.",
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "corrupted_archive",
      error:
        "Retired session key archive format is invalid (expected array). Refusing to overwrite preserved storage.",
    };
  }

  for (const item of parsed) {
    const valid = Boolean(
      item &&
        typeof item === "object" &&
        typeof (item as RetiredSessionKeyEntry).privateKey === "string" &&
        PRIVATE_KEY_REGEX.test((item as RetiredSessionKeyEntry).privateKey) &&
        isAddress((item as RetiredSessionKeyEntry).address) &&
        isAddress((item as RetiredSessionKeyEntry).ownerAddress) &&
        typeof (item as RetiredSessionKeyEntry).chainId === "number" &&
        typeof (item as RetiredSessionKeyEntry).retiredAt === "number"
    );
    if (!valid) {
      return {
        ok: false,
        reason: "corrupted_archive",
        error:
          "Retired session key archive contains an invalid entry. Refusing to overwrite preserved data.",
      };
    }
  }

  return { ok: true, entries: parsed as RetiredSessionKeyEntry[] };
}

export function canArchiveRetiredSessionKey({
  chainId,
  walletAddress,
  candidateAddress,
  storage,
}: {
  chainId: number;
  walletAddress: EvmAddress;
  candidateAddress: EvmAddress;
  storage?: StorageLike | null;
}):
  | { ok: true; isDuplicate: boolean; count: number }
  | {
      ok: false;
      reason: "storage_unavailable" | "corrupted_archive" | "capacity_full";
      error: string;
    } {
  const inspected = inspectRetiredSessionKeyArchive(
    chainId,
    walletAddress,
    storage
  );
  if (!inspected.ok) {
    return inspected;
  }
  const isDuplicate = inspected.entries.some(
    (entry) => entry.address.toLowerCase() === candidateAddress.toLowerCase()
  );
  if (!isDuplicate && inspected.entries.length >= MAX_RETIRED_SESSION_KEYS) {
    return {
      ok: false,
      reason: "capacity_full",
      error: `Retired session key archive reached capacity (${MAX_RETIRED_SESSION_KEYS}/${MAX_RETIRED_SESSION_KEYS}). Sweep existing retired wallets before rotating so older keys are never evicted.`,
    };
  }
  return {
    ok: true,
    isDuplicate,
    count: inspected.entries.length,
  };
}

export function readRetiredSessionKeys(
  chainId: number,
  walletAddress: EvmAddress,
  storage?: StorageLike | null
): RetiredSessionKeyEntry[] {
  const inspected = inspectRetiredSessionKeyArchive(
    chainId,
    walletAddress,
    storage
  );
  return inspected.ok ? inspected.entries : [];
}

function writeRetiredSessionKeys(
  chainId: number,
  walletAddress: EvmAddress,
  entries: RetiredSessionKeyEntry[],
  storage?: StorageLike | null
): boolean {
  if (!storage) return false;
  const key = getSessionRetiredStorageKey(chainId, walletAddress);
  try {
    if (entries.length === 0) {
      storage.removeItem(key);
      return storage.getItem(key) === null;
    }
    const serialized = JSON.stringify(entries);
    storage.setItem(key, serialized);
    return storage.getItem(key) === serialized;
  } catch {
    return false;
  }
}

export function archiveRetiredSessionKey(
  entry: RetiredSessionKeyEntry,
  storage?: StorageLike | null
): boolean {
  if (!storage || !PRIVATE_KEY_REGEX.test(entry.privateKey)) {
    return false;
  }
  const inspected = inspectRetiredSessionKeyArchive(
    entry.chainId,
    entry.ownerAddress,
    storage
  );
  if (!inspected.ok) {
    return false;
  }

  const filtered = inspected.entries.filter(
    (item) => item.address.toLowerCase() !== entry.address.toLowerCase()
  );
  const isDuplicate = filtered.length < inspected.entries.length;
  if (!isDuplicate && inspected.entries.length >= MAX_RETIRED_SESSION_KEYS) {
    return false;
  }

  filtered.unshift(entry);
  return writeRetiredSessionKeys(
    entry.chainId,
    entry.ownerAddress,
    filtered,
    storage
  );
}

export function removeRetiredSessionKey(
  chainId: number,
  walletAddress: EvmAddress,
  retiredAddress: EvmAddress,
  storage?: StorageLike | null
): boolean {
  const inspected = inspectRetiredSessionKeyArchive(
    chainId,
    walletAddress,
    storage
  );
  if (!inspected.ok) {
    return false;
  }
  const next = inspected.entries.filter(
    (item) => item.address.toLowerCase() !== retiredAddress.toLowerCase()
  );
  return writeRetiredSessionKeys(chainId, walletAddress, next, storage);
}

export type SweepFeeParams =
  | { type: "eip1559"; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { type: "legacy"; gasPrice: bigint };

export interface PreparedSweepTransaction {
  gasLimit: bigint;
  feeParams: SweepFeeParams;
  reservedFee: bigint;
  sweepableAmount: bigint;
  isContractRecipient: boolean;
}

export function calculateSweepableBalance(
  balance: bigint,
  gasLimit: bigint,
  maxFeePerGas: bigint
): { sweepableAmount: bigint; reservedFee: bigint } {
  if (balance <= 0n || gasLimit <= 0n || maxFeePerGas <= 0n) {
    return { sweepableAmount: 0n, reservedFee: 0n };
  }
  const reservedFee = gasLimit * maxFeePerGas;
  const sweepableAmount = balance > reservedFee ? balance - reservedFee : 0n;
  return { sweepableAmount, reservedFee };
}

export async function prepareSweepTransaction({
  from,
  to,
  balance,
  estimateGas,
  estimateFeesPerGas,
  getGasPrice,
  getBytecode,
}: {
  from: EvmAddress;
  to: EvmAddress;
  balance: bigint;
  estimateGas: (params: {
    from: EvmAddress;
    to: EvmAddress;
    value: bigint;
  }) => Promise<bigint>;
  estimateFeesPerGas: () => Promise<{
    maxFeePerGas?: bigint | null;
    maxPriorityFeePerGas?: bigint | null;
  }>;
  getGasPrice: () => Promise<bigint>;
  getBytecode?: (address: EvmAddress) => Promise<Hex | undefined>;
}): Promise<PreparedSweepTransaction> {
  if (!isAddress(from) || !isAddress(to) || to.toLowerCase() === zeroAddress) {
    throw new Error("Invalid sweep source or destination wallet address.");
  }
  if (from.toLowerCase() === to.toLowerCase()) {
    throw new Error("Cannot sweep session wallet into itself.");
  }
  if (balance <= 0n) {
    throw new Error("Session wallet has zero balance to sweep.");
  }

  let feeParams: SweepFeeParams;
  try {
    const eip1559Fees = await estimateFeesPerGas();
    if (
      eip1559Fees.maxFeePerGas !== undefined &&
      eip1559Fees.maxFeePerGas !== null &&
      eip1559Fees.maxFeePerGas > 0n
    ) {
      const bufferedMax = (eip1559Fees.maxFeePerGas * 115n + 99n) / 100n;
      const maxFeePerGas = bufferedMax > 0n ? bufferedMax : 1n;
      const rawPriority =
        eip1559Fees.maxPriorityFeePerGas !== undefined &&
        eip1559Fees.maxPriorityFeePerGas !== null &&
        eip1559Fees.maxPriorityFeePerGas > 0n
          ? eip1559Fees.maxPriorityFeePerGas
          : 1_000_000_000n;
      const clampedPriority =
        rawPriority > maxFeePerGas ? maxFeePerGas : rawPriority;
      feeParams = {
        type: "eip1559",
        maxFeePerGas,
        maxPriorityFeePerGas: clampedPriority > 0n ? clampedPriority : 1n,
      };
    } else {
      const rawGasPrice = await getGasPrice();
      const bufferedGasPrice = (rawGasPrice * 115n + 99n) / 100n;
      feeParams = {
        type: "legacy",
        gasPrice: bufferedGasPrice > 0n ? bufferedGasPrice : 1n,
      };
    }
  } catch {
    const rawGasPrice = await getGasPrice();
    const bufferedGasPrice = (rawGasPrice * 115n + 99n) / 100n;
    feeParams = {
      type: "legacy",
      gasPrice: bufferedGasPrice > 0n ? bufferedGasPrice : 1n,
    };
  }

  const effectiveFeePerGas =
    feeParams.type === "eip1559" ? feeParams.maxFeePerGas : feeParams.gasPrice;

  const bytecode = getBytecode ? await getBytecode(to).catch(() => undefined) : undefined;
  const isContractRecipient = Boolean(
    bytecode && bytecode !== "0x" && bytecode.length > 2
  );

  const baselineFee = 21_000n * effectiveFeePerGas;
  let probeValue =
    balance > baselineFee ? balance - baselineFee : balance > 1n ? 1n : 0n;
  let finalGasLimit = 21_000n;
  let finalReservedFee = baselineFee;
  let finalSweepable = balance > baselineFee ? balance - baselineFee : 0n;

  for (let iteration = 0; iteration < 3; iteration++) {
    let rawEstimate: bigint;
    try {
      rawEstimate = await estimateGas({
        from,
        to,
        value: probeValue,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Gas estimation failed";
      throw new Error(
        `Unable to safely estimate sweep gas for ${
          isContractRecipient ? "contract wallet " : ""
        }${to}: ${detail}`
      );
    }

    if (rawEstimate <= 0n) {
      throw new Error("RPC returned zero gas estimate for sweep destination.");
    }

    const bufferedGas =
      isContractRecipient || rawEstimate > 21_000n
        ? (rawEstimate * 120n + 99n) / 100n
        : 21_000n;

    const { sweepableAmount, reservedFee } = calculateSweepableBalance(
      balance,
      bufferedGas,
      effectiveFeePerGas
    );

    finalGasLimit = bufferedGas;
    finalReservedFee = reservedFee;
    finalSweepable = sweepableAmount;

    if (sweepableAmount <= 0n || sweepableAmount === probeValue) {
      break;
    }

    probeValue = sweepableAmount;
  }

  if (finalSweepable > 0n && finalSweepable + finalReservedFee > balance) {
    throw new Error("Computed sweep cost exceeds available session wallet balance.");
  }

  return {
    gasLimit: finalGasLimit,
    feeParams,
    reservedFee: finalReservedFee,
    sweepableAmount: finalSweepable,
    isContractRecipient,
  };
}

async function awaitTrackedTransactionReceipt({
  op,
  hash,
  storage,
  waitForReceipt,
  revertMessage,
  cancelledMessage,
}: {
  op: PendingSessionOperation;
  hash: Hash;
  storage?: StorageLike | null;
  waitForReceipt: (
    hash: Hash,
    hooks?: ReceiptWaitHooks
  ) => Promise<ReceiptOutcome>;
  revertMessage: string;
  cancelledMessage: string;
}): Promise<ReceiptOutcome> {
  const submittedOp: PendingSessionOperation = {
    ...op,
    status: "submitted",
    txHash: hash,
    updatedAt: Date.now(),
  };
  if (storage) {
    upsertPendingSessionOperation(submittedOp, storage);
  }

  let receipt: ReceiptOutcome;
  try {
    receipt = await waitForReceipt(hash, {
      onReplaced: (info) => {
        if (!storage) return;
        if (info.reason === "cancelled") {
          removePendingSessionOperation(
            op.chainId,
            op.ownerAddress,
            op.operationId,
            storage
          );
          return;
        }
        if (info.hash) {
          upsertPendingSessionOperation(
            {
              ...submittedOp,
              txHash: info.hash,
              replacementHash: info.hash,
              replacementReason: info.reason,
              updatedAt: Date.now(),
            },
            storage
          );
        }
      },
    });
  } catch (err) {
    if (storage) {
      upsertPendingSessionOperation(
        {
          ...submittedOp,
          status: "unknown",
          lastError:
            err instanceof Error ? err.message : "Failed to retrieve receipt.",
          updatedAt: Date.now(),
        },
        storage
      );
    }
    throw err;
  }

  if (receipt.status === "cancelled") {
    if (storage) {
      removePendingSessionOperation(
        op.chainId,
        op.ownerAddress,
        op.operationId,
        storage
      );
    }
    throw new Error(cancelledMessage);
  }

  if (receipt.status !== "success") {
    if (storage) {
      removePendingSessionOperation(
        op.chainId,
        op.ownerAddress,
        op.operationId,
        storage
      );
    }
    throw new Error(revertMessage);
  }

  return receipt;
}

export interface RevocationDependencies {
  expectedChainId: number;
  vaultHeistAddress: EvmAddress;
  sessionAddressForJournal?: EvmAddress | null;
  storage?: StorageLike | null;
  operationId?: string;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  readOnChainSessionKey: (player: EvmAddress) => Promise<EvmAddress>;
  submitRevokeTx: (params: {
    account: EvmAddress;
    chainId: number;
  }) => Promise<Hash>;
  waitForReceipt: (
    hash: Hash,
    hooks?: ReceiptWaitHooks
  ) => Promise<ReceiptOutcome>;
  onRevocationConfirmed: () => void;
}

export interface RevocationResult {
  revoked: boolean;
  alreadyRevoked: boolean;
  hash?: Hash;
  onChainSessionKey: EvmAddress;
}

export async function executeSessionRevocation(
  deps: RevocationDependencies
): Promise<RevocationResult> {
  const initialCtx = deps.getValidatedContext();
  if (initialCtx.chainId !== deps.expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${deps.expectedChainId}.`
    );
  }

  const currentOnChain = await deps.readOnChainSessionKey(initialCtx.account);
  if (currentOnChain.toLowerCase() === zeroAddress) {
    const postAlreadyCtx = deps.getValidatedContext();
    if (
      postAlreadyCtx.chainId !== deps.expectedChainId ||
      postAlreadyCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
    ) {
      throw new Error(
        "Connected wallet account or network changed during revocation check."
      );
    }
    deps.onRevocationConfirmed();
    return {
      revoked: true,
      alreadyRevoked: true,
      onChainSessionKey: zeroAddress,
    };
  }

  const preSendCtx = deps.getValidatedContext();
  if (
    preSendCtx.chainId !== deps.expectedChainId ||
    preSendCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error("Wallet account or network changed before revocation transaction.");
  }

  const opId = deps.operationId ?? `revoke:${Date.now()}`;
  const journalSessionAddr =
    deps.sessionAddressForJournal && isAddress(deps.sessionAddressForJournal)
      ? deps.sessionAddressForJournal
      : currentOnChain;
  const pendingOp: PendingSessionOperation = {
    operationId: opId,
    kind: "revoke",
    chainId: deps.expectedChainId,
    ownerAddress: initialCtx.account,
    sessionAddress: journalSessionAddr,
    status: "awaiting_signature",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };

  if (deps.storage) {
    upsertPendingSessionOperation(pendingOp, deps.storage);
  }

  let hash: Hash;
  try {
    hash = await deps.submitRevokeTx({
      account: preSendCtx.account,
      chainId: deps.expectedChainId,
    });
  } catch (err) {
    recordSendFailureInJournal(pendingOp, err, deps.storage);
    throw err;
  }

  await awaitTrackedTransactionReceipt({
    op: pendingOp,
    hash,
    storage: deps.storage,
    waitForReceipt: deps.waitForReceipt,
    revertMessage: `Session revocation transaction reverted (${hash}).`,
    cancelledMessage: `Session revocation transaction (${hash}) was cancelled by a replacement transaction.`,
  });

  const verifiedOnChain = await deps.readOnChainSessionKey(initialCtx.account);
  const postVerifyCtx = deps.getValidatedContext();
  if (
    postVerifyCtx.chainId !== deps.expectedChainId ||
    postVerifyCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    if (deps.storage) {
      removePendingSessionOperation(
        deps.expectedChainId,
        initialCtx.account,
        opId,
        deps.storage
      );
    }
    throw new Error(
      "Connected account or network changed during final revocation verification."
    );
  }

  if (verifiedOnChain.toLowerCase() !== zeroAddress) {
    if (deps.storage) {
      removePendingSessionOperation(
        deps.expectedChainId,
        initialCtx.account,
        opId,
        deps.storage
      );
    }
    throw new Error(
      `On-chain verification failed: sessionKeyOf(${initialCtx.account}) is still ${verifiedOnChain}.`
    );
  }

  if (deps.storage) {
    removePendingSessionOperation(
      deps.expectedChainId,
      initialCtx.account,
      opId,
      deps.storage
    );
  }

  deps.onRevocationConfirmed();
  return {
    revoked: true,
    alreadyRevoked: false,
    hash,
    onChainSessionKey: zeroAddress,
  };
}

export interface SweepDependencies {
  expectedChainId: number;
  sessionAddress: EvmAddress;
  sessionOwnerAddress?: EvmAddress | null;
  userConfirmed: boolean;
  storage?: StorageLike | null;
  operationId?: string;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  getSessionBalance: (sessionAddress: EvmAddress) => Promise<bigint>;
  prepareSweep: (params: {
    from: EvmAddress;
    to: EvmAddress;
    balance: bigint;
  }) => Promise<PreparedSweepTransaction>;
  sendSweepTx: (params: {
    to: EvmAddress;
    value: bigint;
    gas: bigint;
    feeParams: SweepFeeParams;
    chainId: number;
  }) => Promise<Hash>;
  waitForReceipt: (
    hash: Hash,
    hooks?: ReceiptWaitHooks
  ) => Promise<ReceiptOutcome>;
}

export interface SweepResult {
  swept: boolean;
  hash: Hash;
  amountSwept: bigint;
  recipient: EvmAddress;
  remainingBalance: bigint;
}

export async function executeSessionSweep(
  deps: SweepDependencies
): Promise<SweepResult> {
  if (!deps.userConfirmed) {
    throw new Error("Explicit user confirmation is required before sweeping session funds.");
  }

  const initialCtx = deps.getValidatedContext();
  if (initialCtx.chainId !== deps.expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${deps.expectedChainId}.`
    );
  }
  if (
    deps.sessionOwnerAddress &&
    deps.sessionOwnerAddress.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error(
      "Session wallet owner does not match the currently connected wallet."
    );
  }
  if (!isAddress(deps.sessionAddress) || deps.sessionAddress.toLowerCase() === zeroAddress) {
    throw new Error("No ephemeral session address available to sweep.");
  }

  const balance = await deps.getSessionBalance(deps.sessionAddress);
  if (balance <= 0n) {
    throw new Error("Session wallet has zero balance to sweep.");
  }

  const prepared = await deps.prepareSweep({
    from: deps.sessionAddress,
    to: initialCtx.account,
    balance,
  });

  if (prepared.sweepableAmount <= 0n) {
    throw new Error(
      "Session wallet balance is too small to cover the estimated gas fee (dust balance)."
    );
  }

  const preSendCtx = deps.getValidatedContext();
  if (
    preSendCtx.chainId !== deps.expectedChainId ||
    preSendCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error("Wallet account or network changed before sweep transaction.");
  }

  const opId = deps.operationId ?? `sweep:${Date.now()}`;
  const pendingOp: PendingSessionOperation = {
    operationId: opId,
    kind: "sweep",
    chainId: deps.expectedChainId,
    ownerAddress: preSendCtx.account,
    sessionAddress: deps.sessionAddress,
    status: "awaiting_signature",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (deps.storage) {
    upsertPendingSessionOperation(pendingOp, deps.storage);
  }

  let hash: Hash;
  try {
    hash = await deps.sendSweepTx({
      to: preSendCtx.account,
      value: prepared.sweepableAmount,
      gas: prepared.gasLimit,
      feeParams: prepared.feeParams,
      chainId: deps.expectedChainId,
    });
  } catch (err) {
    recordSendFailureInJournal(pendingOp, err, deps.storage);
    throw err;
  }

  await awaitTrackedTransactionReceipt({
    op: pendingOp,
    hash,
    storage: deps.storage,
    waitForReceipt: deps.waitForReceipt,
    revertMessage: `Session sweep transaction reverted (${hash}).`,
    cancelledMessage: `Session sweep transaction (${hash}) was cancelled by a replacement transaction.`,
  });

  if (deps.storage) {
    removePendingSessionOperation(
      deps.expectedChainId,
      preSendCtx.account,
      opId,
      deps.storage
    );
  }

  const remainingBalance = await deps.getSessionBalance(deps.sessionAddress);
  return {
    swept: true,
    hash,
    amountSwept: prepared.sweepableAmount,
    recipient: preSendCtx.account,
    remainingBalance,
  };
}

export interface SessionFundingDependencies {
  expectedChainId: number;
  sessionAddress: EvmAddress;
  minBalance: bigint;
  topUpAmount: bigint;
  force?: boolean;
  storage?: StorageLike | null;
  operationId?: string;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  getSignerEpoch: () => number;
  getSessionBalance: (sessionAddress: EvmAddress) => Promise<bigint>;
  sendFundingTx: (params: {
    account: EvmAddress;
    to: EvmAddress;
    value: bigint;
    chainId: number;
  }) => Promise<Hash>;
  waitForReceipt: (
    hash: Hash,
    hooks?: ReceiptWaitHooks
  ) => Promise<ReceiptOutcome>;
}

export async function executeSessionFunding(
  deps: SessionFundingDependencies
): Promise<{
  funded: boolean;
  hash?: Hash;
  balance: bigint;
  skippedReason?: string;
}> {
  const initialCtx = deps.getValidatedContext();
  if (initialCtx.chainId !== deps.expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${deps.expectedChainId}.`
    );
  }
  const capturedEpoch = deps.getSignerEpoch();

  const currentBalance = await deps.getSessionBalance(deps.sessionAddress);
  if (!deps.force && currentBalance >= deps.minBalance) {
    return {
      funded: false,
      balance: currentBalance,
      skippedReason: "sufficient-balance",
    };
  }

  const preSendCtx = deps.getValidatedContext();
  if (
    preSendCtx.chainId !== deps.expectedChainId ||
    preSendCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error("Wallet account or network changed before session funding.");
  }
  if (deps.getSignerEpoch() !== capturedEpoch) {
    throw new Error("Session key changed before funding transaction.");
  }

  const opId = deps.operationId ?? `fund:${Date.now()}`;
  const pendingOp: PendingSessionOperation = {
    operationId: opId,
    kind: "fund",
    chainId: deps.expectedChainId,
    ownerAddress: preSendCtx.account,
    sessionAddress: deps.sessionAddress,
    status: "awaiting_signature",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (deps.storage) {
    upsertPendingSessionOperation(pendingOp, deps.storage);
  }

  let hash: Hash;
  try {
    hash = await deps.sendFundingTx({
      account: preSendCtx.account,
      to: deps.sessionAddress,
      value: deps.topUpAmount,
      chainId: deps.expectedChainId,
    });
  } catch (err) {
    recordSendFailureInJournal(pendingOp, err, deps.storage);
    throw err;
  }

  try {
    await awaitTrackedTransactionReceipt({
      op: pendingOp,
      hash,
      storage: deps.storage,
      waitForReceipt: deps.waitForReceipt,
      revertMessage: `Session funding transaction reverted (${hash}).`,
      cancelledMessage: `Session funding transaction (${hash}) was cancelled by a replacement transaction.`,
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("reverted") || err.message.includes("cancelled"))
    ) {
      throw err;
    }
    throw new Error(
      `Unable to verify session funding receipt (${hash}): ${
        err instanceof Error ? err.message : "unknown receipt error"
      }`
    );
  }

  if (deps.storage) {
    removePendingSessionOperation(
      deps.expectedChainId,
      preSendCtx.account,
      opId,
      deps.storage
    );
  }

  const updatedBalance = await deps.getSessionBalance(deps.sessionAddress);
  return {
    funded: true,
    hash,
    balance: updatedBalance,
  };
}

export interface SafeRotationDependencies {
  expectedChainId: number;
  currentSessionAddress: EvmAddress;
  currentPrivateKey?: Hex | null;
  allowDustDiscard?: boolean;
  storage?: StorageLike | null;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  getSignerEpoch?: () => number;
  readStoredPrivateKey?: (walletAddress: EvmAddress) => Hex | null;
  readOnChainSessionKey: (player: EvmAddress) => Promise<EvmAddress>;
  getSessionBalance: (sessionAddress: EvmAddress) => Promise<bigint>;
  getTransactionCount?: (
    sessionAddress: EvmAddress,
    blockTag: "pending" | "latest"
  ) => Promise<number>;
  reconcilePendingOps?: (
    walletAddress: EvmAddress
  ) => Promise<PendingSessionOperation[]>;
  checkArchiveCapacity?: () => { ok: boolean; error?: string };
  archiveRetiredKey?: (entry: RetiredSessionKeyEntry) => boolean;
  prepareSweep: (params: {
    from: EvmAddress;
    to: EvmAddress;
    balance: bigint;
  }) => Promise<PreparedSweepTransaction>;
  revokeOnChain: () => Promise<RevocationResult>;
  generateReplacementKey: () => { privateKey: Hex; address: EvmAddress };
  persistNewKey: (walletAddress: EvmAddress, privateKey: Hex) => boolean;
  verifyStoredKey?: (walletAddress: EvmAddress) => Hex | null;
  onRotationCommitted: (next: {
    privateKey: Hex;
    address: EvmAddress;
    revocationHash?: Hash;
  }) => void;
}

export type SafeRotationResult =
  | {
      rotated: true;
      previousAddress: EvmAddress;
      newAddress: EvmAddress;
      revocationHash?: Hash;
    }
  | {
      rotated: false;
      reason: "funds_remaining_sweep_required" | "dust_confirmation_required";
      balance: bigint;
      sweepableAmount: bigint;
      message: string;
    };

export async function executeSafeSessionRotation(
  deps: SafeRotationDependencies
): Promise<SafeRotationResult> {
  const initialCtx = deps.getValidatedContext();
  if (initialCtx.chainId !== deps.expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${deps.expectedChainId}.`
    );
  }

  const readStored =
    deps.readStoredPrivateKey ??
    ((wallet: EvmAddress) =>
      readStoredSessionPrivateKey(deps.expectedChainId, wallet, deps.storage));

  const storedBefore = readStored(initialCtx.account);
  if (
    storedBefore &&
    privateKeyToAddress(storedBefore).toLowerCase() !==
      deps.currentSessionAddress.toLowerCase()
  ) {
    throw new Error(
      "Active session wallet changed in browser storage before rotation; reload status first."
    );
  }

  // R-02: Pre-flight archive capacity & integrity check before initiating unnecessary on-chain revocation
  if (deps.checkArchiveCapacity) {
    const capCheck = deps.checkArchiveCapacity();
    if (!capCheck.ok) {
      throw new Error(
        capCheck.error ??
          "Retired session key archive cannot accept another key; aborting rotation."
      );
    }
  } else if (deps.storage) {
    const capCheck = canArchiveRetiredSessionKey({
      chainId: deps.expectedChainId,
      walletAddress: initialCtx.account,
      candidateAddress: deps.currentSessionAddress,
      storage: deps.storage,
    });
    if (!capCheck.ok) {
      throw new Error(capCheck.error);
    }
  }

  if (deps.reconcilePendingOps) {
    const unresolvedPre = await deps.reconcilePendingOps(initialCtx.account);
    if (
      unresolvedPre.some(
        (op) =>
          op.sessionAddress.toLowerCase() ===
          deps.currentSessionAddress.toLowerCase()
      )
    ) {
      throw new Error(
        "Cannot rotate while an unresolved funding, sweep, or revocation operation exists for this session wallet."
      );
    }
  }

  const checkBalanceOrBlock = async (): Promise<SafeRotationResult | null> => {
    const balance = await deps.getSessionBalance(deps.currentSessionAddress);
    if (balance <= 0n) {
      return null;
    }
    const prepared = await deps.prepareSweep({
      from: deps.currentSessionAddress,
      to: initialCtx.account,
      balance,
    });
    if (prepared.sweepableAmount > 0n) {
      return {
        rotated: false,
        reason: "funds_remaining_sweep_required",
        balance,
        sweepableAmount: prepared.sweepableAmount,
        message:
          "Existing session wallet holds recoverable ETH. Sweep funds back to your main wallet before rotating so ETH is not stranded.",
      };
    }
    if (!deps.allowDustDiscard) {
      return {
        rotated: false,
        reason: "dust_confirmation_required",
        balance,
        sweepableAmount: 0n,
        message:
          "Existing session wallet holds a small dust balance below gas cost. Confirm discarding dust to proceed with key rotation.",
      };
    }
    return null;
  };

  const preBalanceBlock = await checkBalanceOrBlock();
  if (preBalanceBlock) {
    return preBalanceBlock;
  }

  const capturedEpochBeforeRevoke = deps.getSignerEpoch?.() ?? 0;
  const onChainKey = await deps.readOnChainSessionKey(initialCtx.account);
  let revocationHash: Hash | undefined;
  let didRevokeOnChain = false;
  if (onChainKey.toLowerCase() !== zeroAddress) {
    const revokeResult = await deps.revokeOnChain();
    if (!revokeResult.revoked) {
      throw new Error("Previous session key could not be revoked on-chain.");
    }
    revocationHash = revokeResult.hash;
    didRevokeOnChain = !revokeResult.alreadyRevoked;
  }

  // Check 1: Active account & chain remain unchanged immediately before key replacement
  const postCtx = deps.getValidatedContext();
  if (
    postCtx.chainId !== deps.expectedChainId ||
    postCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error("Wallet account or network changed during key rotation.");
  }

  // Check 2: Signer epoch and stored session identity match (no external/cross-tab overwrite)
  if (deps.getSignerEpoch) {
    const currentEpoch = deps.getSignerEpoch();
    const expectedMin = capturedEpochBeforeRevoke;
    const expectedMax = capturedEpochBeforeRevoke + (didRevokeOnChain ? 1 : 0);
    if (currentEpoch < expectedMin || currentEpoch > expectedMax) {
      throw new Error(
        "Session signer state changed externally during rotation; aborting replacement."
      );
    }
  }
  const storedBeforeReplace = readStored(postCtx.account);
  if (
    storedBeforeReplace &&
    privateKeyToAddress(storedBeforeReplace).toLowerCase() !==
      deps.currentSessionAddress.toLowerCase()
  ) {
    throw new Error(
      "Stored session key was modified by another tab during rotation; preserving newer key."
    );
  }

  // Check 3: Previous delegation is verified revoked (0x0) on-chain
  const verifiedOnChainAfterRevoke = await deps.readOnChainSessionKey(
    postCtx.account
  );
  if (verifiedOnChainAfterRevoke.toLowerCase() !== zeroAddress) {
    throw new Error(
      `Previous delegation is still active on-chain (${verifiedOnChainAfterRevoke}); aborting key replacement.`
    );
  }

  // Check 4: Re-check session balance after revocation (detect late-arriving funding)
  const postBalanceBlock = await checkBalanceOrBlock();
  if (postBalanceBlock) {
    return postBalanceBlock;
  }

  // Check 5: Verify no pending outbound nonces on the old session wallet
  if (deps.getTransactionCount) {
    const [pendingNonce, latestNonce] = await Promise.all([
      deps.getTransactionCount(deps.currentSessionAddress, "pending"),
      deps.getTransactionCount(deps.currentSessionAddress, "latest"),
    ]);
    if (pendingNonce !== latestNonce) {
      throw new Error(
        "Old session wallet has unconfirmed pending transactions; aborting key rotation."
      );
    }
  }

  // Check 6: Re-check unresolved journal operations before replacing key
  if (deps.reconcilePendingOps) {
    const unresolvedPost = await deps.reconcilePendingOps(postCtx.account);
    if (
      unresolvedPost.some(
        (op) =>
          op.sessionAddress.toLowerCase() ===
          deps.currentSessionAddress.toLowerCase()
      )
    ) {
      throw new Error(
        "Unresolved operation detected for old session wallet; preserving key."
      );
    }
  }

  // Check 7: Archive retired key if available, persist replacement, and verify read-back
  const oldPrivateKeyToArchive = deps.currentPrivateKey ?? storedBeforeReplace;
  if (oldPrivateKeyToArchive && (deps.archiveRetiredKey || deps.storage)) {
    const archiveFn =
      deps.archiveRetiredKey ??
      ((entry: RetiredSessionKeyEntry) =>
        archiveRetiredSessionKey(entry, deps.storage));
    const archived = archiveFn({
      privateKey: oldPrivateKeyToArchive,
      address: deps.currentSessionAddress,
      chainId: deps.expectedChainId,
      ownerAddress: postCtx.account,
      retiredAt: Date.now(),
      reason: "rotated",
    });
    if (!archived) {
      throw new Error(
        "Failed to archive previous session key for late-funding recovery; aborting rotation."
      );
    }
  }

  const replacement = deps.generateReplacementKey();
  const persisted = deps.persistNewKey(postCtx.account, replacement.privateKey);
  const readBackKey =
    deps.verifyStoredKey?.(postCtx.account) ??
    readStored(postCtx.account);

  if (!persisted || readBackKey !== replacement.privateKey) {
    throw new Error(
      "Failed to persist and verify replacement session key in browser storage; preserving existing key."
    );
  }

  deps.onRotationCommitted({
    privateKey: replacement.privateKey,
    address: replacement.address,
    revocationHash,
  });

  return {
    rotated: true,
    previousAddress: deps.currentSessionAddress,
    newAddress: replacement.address,
    revocationHash,
  };
}

export interface LiveSessionSnapshot {
  chainId: number;
  ownerAddress: EvmAddress;
  useSessionKey: boolean;
  sessionAddress: EvmAddress | null;
  signerEpoch: number;
  storedPrivateKey?: Hex | null;
}

export async function executeMatchAuthorization<TReceipt = { status: "success" | "reverted" }>({
  expectedChainId,
  getValidatedContext,
  getSessionSnapshot,
  fundSessionIfNeededUnlocked,
  submitMatchTx,
  waitForReceipt,
  onCompleted,
}: {
  expectedChainId: number;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  getSessionSnapshot: () => LiveSessionSnapshot;
  fundSessionIfNeededUnlocked: () => Promise<void>;
  submitMatchTx: (params: {
    account: EvmAddress;
    chainId: number;
    sessionKeyArg: EvmAddress;
  }) => Promise<Hash>;
  waitForReceipt?: (hash: Hash) => Promise<TReceipt>;
  onCompleted?: () => Promise<void> | void;
}): Promise<{
  hash: Hash;
  sessionKeyArg: EvmAddress;
  receipt?: TReceipt;
}> {
  const initialCtx = getValidatedContext();
  if (initialCtx.chainId !== expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${expectedChainId}.`
    );
  }

  const initialSession = getSessionSnapshot();
  if (initialSession.useSessionKey && initialSession.sessionAddress) {
    await fundSessionIfNeededUnlocked();
  }

  const preSendCtx = getValidatedContext();
  if (
    preSendCtx.chainId !== expectedChainId ||
    preSendCtx.account.toLowerCase() !== initialCtx.account.toLowerCase()
  ) {
    throw new Error(
      "Wallet account or network changed before authorizing match transaction."
    );
  }

  const liveSession = getSessionSnapshot();
  if (
    liveSession.signerEpoch !== initialSession.signerEpoch ||
    liveSession.useSessionKey !== initialSession.useSessionKey ||
    (liveSession.sessionAddress ?? zeroAddress).toLowerCase() !==
      (initialSession.sessionAddress ?? zeroAddress).toLowerCase()
  ) {
    throw new Error(
      "Session key was revoked, rotated, or changed during preparation; match authorization aborted."
    );
  }

  const sessionKeyArg =
    liveSession.useSessionKey && liveSession.sessionAddress
      ? liveSession.sessionAddress
      : zeroAddress;

  const hash = await submitMatchTx({
    account: preSendCtx.account,
    chainId: expectedChainId,
    sessionKeyArg,
  });

  const receipt = waitForReceipt ? await waitForReceipt(hash) : undefined;
  const receiptStatus = (receipt as { status?: string } | undefined)?.status;
  if (receiptStatus === "reverted") {
    throw new Error(`Match transaction reverted on-chain (${hash}).`);
  }

  if (onCompleted) {
    await onCompleted();
  }

  return {
    hash,
    sessionKeyArg,
    receipt,
  };
}

export interface BoundConfirmationContext {
  account: EvmAddress;
  chainId: number;
  sessionAddress: EvmAddress;
}

export function isBoundConfirmationValid(
  confirmation: BoundConfirmationContext | null,
  current: {
    account?: string | null;
    chainId?: number | null;
    sessionAddress?: string | null;
  }
): boolean {
  if (!confirmation) return false;
  if (!current.account || !current.sessionAddress) return false;
  if (typeof current.chainId !== "number") return false;
  return (
    confirmation.account.toLowerCase() === current.account.toLowerCase() &&
    confirmation.chainId === current.chainId &&
    confirmation.sessionAddress.toLowerCase() ===
      current.sessionAddress.toLowerCase()
  );
}

export async function executeBoundSessionWrite<TReceipt = { status: "success" | "reverted" }>({
  expectedChainId,
  minSessionGasBalance,
  expectedSignerAddress,
  allowMainWalletFallback = true,
  forceMainWallet = false,
  getValidatedContext,
  getLiveSessionState,
  readSessionBalance,
  readOnChainSessionKey,
  submitWithSession,
  submitWithMainWallet,
  waitForReceipt,
  onCompleted,
}: {
  expectedChainId: number;
  minSessionGasBalance: bigint;
  expectedSignerAddress?: EvmAddress;
  allowMainWalletFallback?: boolean;
  forceMainWallet?: boolean;
  getValidatedContext: () => { account: EvmAddress; chainId: number };
  getLiveSessionState: () => {
    useSessionKey: boolean;
    sessionAddress: EvmAddress | null;
    signerEpoch: number;
  };
  readSessionBalance: (sessionAddress: EvmAddress) => Promise<bigint>;
  readOnChainSessionKey: (owner: EvmAddress) => Promise<EvmAddress>;
  submitWithSession: (sessionAddress: EvmAddress) => Promise<Hash>;
  submitWithMainWallet: (account: EvmAddress) => Promise<Hash>;
  waitForReceipt?: (hash: Hash) => Promise<TReceipt>;
  onCompleted?: () => Promise<void> | void;
}): Promise<{
  hash: Hash;
  signerMode: "session" | "wallet";
  receipt?: TReceipt;
}> {
  const initialCtx = getValidatedContext();
  if (initialCtx.chainId !== expectedChainId) {
    throw new Error(
      `Wrong chain ${initialCtx.chainId}; expected ${expectedChainId}.`
    );
  }

  const initialSession = getLiveSessionState();
  const capturedEpoch = initialSession.signerEpoch;

  const expectedLower = expectedSignerAddress?.toLowerCase();
  const mainAccountLower = initialCtx.account.toLowerCase();

  let useSession =
    initialSession.useSessionKey &&
    !forceMainWallet &&
    Boolean(initialSession.sessionAddress);

  if (expectedLower && expectedLower !== mainAccountLower) {
    // Call was cryptographically bound (e.g. FHE inputProof) to a specific session signer.
    if (
      !initialSession.useSessionKey ||
      !initialSession.sessionAddress ||
      initialSession.sessionAddress.toLowerCase() !== expectedLower
    ) {
      throw new Error(
        "Encrypted proof is bound to a session key that is no longer active; please re-encrypt and retry."
      );
    }
    useSession = true;
  }

  if (useSession && initialSession.sessionAddress) {
    const [balance, onChainKey] = await Promise.all([
      readSessionBalance(initialSession.sessionAddress),
      readOnChainSessionKey(initialCtx.account),
    ]);

    const authorized =
      onChainKey.toLowerCase() === initialSession.sessionAddress.toLowerCase();
    const funded = balance >= minSessionGasBalance;

    if (!authorized || !funded) {
      if (
        !allowMainWalletFallback ||
        (expectedLower && expectedLower !== mainAccountLower)
      ) {
        throw new Error(
          !authorized
            ? "Session key delegation was revoked on-chain after move encryption; aborting instead of submitting a mismatched proof."
            : "Session wallet gas balance fell below minimum before broadcast; aborting instead of submitting a mismatched proof."
        );
      }
      useSession = false;
    }
  }

  if (useSession && initialSession.sessionAddress) {
    const preSendCtx = getValidatedContext();
    const liveSession = getLiveSessionState();
    if (
      preSendCtx.chainId !== expectedChainId ||
      preSendCtx.account.toLowerCase() !== mainAccountLower
    ) {
      throw new Error(
        "Wallet account or network changed before session transaction submission."
      );
    }
    if (
      liveSession.signerEpoch !== capturedEpoch ||
      !liveSession.sessionAddress ||
      liveSession.sessionAddress.toLowerCase() !==
        initialSession.sessionAddress.toLowerCase()
    ) {
      throw new Error(
        "Session key was revoked or rotated before submission; transaction aborted."
      );
    }

    const hash = await submitWithSession(liveSession.sessionAddress);
    const receipt = waitForReceipt ? await waitForReceipt(hash) : undefined;
    if ((receipt as { status?: string } | undefined)?.status === "reverted") {
      throw new Error(`Session transaction reverted on-chain (${hash}).`);
    }
    if (onCompleted) {
      await onCompleted();
    }
    return { hash, signerMode: "session", receipt };
  }

  if (!allowMainWalletFallback && expectedLower && expectedLower !== mainAccountLower) {
    throw new Error(
      "Cannot fall back to main wallet for a session-bound encrypted proof."
    );
  }

  const preFallbackCtx = getValidatedContext();
  if (
    preFallbackCtx.chainId !== expectedChainId ||
    preFallbackCtx.account.toLowerCase() !== mainAccountLower
  ) {
    throw new Error(
      "Wallet account or network changed before main wallet submission."
    );
  }

  const hash = await submitWithMainWallet(preFallbackCtx.account);
  const receipt = waitForReceipt ? await waitForReceipt(hash) : undefined;
  if ((receipt as { status?: string } | undefined)?.status === "reverted") {
    throw new Error(`Wallet transaction reverted on-chain (${hash}).`);
  }
  if (onCompleted) {
    await onCompleted();
  }
  return { hash, signerMode: "wallet", receipt };
}
