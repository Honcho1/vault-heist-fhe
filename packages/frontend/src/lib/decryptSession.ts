export const DECRYPT_SESSION_STORAGE_PREFIX = "vault-heist:fhe-decrypt-sig:v1:";

export type EvmAddress = `0x${string}`;

export interface DecryptSessionStorageLike {
  length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CachedDecryptSessionShape {
  publicKey: string;
  privateKey: string;
  signature: string;
  userAddress: EvmAddress;
  contractAddresses: EvmAddress[];
  startTimestamp: number;
  durationDays: number;
  chainId: number;
}

export type DecryptCancelReason =
  | "manual_lock"
  | "account_changed"
  | "chain_changed"
  | "match_changed"
  | "epoch_invalidated"
  | "disconnected"
  | "interactive_auth_required";

export class DecryptCancelledError extends Error {
  readonly reason: DecryptCancelReason;

  constructor(reason: DecryptCancelReason, message?: string) {
    super(message ?? `FHE decryption aborted (${reason}).`);
    this.name = "DecryptCancelledError";
    this.reason = reason;
  }
}

export function getDecryptSessionStorageKey(
  chainId: number,
  userAddress: EvmAddress
): string {
  return `${DECRYPT_SESSION_STORAGE_PREFIX}${chainId}:${userAddress.toLowerCase()}`;
}

/**
 * Removes ONLY FHE decryption session keys (`vault-heist:fhe-decrypt-sig:v1:*`)
 * from sessionStorage, leaving public scanner recovery metadata in localStorage intact.
 */
export function clearAllDecryptSessions(
  storage?: DecryptSessionStorageLike | null
): number {
  if (!storage) {
    return 0;
  }
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(DECRYPT_SESSION_STORAGE_PREFIX)) {
        keysToDelete.push(k);
      }
    }
    for (const k of keysToDelete) {
      storage.removeItem(k);
    }
    return keysToDelete.length;
  } catch {
    return 0;
  }
}

export function pruneIncompatibleDecryptSessions(
  chainId: number,
  userAddress: EvmAddress,
  storage?: DecryptSessionStorageLike | null
): number {
  if (!storage) {
    return 0;
  }
  const activeKey = getDecryptSessionStorageKey(chainId, userAddress);
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (
        k &&
        k.startsWith(DECRYPT_SESSION_STORAGE_PREFIX) &&
        k !== activeKey
      ) {
        keysToDelete.push(k);
      }
    }
    for (const k of keysToDelete) {
      storage.removeItem(k);
    }
    return keysToDelete.length;
  } catch {
    return 0;
  }
}

export function clearDecryptSessionForContext(
  chainId: number,
  userAddress: EvmAddress,
  storage?: DecryptSessionStorageLike | null
): void {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(getDecryptSessionStorageKey(chainId, userAddress));
  } catch {
    // Ignore storage removal errors
  }
}

export interface DecryptContextSnapshot {
  epoch: number;
  isConnected: boolean;
  address?: string | null;
  chainId?: number | null;
}

export function isDecryptEpochCurrent(
  captured: DecryptContextSnapshot,
  current: DecryptContextSnapshot
): boolean {
  if (captured.epoch !== current.epoch) {
    return false;
  }
  if (!current.isConnected || !current.address || !captured.address) {
    return false;
  }
  if (captured.address.toLowerCase() !== current.address.toLowerCase()) {
    return false;
  }
  if (
    typeof captured.chainId !== "number" ||
    typeof current.chainId !== "number" ||
    captured.chainId !== current.chainId
  ) {
    return false;
  }
  return true;
}

