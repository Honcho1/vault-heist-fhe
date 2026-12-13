import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sepolia } from "viem/chains";
import {
  DECRYPT_SESSION_STORAGE_PREFIX,
  DecryptCancelledError,
  InFlightSignatureCoordinator,
  buildEmptyPrivateHudState,
  clearAllDecryptSessions,
  clearDecryptSessionForContext,
  evaluateWalletDecryptSessionTransition,
  getDecryptSessionStorageKey,
  isDecryptEpochCurrent,
  pruneIncompatibleDecryptSessions,
  runPostMovePrivateRefresh,
  withCancellationAwareRetry,
} from "../src/lib/decryptSession.ts";
import { NetworkGuardError } from "../src/lib/networkGuard.ts";
import {
  readPersistedScannerMetadata,
  writePersistedScannerMetadata,
} from "../src/lib/scannerRecovery.ts";

const PLAYER_A = "0x1111111111111111111111111111111111111111";
const PLAYER_B = "0x2222222222222222222222222222222222222222";
const VAULT_HEIST = "0xE490B54f3B1747CB222d436f376b23816FBe54B3";
const TX_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BLOCK_HASH =
  "0x1111111111111111111111111111111111111111111111111111111111111111";

function createMockWebStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

describe("Phase C: FHE decryption cleanup, cancellation retries, reload hydration & race guards", () => {
  it("clears cached FHE decrypt sessions while preserving public scanner recovery metadata", () => {
    const sessionStore = createMockWebStorage();
    const localStore = createMockWebStorage();

    const keyA = getDecryptSessionStorageKey(sepolia.id, PLAYER_A);
    const keyB = getDecryptSessionStorageKey(sepolia.id, PLAYER_B);
    sessionStore.setItem(keyA, JSON.stringify({ privateKey: "secret-a" }));
    sessionStore.setItem(keyB, JSON.stringify({ privateKey: "secret-b" }));
    sessionStore.setItem("unrelated-key", "keep-me");

    const identityA = {
      chainId: sepolia.id,
      contractAddress: VAULT_HEIST,
      matchId: 7n,
      playerAddress: PLAYER_A,
    };
    writePersistedScannerMetadata(
      {
        version: 1,
        chainId: sepolia.id,
        contractAddress: VAULT_HEIST,
        matchId: "7",
        playerAddress: PLAYER_A,
        turn: 2,
        txHash: TX_HASH,
        blockNumber: "12300050",
        blockHash: BLOCK_HASH,
        logIndex: 0,
        source: "receipt",
        updatedAt: Date.now(),
      },
      localStore
    );

    clearDecryptSessionForContext(sepolia.id, PLAYER_A, sessionStore);
    assert.equal(sessionStore.getItem(keyA), null);
    assert.notEqual(sessionStore.getItem(keyB), null);

    const removed = clearAllDecryptSessions(sessionStore);
    assert.equal(removed, 1);
    assert.equal(sessionStore.getItem(keyB), null);
    assert.equal(sessionStore.getItem("unrelated-key"), "keep-me");
    assert(DECRYPT_SESSION_STORAGE_PREFIX.startsWith("vault-heist:"));

    const recoveredMeta = readPersistedScannerMetadata(identityA, localStore);
    assert.equal(recoveredMeta?.turn, 2);

    const emptyHud = buildEmptyPrivateHudState();
    assert.deepEqual(emptyHud, {
      energy: null,
      loot: null,
      smokeBombUsed: null,
      scannedTurn: null,
      scannedMysteryLoot: null,
      cLootBalance: null,
    });
  });

  it("Scenario 15 & 16: withCancellationAwareRetry never retries manual Lock HUD, account switches, NetworkGuardError, or user rejections", async () => {
    let attempts = 0;
    let manuallyLocked = false;
    let account = PLAYER_A;
    let sleepCalls = 0;

    // 1. User clicks Lock HUD mid-flight during retry backoff
    await assert.rejects(
      () =>
        withCancellationAwareRetry(
          async () => {
            attempts++;
            throw new Error("Transient relayer 502");
          },
          {
            maxAttempts: 3,
            delayMs: 1500,
            isContextValid: () => !manuallyLocked && account === PLAYER_A,
            getCancellationReason: () =>
              manuallyLocked ? "manual_lock" : "account_changed",
            sleepFn: async () => {
              sleepCalls++;
              // Manual Lock HUD occurs during backoff delay
              manuallyLocked = true;
            },
          }
        ),
      (err) => err instanceof DecryptCancelledError && err.reason === "manual_lock"
    );
    assert.equal(attempts, 1);
    assert.equal(sleepCalls, 1);

    // 2. Manual Lock HUD inside first attempt throws DecryptCancelledError immediately with zero retries
    manuallyLocked = false;
    attempts = 0;
    await assert.rejects(
      () =>
        withCancellationAwareRetry(
          async () => {
            attempts++;
            manuallyLocked = true;
            throw new DecryptCancelledError("manual_lock");
          },
          {
            isContextValid: () => !manuallyLocked,
            getCancellationReason: () => "manual_lock",
            sleepFn: async () => {
              throw new Error("Must not sleep after manual Lock HUD");
            },
          }
        ),
      (err) => err instanceof DecryptCancelledError && err.reason === "manual_lock"
    );
    assert.equal(attempts, 1);

    // 3. Account switches before retry -> aborts cleanly with account_changed
    manuallyLocked = false;
    attempts = 0;
    await assert.rejects(
      () =>
        withCancellationAwareRetry(
          async () => {
            attempts++;
            account = PLAYER_B;
            throw new Error("Transient error before switch recognized");
          },
          {
            isContextValid: () => account === PLAYER_A,
            getCancellationReason: () => "account_changed",
            sleepFn: async () => {
              throw new Error("Must not sleep when account switched");
            },
          }
        ),
      (err) =>
        err instanceof DecryptCancelledError && err.reason === "account_changed"
    );
    assert.equal(attempts, 1);

    // 4. NetworkGuardError and user rejections never retry
    attempts = 0;
    await assert.rejects(
      () =>
        withCancellationAwareRetry(
          async () => {
            attempts++;
            throw new NetworkGuardError("wrong_network", "Wrong chain", 1, sepolia.id);
          },
          {
            isContextValid: () => true,
            sleepFn: async () => {
              throw new Error("Must not sleep on NetworkGuardError");
            },
          }
        ),
      NetworkGuardError
    );
    assert.equal(attempts, 1);

    // 5. Genuine transient failure succeeds on retry when context stays valid
    attempts = 0;
    let transientSleeps = 0;
    const recovered = await withCancellationAwareRetry(
      async () => {
        attempts++;
        if (attempts < 2) {
          throw new Error("Temporary relayer timeout");
        }
        return "0xok";
      },
      {
        maxAttempts: 3,
        delayMs: 10,
        isContextValid: () => true,
        sleepFn: async () => {
          transientSleeps++;
        },
      }
    );
    assert.equal(recovered, "0xok");
    assert.equal(attempts, 2);
    assert.equal(transientSleeps, 1);
  });

  it("Scenario 17: preserves cached FHE sessions across Wagmi connecting/reconnecting hydration and clears on disconnect/switch", () => {
    const sessionStore = createMockWebStorage();
    const keyA = getDecryptSessionStorageKey(sepolia.id, PLAYER_A);
    const keyB = getDecryptSessionStorageKey(sepolia.id, PLAYER_B);
    sessionStore.setItem(keyA, JSON.stringify({ signature: "sig-A" }));
    sessionStore.setItem(keyB, JSON.stringify({ signature: "sig-B" }));

    // Initial mount hydration in "reconnecting" MUST NOT clear sessionStorage
    const reconnecting = evaluateWalletDecryptSessionTransition({
      status: "reconnecting",
      isConnected: false,
      address: undefined,
      walletChainId: undefined,
      expectedChainId: sepolia.id,
      configError: null,
      prevIdentity: null,
      manuallyLocked: false,
    });
    assert.equal(reconnecting.action, "preserve_pending_hydration");
    assert.equal(reconnecting.clearAllSessions, false);
    assert.equal(reconnecting.identityVerified, false);
    assert.notEqual(sessionStore.getItem(keyA), null);

    // Connecting transition likewise preserves storage while keeping identity unverified
    const connecting = evaluateWalletDecryptSessionTransition({
      status: "connecting",
      isConnected: false,
      address: undefined,
      walletChainId: sepolia.id,
      expectedChainId: sepolia.id,
      configError: null,
      prevIdentity: null,
      manuallyLocked: false,
    });
    assert.equal(connecting.action, "preserve_pending_hydration");
    assert.equal(connecting.clearAllSessions, false);

    // Same-account reconnect completes -> restores matching session and prunes incompatible sessions
    const restored = evaluateWalletDecryptSessionTransition({
      status: "connected",
      isConnected: true,
      address: PLAYER_A,
      walletChainId: sepolia.id,
      expectedChainId: sepolia.id,
      configError: null,
      prevIdentity: null,
      manuallyLocked: false,
    });
    assert.equal(restored.action, "restore_connected");
    assert.equal(restored.identityVerified, true);
    assert.equal(restored.clearAllSessions, false);
    assert.equal(restored.pruneOtherSessions, true);

    if (restored.pruneOtherSessions) {
      pruneIncompatibleDecryptSessions(sepolia.id, PLAYER_A, sessionStore);
    }
    assert.notEqual(sessionStore.getItem(keyA), null);
    assert.equal(sessionStore.getItem(keyB), null);

    // Account switch while connected -> bumps epoch & clears all sessions
    const switched = evaluateWalletDecryptSessionTransition({
      status: "connected",
      isConnected: true,
      address: PLAYER_B,
      walletChainId: sepolia.id,
      expectedChainId: sepolia.id,
      configError: null,
      prevIdentity: restored.nextPrevIdentity,
      manuallyLocked: true,
    });
    assert.equal(switched.bumpEpoch, true);
    assert.equal(switched.clearAllSessions, true);

    // Explicit disconnect -> clears all sessions
    const disconnected = evaluateWalletDecryptSessionTransition({
      status: "disconnected",
      isConnected: false,
      address: undefined,
      walletChainId: undefined,
      expectedChainId: sepolia.id,
      configError: null,
      prevIdentity: switched.nextPrevIdentity,
      manuallyLocked: false,
    });
    assert.equal(disconnected.action, "clear_disconnected");
    assert.equal(disconnected.clearAllSessions, true);
    assert.equal(disconnected.bumpEpoch, true);
  });

  it("Scenario 18: InFlightSignatureCoordinator prevents stale promises from evicting newer cache entries or clobbering UI state", async () => {
    const coordinator = new InFlightSignatureCoordinator();
    const lockKey = `${sepolia.id}:${PLAYER_A.toLowerCase()}`;

    let currentEpoch = 1;
    let isSigningFlag = false;
    let uiError = null;
    const savedSessions = [];

    let rejectOld;
    let resolveNew;

    // Request 1 starts in epoch 1
    const p1 = coordinator.runOrJoin({
      lockKey,
      capturedEpoch: 1,
      getCurrentEpoch: () => currentEpoch,
      onSigningStart: () => {
        isSigningFlag = true;
        uiError = null;
      },
      onSigningEnd: () => {
        isSigningFlag = false;
      },
      onError: (err) => {
        uiError = err instanceof Error ? err.message : "sign error";
      },
      onSuccess: (s) => savedSessions.push(s),
      execute: () =>
        new Promise((_res, rej) => {
          rejectOld = rej;
        }),
    });

    assert.equal(isSigningFlag, true);
    assert.equal(coordinator.has(lockKey), true);

    // User clicks Lock HUD (epoch bumps & cache cleared) and immediately clicks Unlock again (epoch 2)
    currentEpoch = 2;
    coordinator.clear();

    const p2 = coordinator.runOrJoin({
      lockKey,
      capturedEpoch: 2,
      getCurrentEpoch: () => currentEpoch,
      onSigningStart: () => {
        isSigningFlag = true;
        uiError = null;
      },
      onSigningEnd: () => {
        isSigningFlag = false;
      },
      onError: (err) => {
        uiError = err instanceof Error ? err.message : "sign error";
      },
      onSuccess: (s) => savedSessions.push(s),
      execute: () =>
        new Promise((res) => {
          resolveNew = res;
        }),
    });

    // Older promise p1 rejects AFTER p2 is registered
    rejectOld(new Error("Stale epoch 1 popup closed"));
    await assert.rejects(() => p1, /Stale epoch 1/);

    // p2 MUST still be cached, loading indicator still true, and stale error must NOT clobber UI
    assert.equal(coordinator.has(lockKey), true);
    assert.equal(isSigningFlag, true);
    assert.equal(uiError, null);

    // Concurrent caller in epoch 2 shares p2 instead of spawning a 3rd popup
    const p2Joined = coordinator.runOrJoin({
      lockKey,
      capturedEpoch: 2,
      getCurrentEpoch: () => currentEpoch,
      execute: () => {
        throw new Error("Should have reused existing p2 promise!");
      },
    });
    assert.equal(p2Joined, p2);

    resolveNew({ signature: "sig-2" });
    const res2 = await p2;
    assert.equal(res2.signature, "sig-2");
    assert.equal(isSigningFlag, false);
    assert.equal(coordinator.has(lockKey), false);
    assert.equal(savedSessions.length, 1);
    assert.equal(savedSessions[0].signature, "sig-2");
  });

  it("discards stale in-flight epoch snapshots across disconnect, account switch, chain switch, and Lock HUD", () => {
    const base = {
      epoch: 1,
      isConnected: true,
      address: PLAYER_A,
      chainId: sepolia.id,
    };
    assert.equal(isDecryptEpochCurrent(base, { ...base }), true);
    assert.equal(
      isDecryptEpochCurrent(base, { epoch: 2, isConnected: false, address: null, chainId: undefined }),
      false
    );
    assert.equal(
      isDecryptEpochCurrent(base, { epoch: 2, isConnected: true, address: PLAYER_B, chainId: sepolia.id }),
      false
    );
    assert.equal(
      isDecryptEpochCurrent(base, { epoch: 2, isConnected: true, address: PLAYER_A, chainId: 1 }),
      false
    );
    assert.equal(
      isDecryptEpochCurrent(base, { ...base, epoch: 2 }),
      false
    );
  });

  it("R-05: Post-move private refresh respects manual Lock HUD, avoids unsolicited EIP-712 prompts, and refreshes authorized unlocked HUDs", async () => {
    let promptCalls = 0;
    let decryptCalls = 0;

    // 1. Manually locked HUD -> skips completely, zero prompts, stays locked
    const lockedRes = await runPostMovePrivateRefresh({
      turnResolved: true,
      hasPlayerState: true,
      isManuallyLocked: true,
      decryptPrivate: async () => {
        decryptCalls++;
        promptCalls++;
        return { energy: 80 };
      },
    });
    assert.equal(lockedRes, null);
    assert.equal(decryptCalls, 0);
    assert.equal(promptCalls, 0);

    // 2. Unlocked HUD with NO cached session -> interactive:false prevents wallet prompt cleanly
    const noCacheRes = await runPostMovePrivateRefresh({
      turnResolved: true,
      hasPlayerState: true,
      isManuallyLocked: false,
      decryptPrivate: async (opts) => {
        decryptCalls++;
        assert.equal(opts.force, true);
        assert.equal(opts.interactive, false);
        throw new DecryptCancelledError("interactive_auth_required");
      },
    });
    assert.equal(noCacheRes, null);
    assert.equal(decryptCalls, 1);

    // 3. Unlocked HUD WITH cached session -> force refreshes cleanly with interactive:false
    const unlockedRes = await runPostMovePrivateRefresh({
      turnResolved: true,
      hasPlayerState: true,
      isManuallyLocked: false,
      decryptPrivate: async (opts) => {
        decryptCalls++;
        assert.equal(opts.force, true);
        assert.equal(opts.interactive, false);
        return { energy: 65 };
      },
    });
    assert.deepEqual(unlockedRes, { energy: 65 });
    assert.equal(decryptCalls, 2);

    // 4. Verify useVaultHeist.ts lockHeistMove uses runPostMovePrivateRefresh (not bare { force: true })
    const hookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/hooks/useVaultHeist.ts"),
      "utf8"
    );
    assert.equal(hookSrc.includes("runPostMovePrivateRefresh"), true);
    const bareForceMatches = hookSrc.match(
      /decryptPrivateForSnapshot\(\s*updatedSnapshot\s*,\s*\{\s*force:\s*true\s*,?\s*\}\s*\)/g
    );
    assert.equal(bareForceMatches, null);
  });
});