export function isUserRejectedError(err: unknown): boolean {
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

export function isNonRetryableDecryptError(err: unknown): boolean {
  if (err instanceof DecryptCancelledError) {
    return true;
  }
  if (err instanceof Error && err.name === "NetworkGuardError") {
    return true;
  }
  if (isUserRejectedError(err)) {
    return true;
  }
  return false;
}

export async function withCancellationAwareRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number;
    delayMs?: number;
    isContextValid: () => boolean;
    getCancellationReason?: () => DecryptCancelReason;
    sleepFn?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const delayMs = options.delayMs ?? 1500;
  const sleep =
    options.sleepFn ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!options.isContextValid()) {
      throw new DecryptCancelledError(
        options.getCancellationReason?.() ?? "epoch_invalidated",
        "Decryption aborted before attempt due to lock or wallet context change."
      );
    }

    try {
      const result = await fn();
      if (!options.isContextValid()) {
        throw new DecryptCancelledError(
          options.getCancellationReason?.() ?? "epoch_invalidated",
          "Decryption result discarded due to lock or wallet context change."
        );
      }
      return result;
    } catch (err) {
      lastErr = err;
      if (isNonRetryableDecryptError(err)) {
        throw err;
      }
      if (!options.isContextValid()) {
        throw new DecryptCancelledError(
          options.getCancellationReason?.() ?? "epoch_invalidated",
          "Decryption retry aborted due to lock or wallet context change."
        );
      }
      if (attempt === maxAttempts) {
        throw err;
      }

      await sleep(delayMs * attempt);

      if (!options.isContextValid()) {
        throw new DecryptCancelledError(
          options.getCancellationReason?.() ?? "epoch_invalidated",
          "Decryption retry cancelled after backoff due to lock or wallet context change."
        );
      }
    }
  }

  throw lastErr;
}

export type WalletConnectionStatus =
  | "connecting"
  | "reconnecting"
  | "connected"
  | "disconnected";

export interface WalletDecryptTransitionInput {
  status: WalletConnectionStatus;
  isConnected: boolean;
  address?: string | null;
  walletChainId?: number | null;
  expectedChainId: number;
  configError?: string | null;
  prevIdentity: string | null;
  manuallyLocked: boolean;
}

export type WalletDecryptTransitionDecision =
  | {
      action: "preserve_pending_hydration";
      nextPrevIdentity: string | null;
      identityVerified: false;
      bumpEpoch: false;
      clearAllSessions: false;
      pruneOtherSessions: false;
      resetManualLock: false;
    }
  | {
      action: "clear_disconnected";
      nextPrevIdentity: null;
      identityVerified: false;
      bumpEpoch: boolean;
      clearAllSessions: true;
      pruneOtherSessions: false;
      resetManualLock: true;
    }
  | {
      action: "clear_wrong_chain";
      nextPrevIdentity: string;
      identityVerified: false;
      bumpEpoch: boolean;
      clearAllSessions: true;
      pruneOtherSessions: false;
      resetManualLock: boolean;
    }
  | {
      action: "restore_connected";
      nextPrevIdentity: string;
      identityVerified: true;
      bumpEpoch: boolean;
      clearAllSessions: boolean;
      pruneOtherSessions: boolean;
      resetManualLock: boolean;
    };

export function evaluateWalletDecryptSessionTransition(
  input: WalletDecryptTransitionInput
): WalletDecryptTransitionDecision {
  // Distinguish transient Wagmi mount/reload hydration from an explicit disconnect.
  if (input.status === "connecting" || input.status === "reconnecting") {
    return {
      action: "preserve_pending_hydration",
      nextPrevIdentity: input.prevIdentity,
      identityVerified: false,
      bumpEpoch: false,
      clearAllSessions: false,
      pruneOtherSessions: false,
      resetManualLock: false,
    };
  }

  if (
    input.status === "disconnected" ||
    !input.isConnected ||
    !input.address ||
    typeof input.walletChainId !== "number"
  ) {
    return {
      action: "clear_disconnected",
      nextPrevIdentity: null,
      identityVerified: false,
      bumpEpoch: input.prevIdentity !== null,
      clearAllSessions: true,
      pruneOtherSessions: false,
      resetManualLock: true,
    };
  }

  const currentIdentity = `${input.walletChainId}:${input.address.toLowerCase()}`;
  const identityChanged =
    input.prevIdentity !== null && input.prevIdentity !== currentIdentity;

  if (input.walletChainId !== input.expectedChainId || Boolean(input.configError)) {
    return {
      action: "clear_wrong_chain",
      nextPrevIdentity: currentIdentity,
      identityVerified: false,
      bumpEpoch: identityChanged,
      clearAllSessions: true,
      pruneOtherSessions: false,
      resetManualLock: identityChanged,
    };
  }

  return {
    action: "restore_connected",
    nextPrevIdentity: currentIdentity,
    identityVerified: true,
    bumpEpoch: identityChanged,
    clearAllSessions: identityChanged,
    pruneOtherSessions: !identityChanged,
    resetManualLock: identityChanged || !input.manuallyLocked,
  };
}

interface InFlightSignatureEntry<TSession> {
  epoch: number;
  requestId: number;
  promise: Promise<TSession>;
}

/**
 * Coordinates in-flight EIP-712 decrypt-session signing promises across concurrent
 * callers while preventing stale promises from evicting newer epochs or clobbering UI state.
 */
export class InFlightSignatureCoordinator<TSession = CachedDecryptSessionShape> {
  private readonly entries = new Map<
    string,
    InFlightSignatureEntry<TSession>
  >();
  private latestRequestId = 0;

  clear(): void {
    this.entries.clear();
  }

  has(lockKey: string): boolean {
    return this.entries.has(lockKey);
  }

  getActiveRequestId(): number {
    return this.latestRequestId;
  }

  runOrJoin(params: {
    lockKey: string;
    capturedEpoch: number;
    getCurrentEpoch: () => number;
    onSigningStart?: (requestId: number) => void;
    onSigningEnd?: (requestId: number) => void;
    onError?: (err: unknown, requestId: number) => void;
    onSuccess?: (session: TSession, requestId: number) => void;
    execute: (requestId: number) => Promise<TSession>;
  }): Promise<TSession> {
    const existing = this.entries.get(params.lockKey);
    if (existing && existing.epoch === params.capturedEpoch) {
      return existing.promise;
    }

    const requestId = ++this.latestRequestId;
    params.onSigningStart?.(requestId);

    const signingPromise = (async (): Promise<TSession> => {
      try {
        const session = await params.execute(requestId);
        if (params.getCurrentEpoch() !== params.capturedEpoch) {
          throw new DecryptCancelledError(
            "epoch_invalidated",
            "Wallet context changed before EIP-712 signature completed; discarded."
          );
        }
        params.onSuccess?.(session, requestId);
        return session;
      } catch (err) {
        if (
          requestId === this.latestRequestId &&
          params.getCurrentEpoch() === params.capturedEpoch
        ) {
          params.onError?.(err, requestId);
        }
        throw err;
      } finally {
        const currentEntry = this.entries.get(params.lockKey);
        if (currentEntry && currentEntry.requestId === requestId) {
          this.entries.delete(params.lockKey);
        }
        if (requestId === this.latestRequestId) {
          params.onSigningEnd?.(requestId);
        }
      }
    })();

    this.entries.set(params.lockKey, {
      epoch: params.capturedEpoch,
      requestId,
      promise: signingPromise,
    });
    return signingPromise;
  }
}

export async function runPostMovePrivateRefresh<T>({
  turnResolved,
  hasPlayerState,
  isManuallyLocked,
  decryptPrivate,
}: {
  turnResolved: boolean;
  hasPlayerState: boolean;
  isManuallyLocked: boolean;
  decryptPrivate: (options: { force: true; interactive: false }) => Promise<T>;
}): Promise<T | null> {
  if (!turnResolved || !hasPlayerState || isManuallyLocked) {
    return null;
  }
  try {
    return await decryptPrivate({ force: true, interactive: false });
  } catch {
    // Keep resolved turn summary visible when no cached non-interactive decrypt session is active
    return null;
  }
}

export function buildEmptyPrivateHudState() {
  return {
    energy: null as number | null,
    loot: null as number | null,
    smokeBombUsed: null as boolean | null,
    scannedTurn: null as number | null,
    scannedMysteryLoot: null as number | null,
    cLootBalance: null as number | null,
  };
}
