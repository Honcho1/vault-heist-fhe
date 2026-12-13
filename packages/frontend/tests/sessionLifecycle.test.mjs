import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, http } from "viem";
import { hardhat, sepolia } from "viem/chains";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import {
  MAX_RETIRED_SESSION_KEYS,
  SessionCoordinator,
  SessionCrossTabUnavailableError,
  SessionLockContentionError,
  acknowledgeUnresolvedSessionOperation,
  archiveRetiredSessionKey,
  calculateSweepableBalance,
  canArchiveRetiredSessionKey,
  classifyOnChainDelegation,
  executeBoundSessionWrite,
  executeMatchAuthorization,
  executeSafeSessionRotation,
  executeSessionFunding,
  executeSessionRevocation,
  executeSessionSweep,
  getLegacySessionPkStorageKey,
  getSessionPkStorageKey,
  getSessionRetiredStorageKey,
  initializeOrLoadSessionAccount,
  inspectRetiredSessionKeyArchive,
  isBoundConfirmationValid,
  isWebLocksAvailable,
  migrateLegacySessionStorage,
  prepareSweepTransaction,
  readPendingSessionOperations,
  readRetiredSessionKeys,
  readStoredSessionMode,
  readStoredSessionPrivateKey,
  reconcilePendingSessionOperations,
  removeRetiredSessionKey,
  upsertPendingSessionOperation,
  writeStoredSessionMode,
  writeStoredSessionPrivateKey,
} from "../src/lib/sessionLifecycle.ts";

const PLAYER_A = "0x1111111111111111111111111111111111111111";
const PLAYER_B = "0x2222222222222222222222222222222222222222";
const CONTRACT_WALLET = "0x5555555555555555555555555555555555555555";
const VAULT_HEIST = "0xE490B54f3B1747CB222d436f376b23816FBe54B3";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const PK_1 =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PK_2 =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PK_3 =
  "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const SESSION_1 = privateKeyToAddress(PK_1);
const SESSION_2 = privateKeyToAddress(PK_2);
const SESSION_3 = privateKeyToAddress(PK_3);
const TX_HASH =
  "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const TX_HASH_2 =
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

function createMockStorage(options = {}) {
  const map = new Map();
  return {
    map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (options.throwOnWrite) {
        throw new Error("QuotaExceededError: simulated full localStorage");
      }
      if (options.corruptReadBack) {
        return;
      }
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function createSharedBrowserWebLocks() {
  const held = new Map();
  return {
    held,
    async request(name, options, callback) {
      while (held.has(name)) {
        if (options?.ifAvailable) {
          return callback(null);
        }
        await held.get(name);
      }
      let release;
      const done = new Promise((res) => {
        release = res;
      });
      held.set(name, done);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
        release();
      }
    },
  };
}

describe("Phase A & B: Session concurrency, journal recovery, chain migration, orphaned revocation & sweep fees", () => {
  it("Scenarios 1, 3, 4: Coordinates across browser tabs via Web Locks, across same-tab instances, and fails closed if Web Locks unavailable", async () => {
    const sharedLocks = createSharedBrowserWebLocks();
    const tabACoord = new SessionCoordinator({ locks: sharedLocks });
    const tabBCoord = new SessionCoordinator({ locks: sharedLocks });
    const tabASecondHookCoord = tabACoord; // Same tab module singleton

    const scope = { chainId: sepolia.id, walletAddress: PLAYER_A };

    let releaseTabA;
    const syncEventsReceived = [];
    const unsubscribe = tabASecondHookCoord.subscribeSessionSync((e) =>
      syncEventsReceived.push(e)
    );

    // Scenario 1: Tab A holds rotation lock while Tab B tries concurrent funding
    const pTabA = tabACoord.runExclusive(
      scope,
      "rotate",
      () =>
        new Promise((resolve) => {
          releaseTabA = resolve;
        })
    );

    await assert.rejects(
      () => tabBCoord.runExclusive(scope, "fund", async () => "should-not-run"),
      SessionLockContentionError
    );

    // Scenario 3: Tab B also blocked from concurrent rotation
    await assert.rejects(
      () => tabBCoord.runExclusive(scope, "rotate", async () => "should-not-run"),
      SessionLockContentionError
    );

    // Scenario 4: Second hook instance in Tab A blocked + receives sync notifications
    await assert.rejects(
      () =>
        tabASecondHookCoord.runExclusive(
          scope,
          "write",
          async () => "blocked-same-tab"
        ),
      SessionLockContentionError
    );

    tabACoord.emitSessionSync({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      reason: "rotated",
      sessionAddress: SESSION_2,
    });
    assert.equal(syncEventsReceived.length, 1);
    assert.equal(syncEventsReceived[0].sessionAddress, SESSION_2);
    unsubscribe();

    releaseTabA("ok");
    assert.equal(await pTabA, "ok");

    // Different chain or wallet is NOT blocked
    const otherChainResult = await tabBCoord.runExclusive(
      { chainId: hardhat.id, walletAddress: PLAYER_A },
      "rotate",
      async () => "hardhat-ok"
    );
    assert.equal(otherChainResult, "hardhat-ok");

    // Destructive operations ("rotate", "sweep") fail closed when Web Locks unavailable
    const noLocksCoord = new SessionCoordinator({ locks: null });
    await assert.rejects(
      () => noLocksCoord.runExclusive(scope, "rotate", async () => "unsafe"),
      SessionCrossTabUnavailableError
    );
    await assert.rejects(
      () => noLocksCoord.runExclusive(scope, "sweep", async () => "unsafe"),
      SessionCrossTabUnavailableError
    );

    // Concurrent initial key creation across two tabs with waitIfLocked:true converges on the same key
    const initStorage = createMockStorage();
    let releaseInitA;
    const initWaitA = new Promise((res) => {
      releaseInitA = res;
    });
    const initTabA = tabACoord.runExclusive(
      scope,
      "init",
      async () => {
        const res = initializeOrLoadSessionAccount({
          chainId: sepolia.id,
          walletAddress: PLAYER_A,
          storage: initStorage,
          generateKey: () => PK_1,
        });
        await initWaitA;
        return res;
      },
      { waitIfLocked: true }
    );
    const initTabB = tabBCoord.runExclusive(
      scope,
      "init",
      async () =>
        initializeOrLoadSessionAccount({
          chainId: sepolia.id,
          walletAddress: PLAYER_A,
          storage: initStorage,
          generateKey: () => PK_2,
        }),
      { waitIfLocked: true }
    );
    releaseInitA();
    const [resInitA, resInitB] = await Promise.all([initTabA, initTabB]);
    assert.equal(resInitA.ok, true);
    assert.equal(resInitB.ok, true);
    assert.equal(resInitA.address, SESSION_1);
    assert.equal(resInitB.address, SESSION_1);
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, initStorage), PK_1);
  });

  it("Scenarios 2 & 6: Mid-rotation balance arrival blocks replacement; rotation archives retired keys and enables late recovery sweep", async () => {
    const storage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storage);

    let onChainKey = SESSION_1;
    let session1Balance = 0n;
    let signerEpoch = 1;

    // Scenario 2: Balance of S1 is 0 before revoke, then incoming 0.005 ETH arrives during revocation!
    const lateFundingResult = await executeSafeSessionRotation({
      expectedChainId: sepolia.id,
      currentSessionAddress: SESSION_1,
      currentPrivateKey: PK_1,
      storage,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getSignerEpoch: () => signerEpoch,
      readOnChainSessionKey: async () => onChainKey,
      getSessionBalance: async () => session1Balance,
      prepareSweep: async () => ({
        gasLimit: 21_000n,
        feeParams: {
          type: "eip1559",
          maxFeePerGas: 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        },
        reservedFee: 210_000_000_000_000n,
        sweepableAmount: 4_790_000_000_000_000n,
        isContractRecipient: false,
      }),
      revokeOnChain: async () => {
        onChainKey = ZERO_ADDR;
        signerEpoch += 1;
        // Late incoming funding lands on S1 during revocation
        session1Balance = 5_000_000_000_000_000n;
        return {
          revoked: true,
          alreadyRevoked: false,
          hash: TX_HASH,
          onChainSessionKey: ZERO_ADDR,
        };
      },
      generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
      persistNewKey: (w, pk) =>
        writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
      onRotationCommitted: () => {
        throw new Error("Must NOT overwrite key when late funding arrived");
      },
    });

    assert.equal(lateFundingResult.rotated, false);
    if (!lateFundingResult.rotated) {
      assert.equal(lateFundingResult.reason, "funds_remaining_sweep_required");
    }
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);

    // Scenario 6: After legitimate 0 ETH rotation (with nonce check), PK_1 is archived as retired recoverable key
    session1Balance = 0n;
    const rotated = await executeSafeSessionRotation({
      expectedChainId: sepolia.id,
      currentSessionAddress: SESSION_1,
      currentPrivateKey: PK_1,
      storage,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getSignerEpoch: () => signerEpoch,
      readOnChainSessionKey: async () => ZERO_ADDR,
      getSessionBalance: async () => 0n,
      getTransactionCount: async () => 2,
      reconcilePendingOps: async () => [],
      prepareSweep: async () => ({
        gasLimit: 21_000n,
        feeParams: {
          type: "eip1559",
          maxFeePerGas: 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        },
        reservedFee: 210_000_000_000_000n,
        sweepableAmount: 0n,
        isContractRecipient: false,
      }),
      revokeOnChain: async () => ({
        revoked: true,
        alreadyRevoked: true,
        onChainSessionKey: ZERO_ADDR,
      }),
      generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
      persistNewKey: (w, pk) =>
        writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
      onRotationCommitted: () => {},
    });
    assert.equal(rotated.rotated, true);
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_2);

    const retired = readRetiredSessionKeys(sepolia.id, PLAYER_A, storage);
    assert.equal(retired.length, 1);
    assert.equal(retired[0].address, SESSION_1);
    assert.equal(retired[0].privateKey, PK_1);

    // Late ETH lands on retired key SESSION_1 -> user recovers via sweep and clears retired entry once zeroed
    let recoveredBalance = 5_000_000_000_000_000n;
    const retiredAccount = privateKeyToAccount(retired[0].privateKey);
    assert.equal(retiredAccount.address, SESSION_1);
    const sweepRes = await executeSessionSweep({
      expectedChainId: sepolia.id,
      sessionAddress: retiredAccount.address,
      sessionOwnerAddress: PLAYER_A,
      userConfirmed: true,
      storage,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getSessionBalance: async () => recoveredBalance,
      prepareSweep: async () => ({
        gasLimit: 21_000n,
        feeParams: {
          type: "eip1559",
          maxFeePerGas: 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        },
        reservedFee: 210_000_000_000_000n,
        sweepableAmount: 4_790_000_000_000_000n,
        isContractRecipient: false,
      }),
      sendSweepTx: async () => TX_HASH_2,
      waitForReceipt: async () => {
        recoveredBalance = 0n;
        return { status: "success" };
      },
    });
    assert.equal(sweepRes.swept, true);
    removeRetiredSessionKey(sepolia.id, PLAYER_A, SESSION_1, storage);
    assert.equal(readRetiredSessionKeys(sepolia.id, PLAYER_A, storage).length, 0);

    // Also verify pending nonce mismatch aborts rotation and preserves key
    assert.equal(archiveRetiredSessionKey({
      privateKey: PK_2,
      address: SESSION_2,
      chainId: sepolia.id,
      ownerAddress: PLAYER_A,
      retiredAt: Date.now(),
      reason: "rotated",
    }, storage), true);
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_2,
          currentPrivateKey: PK_2,
          storage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          getTransactionCount: async (_addr, tag) => (tag === "pending" ? 3 : 2),
          prepareSweep: async () => {
            throw new Error("not called");
          },
          revokeOnChain: async () => ({
            revoked: true,
            alreadyRevoked: true,
            onChainSessionKey: ZERO_ADDR,
          }),
          generateReplacementKey: () => ({ privateKey: PK_3, address: SESSION_3 }),
          persistNewKey: () => true,
          onRotationCommitted: () => {},
        }),
      /unconfirmed pending transactions/
    );
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_2);
  });

  it("Scenario 5: Reload with unresolved funding operation blocks rotation until receipt is reconciled", async () => {
    const storage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storage);

    upsertPendingSessionOperation(
      {
        operationId: "fund:reload-test",
        kind: "fund",
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        sessionAddress: SESSION_1,
        status: "submitted",
        txHash: TX_HASH,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      },
      storage
    );

    let receiptReady = false;
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_1,
          currentPrivateKey: PK_1,
          storage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          reconcilePendingOps: (wallet) =>
            reconcilePendingSessionOperations({
              chainId: sepolia.id,
              walletAddress: wallet,
              storage,
              getTransactionReceipt: async () =>
                receiptReady ? { status: "success" } : null,
            }),
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => ({
            revoked: true,
            alreadyRevoked: true,
            onChainSessionKey: ZERO_ADDR,
          }),
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: (w, pk) =>
            writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
          onRotationCommitted: () => {},
        }),
      /unresolved funding/i
    );
    assert.equal(readPendingSessionOperations(sepolia.id, PLAYER_A, storage).length, 1);

    // Once funding receipt confirms on chain, reconciliation clears journal and rotation proceeds
    receiptReady = true;
    const res = await executeSafeSessionRotation({
      expectedChainId: sepolia.id,
      currentSessionAddress: SESSION_1,
      currentPrivateKey: PK_1,
      storage,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      readOnChainSessionKey: async () => ZERO_ADDR,
      getSessionBalance: async () => 0n,
      reconcilePendingOps: (wallet) =>
        reconcilePendingSessionOperations({
          chainId: sepolia.id,
          walletAddress: wallet,
          storage,
          getTransactionReceipt: async () => ({ status: "success" }),
        }),
      prepareSweep: async () => {
        throw new Error("unused");
      },
      revokeOnChain: async () => ({
        revoked: true,
        alreadyRevoked: true,
        onChainSessionKey: ZERO_ADDR,
      }),
      generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
      persistNewKey: (w, pk) =>
        writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
      onRotationCommitted: () => {},
    });
    assert.equal(res.rotated, true);
    assert.equal(readPendingSessionOperations(sepolia.id, PLAYER_A, storage).length, 0);
  });

  it("Scenario 7: Fails closed when initial localStorage persistence throws or read-back verification fails", () => {
    const fullStorage = createMockStorage({ throwOnWrite: true });
    const res1 = initializeOrLoadSessionAccount({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: fullStorage,
      generateKey: () => PK_1,
    });
    assert.equal(res1.ok, false);
    assert.equal(res1.address, null);
    assert.equal(res1.privateKey, null);
    assert.match(res1.error, /full or blocked/i);

    const silentFailStorage = createMockStorage({ corruptReadBack: true });
    const res2 = initializeOrLoadSessionAccount({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: silentFailStorage,
      generateKey: () => PK_1,
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.address, null);
  });

  it("Scenario 8: Chain-scoped v2 migration isolates Hardhat & Sepolia while preserving legacy v1 keys across both chains", () => {
    const storage = createMockStorage();
    // Pre-existing legacy v1 key & mode from before v2 upgrade
    storage.setItem(getLegacySessionPkStorageKey(PLAYER_A), PK_1);
    storage.setItem(`vault-heist:session-mode:v1:${PLAYER_A.toLowerCase()}`, "true");

    // Migrating for Sepolia copies PK_1 into v2:11155111 AND keeps legacy v1 intact
    const sepoliaMigration = migrateLegacySessionStorage({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage,
    });
    assert.equal(sepoliaMigration.migrated, true);
    assert.equal(sepoliaMigration.privateKey, PK_1);
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);
    assert.equal(readStoredSessionMode(sepolia.id, PLAYER_A, storage), true);
    assert.equal(storage.getItem(getLegacySessionPkStorageKey(PLAYER_A)), PK_1);

    // Rotating on Hardhat writes v2:31337 without touching v2:11155111 (Sepolia ETH preserved!)
    writeStoredSessionPrivateKey(hardhat.id, PLAYER_A, PK_2, storage);
    writeStoredSessionMode(hardhat.id, PLAYER_A, false, storage);

    assert.notEqual(
      getSessionPkStorageKey(sepolia.id, PLAYER_A),
      getSessionPkStorageKey(hardhat.id, PLAYER_A)
    );
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);
    assert.equal(readStoredSessionPrivateKey(hardhat.id, PLAYER_A, storage), PK_2);

    // Calling migration when v2 already exists MUST NOT overwrite existing v2
    const hardhatNoOverwrite = migrateLegacySessionStorage({
      chainId: hardhat.id,
      walletAddress: PLAYER_A,
      storage,
    });
    assert.equal(hardhatNoOverwrite.migrated, false);
    assert.equal(hardhatNoOverwrite.privateKey, PK_2);
  });

  it("Scenario 9: Stale createMatch/joinMatch authorization aborts if session is revoked or rotated during async funding", async () => {
    let signerEpoch = 1;
    let useSession = true;
    let sessionAddr = SESSION_1;
    let submittedCalls = 0;

    await assert.rejects(
      () =>
        executeMatchAuthorization({
          expectedChainId: sepolia.id,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getSessionSnapshot: () => ({
            chainId: sepolia.id,
            ownerAddress: PLAYER_A,
            useSessionKey: useSession,
            sessionAddress: sessionAddr,
            signerEpoch,
          }),
          fundSessionIfNeededUnlocked: async () => {
            // Simulate Tab B revoking & disabling session key during async MetaMask funding
            useSession = false;
            signerEpoch = 2;
            sessionAddr = SESSION_2;
          },
          submitMatchTx: async () => {
            submittedCalls++;
            return TX_HASH;
          },
        }),
      /revoked, rotated, or changed/i
    );
    assert.equal(submittedCalls, 0);

    // When session state stays stable across funding, live session key is authorized
    const okRes = await executeMatchAuthorization({
      expectedChainId: sepolia.id,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getSessionSnapshot: () => ({
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        useSessionKey: true,
        sessionAddress: SESSION_2,
        signerEpoch: 2,
      }),
      fundSessionIfNeededUnlocked: async () => {},
      submitMatchTx: async ({ sessionKeyArg }) => {
        submittedCalls++;
        assert.equal(sessionKeyArg, SESSION_2);
        return TX_HASH;
      },
      waitForReceipt: async () => ({ status: "success" }),
    });
    assert.equal(submittedCalls, 1);
    assert.equal(okRes.sessionKeyArg, SESSION_2);
  });

  it("Scenarios 10 & 20: Enables revocation of orphaned/different on-chain keys and rejects if account switches during final readOnChainSessionKey verification", async () => {
    assert.equal(classifyOnChainDelegation(ZERO_ADDR, SESSION_1, true), "none");
    assert.equal(
      classifyOnChainDelegation(SESSION_1, SESSION_1, true),
      "local_authorized"
    );
    // Different/lost key with null local session still classifies as other_authorized
    assert.equal(
      classifyOnChainDelegation(SESSION_2, null, true),
      "other_authorized"
    );
    assert.equal(classifyOnChainDelegation(null, SESSION_1, false), "unknown");

    // Scenario 10: Orphaned on-chain key SESSION_2 revokes cleanly without local PK_2
    let onChainKey = SESSION_2;
    let revokedCallbacks = 0;
    const orphanRes = await executeSessionRevocation({
      expectedChainId: sepolia.id,
      vaultHeistAddress: VAULT_HEIST,
      sessionAddressForJournal: null,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      readOnChainSessionKey: async () => onChainKey,
      submitRevokeTx: async () => TX_HASH,
      waitForReceipt: async () => {
        onChainKey = ZERO_ADDR;
        return { status: "success" };
      },
      onRevocationConfirmed: () => {
        revokedCallbacks++;
      },
    });
    assert.equal(orphanRes.revoked, true);
    assert.equal(revokedCallbacks, 1);

    // Scenario 20 (F-13): Account switches DURING final readOnChainSessionKey RPC call
    onChainKey = SESSION_1;
    let activeAccount = PLAYER_A;
    let readCallCount = 0;
    let postSwitchConfirmed = 0;
    await assert.rejects(
      () =>
        executeSessionRevocation({
          expectedChainId: sepolia.id,
          vaultHeistAddress: VAULT_HEIST,
          getValidatedContext: () => ({
            account: activeAccount,
            chainId: sepolia.id,
          }),
          readOnChainSessionKey: async () => {
            readCallCount++;
            if (readCallCount === 2) {
              // Wallet switched during the final post-receipt RPC check
              activeAccount = PLAYER_B;
              return ZERO_ADDR;
            }
            return onChainKey;
          },
          submitRevokeTx: async () => TX_HASH,
          waitForReceipt: async () => ({ status: "success" }),
          onRevocationConfirmed: () => {
            postSwitchConfirmed++;
          },
        }),
      /final revocation verification/
    );
    assert.equal(postSwitchConfirmed, 0);
  });

  it("Scenarios 11, 12, 13: Real Viem prepareSweepTransaction enforces EIP-1559 fee pairs, legacy gasPrice fallback, circular gas convergence, and rejects failed contract-wallet estimation", async () => {
    // Scenario 11: EIP-1559 via Viem client + contract-wallet bytecode (>21k gas, 20% buffer)
    const eip1559EstCalls = [];
    const eip1559Client = createPublicClient({
      chain: sepolia,
      transport: http("https://rpc.example.invalid", {
        fetchFn: async (_url, init) => {
          const req = JSON.parse(String(init.body));
          let result = "0x0";
          if (req.method === "eth_getBlockByNumber") {
            result = {
              baseFeePerGas: "0x3b9aca00", // 1 gwei
              gasLimit: "0x1c9c380",
              number: "0x10",
            };
          } else if (req.method === "eth_maxPriorityFeePerGas") {
            result = "0x59682f00"; // 1.5 gwei
          } else if (req.method === "eth_getCode") {
            result = "0x6080604052"; // Contract wallet bytecode
          } else if (req.method === "eth_estimateGas") {
            eip1559EstCalls.push(BigInt(req.params[0].value ?? "0x0"));
            result = "0x88b8"; // 35,000 gas
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    });

    const balance = 5_000_000_000_000_000n; // 0.005 ETH
    const preparedEip1559 = await prepareSweepTransaction({
      from: SESSION_1,
      to: CONTRACT_WALLET,
      balance,
      estimateGas: ({ from, to, value }) =>
        eip1559Client.estimateGas({ account: from, to, value }),
      estimateFeesPerGas: () => eip1559Client.estimateFeesPerGas(),
      getGasPrice: () => eip1559Client.getGasPrice(),
      getBytecode: (address) => eip1559Client.getBytecode({ address }),
    });

    assert.equal(preparedEip1559.feeParams.type, "eip1559");
    assert.ok(preparedEip1559.feeParams.maxPriorityFeePerGas > 0n);
    assert.ok(
      preparedEip1559.feeParams.maxPriorityFeePerGas <=
        preparedEip1559.feeParams.maxFeePerGas
    );
    assert.equal(preparedEip1559.isContractRecipient, true);
    // 35,000 * 1.20 = 42,000
    assert.equal(preparedEip1559.gasLimit, 42_000n);
    assert.equal(
      preparedEip1559.sweepableAmount + preparedEip1559.reservedFee,
      balance
    );
    // Bounded re-estimation re-ran with exact sweepableAmount on pass 2
    assert.equal(eip1559EstCalls.length, 2);
    assert.equal(eip1559EstCalls[1], preparedEip1559.sweepableAmount);

    // Scenario 12: Legacy chain RPC without baseFeePerGas falls back purely to gasPrice
    const legacyClient = createPublicClient({
      chain: sepolia,
      transport: http("https://rpc.example.invalid", {
        fetchFn: async (_url, init) => {
          const req = JSON.parse(String(init.body));
          let result = "0x0";
          if (req.method === "eth_getBlockByNumber") {
            // Legacy block without baseFeePerGas triggers legacy fallback in estimateFeesPerGas
            result = { gasLimit: "0x1c9c380", number: "0x10" };
          } else if (req.method === "eth_gasPrice") {
            result = "0x77359400"; // 2 gwei
          } else if (req.method === "eth_getCode") {
            result = "0x"; // EOA
          } else if (req.method === "eth_estimateGas") {
            result = "0x5208"; // 21,000
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    });

    const preparedLegacy = await prepareSweepTransaction({
      from: SESSION_1,
      to: PLAYER_A,
      balance,
      estimateGas: ({ from, to, value }) =>
        legacyClient.estimateGas({ account: from, to, value }),
      estimateFeesPerGas: () => legacyClient.estimateFeesPerGas(),
      getGasPrice: () => legacyClient.getGasPrice(),
      getBytecode: (address) => legacyClient.getBytecode({ address }),
    });
    assert.equal(preparedLegacy.feeParams.type, "legacy");
    assert.equal("maxFeePerGas" in preparedLegacy.feeParams, false);
    assert.equal(preparedLegacy.gasLimit, 21_000n);
    assert.equal(preparedLegacy.sweepableAmount + preparedLegacy.reservedFee, balance);

    // Scenario 13: Contract-wallet estimateGas failure MUST throw instead of 21,000 fallback
    await assert.rejects(
      () =>
        prepareSweepTransaction({
          from: SESSION_1,
          to: CONTRACT_WALLET,
          balance,
          estimateGas: async () => {
            throw new Error("execution reverted inside contract receive()");
          },
          estimateFeesPerGas: async () => ({
            maxFeePerGas: 10_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
          getGasPrice: async () => 10_000_000_000n,
          getBytecode: async () => "0x6080604052",
        }),
      /Unable to safely estimate sweep gas.*contract wallet/i
    );
  });

  it("Scenario 14: Invalidates sweep/dust confirmations across account, chain, or session key changes", async () => {
    const confirmation = {
      account: PLAYER_A,
      chainId: sepolia.id,
      sessionAddress: SESSION_1,
    };
    assert.equal(
      isBoundConfirmationValid(confirmation, {
        account: PLAYER_A,
        chainId: sepolia.id,
        sessionAddress: SESSION_1,
      }),
      true
    );
    assert.equal(
      isBoundConfirmationValid(confirmation, {
        account: PLAYER_B,
        chainId: sepolia.id,
        sessionAddress: SESSION_1,
      }),
      false
    );
    assert.equal(
      isBoundConfirmationValid(confirmation, {
        account: PLAYER_A,
        chainId: hardhat.id,
        sessionAddress: SESSION_1,
      }),
      false
    );
    assert.equal(
      isBoundConfirmationValid(confirmation, {
        account: PLAYER_A,
        chainId: sepolia.id,
        sessionAddress: SESSION_2,
      }),
      false
    );

    // Owner mismatch aborts executeSessionSweep even if called directly
    await assert.rejects(
      () =>
        executeSessionSweep({
          expectedChainId: sepolia.id,
          sessionAddress: SESSION_1,
          sessionOwnerAddress: PLAYER_A,
          userConfirmed: true,
          getValidatedContext: () => ({ account: PLAYER_B, chainId: sepolia.id }),
          getSessionBalance: async () => 5_000_000_000_000_000n,
          prepareSweep: async () => {
            throw new Error("unused");
          },
          sendSweepTx: async () => TX_HASH,
          waitForReceipt: async () => ({ status: "success" }),
        }),
      /does not match/
    );
  });

  it("Scenario 19: Session-bound submitMove refuses mismatched main-wallet fallback while preserving normal main-wallet moves", async () => {
    let mainWalletCalls = 0;
    let sessionCalls = 0;

    // 1. Encrypted for SESSION_1 -> revoked on-chain before broadcast -> MUST abort (no main-wallet fallback)
    await assert.rejects(
      () =>
        executeBoundSessionWrite({
          expectedChainId: sepolia.id,
          minSessionGasBalance: 200_000_000_000_000n,
          expectedSignerAddress: SESSION_1,
          allowMainWalletFallback: false,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getLiveSessionState: () => ({
            useSessionKey: true,
            sessionAddress: SESSION_1,
            signerEpoch: 1,
          }),
          readSessionBalance: async () => 5_000_000_000_000_000n,
          readOnChainSessionKey: async () => ZERO_ADDR,
          submitWithSession: async () => {
            sessionCalls++;
            return TX_HASH;
          },
          submitWithMainWallet: async () => {
            mainWalletCalls++;
            return TX_HASH;
          },
        }),
      /revoked on-chain.*mismatched proof/i
    );
    assert.equal(sessionCalls, 0);
    assert.equal(mainWalletCalls, 0);

    // 2. Encrypted for SESSION_1 -> rotated to SESSION_2 before broadcast -> MUST abort
    await assert.rejects(
      () =>
        executeBoundSessionWrite({
          expectedChainId: sepolia.id,
          minSessionGasBalance: 200_000_000_000_000n,
          expectedSignerAddress: SESSION_1,
          allowMainWalletFallback: false,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getLiveSessionState: () => ({
            useSessionKey: true,
            sessionAddress: SESSION_2,
            signerEpoch: 2,
          }),
          readSessionBalance: async () => 5_000_000_000_000_000n,
          readOnChainSessionKey: async () => SESSION_2,
          submitWithSession: async () => {
            sessionCalls++;
            return TX_HASH;
          },
          submitWithMainWallet: async () => {
            mainWalletCalls++;
            return TX_HASH;
          },
        }),
      /no longer active/i
    );
    assert.equal(mainWalletCalls, 0);

    // 3. Move encrypted for main wallet -> succeeds via main wallet
    const mainRes = await executeBoundSessionWrite({
      expectedChainId: sepolia.id,
      minSessionGasBalance: 200_000_000_000_000n,
      expectedSignerAddress: PLAYER_A,
      allowMainWalletFallback: true,
      forceMainWallet: true,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getLiveSessionState: () => ({
        useSessionKey: false,
        sessionAddress: SESSION_1,
        signerEpoch: 1,
      }),
      readSessionBalance: async () => 0n,
      readOnChainSessionKey: async () => ZERO_ADDR,
      submitWithSession: async () => TX_HASH,
      submitWithMainWallet: async () => {
        mainWalletCalls++;
        return TX_HASH_2;
      },
      waitForReceipt: async () => ({ status: "success" }),
    });
    assert.equal(mainRes.signerMode, "wallet");
    assert.equal(mainWalletCalls, 1);
  });

  it("Scenario 21: Verifies funding receipt success and tracks unresolved funding receipts safely in journal", async () => {
    const storage = createMockStorage();

    // 1. Reverted funding receipt fails and clears journal
    await assert.rejects(
      () =>
        executeSessionFunding({
          expectedChainId: sepolia.id,
          sessionAddress: SESSION_1,
          minBalance: 2_000_000_000_000_000n,
          topUpAmount: 5_000_000_000_000_000n,
          storage,
          operationId: "fund-revert",
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getSignerEpoch: () => 1,
          getSessionBalance: async () => 0n,
          sendFundingTx: async () => TX_HASH,
          waitForReceipt: async () => ({ status: "reverted" }),
        }),
      /reverted/
    );
    assert.equal(readPendingSessionOperations(sepolia.id, PLAYER_A, storage).length, 0);

    // 2. Unverifiable receipt (RPC timeout) retains status="unknown" in journal for recovery
    await assert.rejects(
      () =>
        executeSessionFunding({
          expectedChainId: sepolia.id,
          sessionAddress: SESSION_1,
          minBalance: 2_000_000_000_000_000n,
          topUpAmount: 5_000_000_000_000_000n,
          storage,
          operationId: "fund-timeout",
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getSignerEpoch: () => 1,
          getSessionBalance: async () => 0n,
          sendFundingTx: async () => TX_HASH,
          waitForReceipt: async () => {
            throw new Error("RPC timeout waiting for receipt");
          },
        }),
      /Unable to verify session funding receipt/
    );
    const unresolved = readPendingSessionOperations(sepolia.id, PLAYER_A, storage);
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].status, "unknown");
    assert.equal(unresolved[0].txHash, TX_HASH);

    // Sanity check calculateSweepableBalance
    assert.deepEqual(
      calculateSweepableBalance(5_000_000_000_000_000n, 21_000n, 10_000_000_000n),
      {
        sweepableAmount: 4_790_000_000_000_000n,
        reservedFee: 210_000_000_000_000n,
      }
    );
  });

  it("R-01: Source-aware same-tab sync allows authorized-key rotation to succeed without self-epoch double bump", async () => {
    const sharedLocks = createSharedBrowserWebLocks();
    const coordinator = new SessionCoordinator({ locks: sharedLocks });
    const storage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storage);

    let hook1Epoch = 1;
    let hook1SyncTriggers = 0;
    let hook2SyncTriggers = 0;
    let onChainKey = SESSION_1;

    const unsub1 = coordinator.subscribeSessionSync(
      () => {
        hook1Epoch += 1;
        hook1SyncTriggers += 1;
      },
      { ignoreSourceId: "hook-1" }
    );
    const unsub2 = coordinator.subscribeSessionSync(
      () => {
        hook2SyncTriggers += 1;
      },
      { ignoreSourceId: "hook-2" }
    );

    try {
      const rotationRes = await coordinator.runExclusive(
        { chainId: sepolia.id, walletAddress: PLAYER_A },
        "rotate",
        () =>
          executeSafeSessionRotation({
            expectedChainId: sepolia.id,
            currentSessionAddress: SESSION_1,
            currentPrivateKey: PK_1,
            storage,
            getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
            getSignerEpoch: () => hook1Epoch,
            readOnChainSessionKey: async () => onChainKey,
            getSessionBalance: async () => 0n,
            prepareSweep: async () => {
              throw new Error("unused");
            },
            revokeOnChain: () =>
              executeSessionRevocation({
                expectedChainId: sepolia.id,
                vaultHeistAddress: VAULT_HEIST,
                storage,
                getValidatedContext: () => ({
                  account: PLAYER_A,
                  chainId: sepolia.id,
                }),
                readOnChainSessionKey: async () => onChainKey,
                submitRevokeTx: async () => TX_HASH,
                waitForReceipt: async () => {
                  onChainKey = ZERO_ADDR;
                  return { status: "success" };
                },
                onRevocationConfirmed: () => {
                  hook1Epoch += 1;
                  coordinator.emitSessionSync({
                    chainId: sepolia.id,
                    walletAddress: PLAYER_A,
                    reason: "revoked",
                    sourceId: "hook-1",
                  });
                },
              }),
            generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
            persistNewKey: (w, pk) =>
              writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
            onRotationCommitted: ({ address: nextAddr }) => {
              hook1Epoch += 1;
              coordinator.emitSessionSync({
                chainId: sepolia.id,
                walletAddress: PLAYER_A,
                reason: "rotated",
                sessionAddress: nextAddr,
                sourceId: "hook-1",
              });
            },
          })
      );

      assert.equal(rotationRes.rotated, true);
      assert.equal(hook1SyncTriggers, 0);
      assert.equal(hook2SyncTriggers, 2);
      assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_2);

      // Genuine external sync event (from hook-2) during revocation STILL triggers external-change abort
      onChainKey = SESSION_2;
      await assert.rejects(
        () =>
          coordinator.runExclusive(
            { chainId: sepolia.id, walletAddress: PLAYER_A },
            "rotate",
            () =>
              executeSafeSessionRotation({
                expectedChainId: sepolia.id,
                currentSessionAddress: SESSION_2,
                currentPrivateKey: PK_2,
                storage,
                getValidatedContext: () => ({
                  account: PLAYER_A,
                  chainId: sepolia.id,
                }),
                getSignerEpoch: () => hook1Epoch,
                readOnChainSessionKey: async () => onChainKey,
                getSessionBalance: async () => 0n,
                prepareSweep: async () => {
                  throw new Error("unused");
                },
                revokeOnChain: async () => {
                  onChainKey = ZERO_ADDR;
                  hook1Epoch += 1;
                  // External source hook-2 notifies hook-1 mid-flight!
                  coordinator.emitSessionSync({
                    chainId: sepolia.id,
                    walletAddress: PLAYER_A,
                    reason: "external_override",
                    sourceId: "hook-2",
                  });
                  return {
                    revoked: true,
                    alreadyRevoked: false,
                    hash: TX_HASH_2,
                    onChainSessionKey: ZERO_ADDR,
                  };
                },
                generateReplacementKey: () => ({
                  privateKey: PK_3,
                  address: SESSION_3,
                }),
                persistNewKey: (w, pk) =>
                  writeStoredSessionPrivateKey(sepolia.id, w, pk, storage),
                onRotationCommitted: () => {},
              })
          ),
        /changed externally/i
      );
      assert.equal(hook1SyncTriggers, 1);
    } finally {
      unsub1();
      unsub2();
    }
  });

  it("R-02: Enforces archive capacity (20/20 max), duplicate updates, corrupted JSON protection, quota failures, and post-archive persistence failures", async () => {
    const makePk = (n) =>
      `0x${n.toString(16).padStart(64, "a")}`;

    const storage = createMockStorage();
    // 1. Archive 19 distinct keys cleanly
    for (let i = 1; i <= 19; i++) {
      const pk = makePk(i);
      const ok = archiveRetiredSessionKey(
        {
          privateKey: pk,
          address: privateKeyToAddress(pk),
          chainId: sepolia.id,
          ownerAddress: PLAYER_A,
          retiredAt: 1000 + i,
          reason: "rotated",
        },
        storage
      );
      assert.equal(ok, true);
    }

    // 2. Archiving the 20th distinct retired key succeeds
    const pk20 = makePk(20);
    const addr20 = privateKeyToAddress(pk20);
    assert.equal(
      archiveRetiredSessionKey(
        {
          privateKey: pk20,
          address: addr20,
          chainId: sepolia.id,
          ownerAddress: PLAYER_A,
          retiredAt: 1020,
          reason: "rotated",
        },
        storage
      ),
      true
    );
    assert.equal(
      readRetiredSessionKeys(sepolia.id, PLAYER_A, storage).length,
      MAX_RETIRED_SESSION_KEYS
    );

    // 3. Duplicate key archival at 20/20 capacity succeeds in-place without evicting anything
    assert.equal(
      canArchiveRetiredSessionKey({
        chainId: sepolia.id,
        walletAddress: PLAYER_A,
        candidateAddress: addr20,
        storage,
      }).ok,
      true
    );
    assert.equal(
      archiveRetiredSessionKey(
        {
          privateKey: pk20,
          address: addr20,
          chainId: sepolia.id,
          ownerAddress: PLAYER_A,
          retiredAt: 2020,
          reason: "rotated",
        },
        storage
      ),
      true
    );
    assert.equal(
      readRetiredSessionKeys(sepolia.id, PLAYER_A, storage).length,
      MAX_RETIRED_SESSION_KEYS
    );

    // 4. Attempting to archive the 21st distinct key fails closed AND blocks rotation BEFORE calling revokeOnChain
    const pk21 = makePk(21);
    const addr21 = privateKeyToAddress(pk21);
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, pk21, storage);
    assert.equal(
      archiveRetiredSessionKey(
        {
          privateKey: pk21,
          address: addr21,
          chainId: sepolia.id,
          ownerAddress: PLAYER_A,
          retiredAt: 1021,
          reason: "rotated",
        },
        storage
      ),
      false
    );

    let revokeCalls = 0;
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: addr21,
          currentPrivateKey: pk21,
          storage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => addr21,
          getSessionBalance: async () => 0n,
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => {
            revokeCalls++;
            return {
              revoked: true,
              alreadyRevoked: false,
              hash: TX_HASH,
              onChainSessionKey: ZERO_ADDR,
            };
          },
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: () => true,
          onRotationCommitted: () => {},
        }),
      /capacity \(20\/20\)/i
    );
    assert.equal(revokeCalls, 0);
    assert.equal(
      readRetiredSessionKeys(sepolia.id, PLAYER_A, storage).length,
      MAX_RETIRED_SESSION_KEYS
    );
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), pk21);

    // 5. Corrupted archive JSON fails closed WITHOUT overwriting raw storage
    const corruptedStorage = createMockStorage();
    const archiveKey = getSessionRetiredStorageKey(sepolia.id, PLAYER_A);
    corruptedStorage.setItem(archiveKey, "{corrupted-json");
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, corruptedStorage);
    assert.equal(
      inspectRetiredSessionKeyArchive(sepolia.id, PLAYER_A, corruptedStorage)
        .ok,
      false
    );
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_1,
          currentPrivateKey: PK_1,
          storage: corruptedStorage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => {
            throw new Error("should abort pre-flight");
          },
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: () => true,
          onRotationCommitted: () => {},
        }),
      /corrupted JSON/i
    );
    assert.equal(corruptedStorage.getItem(archiveKey), "{corrupted-json");

    // 6. Storage quota failure during archival preserves active key & archive; replacement-key persistence failure after archival preserves active key & archive
    const partialQuotaStorage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, partialQuotaStorage);
    const originalSetItem = partialQuotaStorage.setItem.bind(partialQuotaStorage);
    let failArchiveWrites = true;
    partialQuotaStorage.setItem = (k, v) => {
      if (failArchiveWrites && k.includes("session-retired")) {
        throw new Error("QuotaExceededError");
      }
      originalSetItem(k, v);
    };
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_1,
          currentPrivateKey: PK_1,
          storage: partialQuotaStorage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => ({
            revoked: true,
            alreadyRevoked: true,
            onChainSessionKey: ZERO_ADDR,
          }),
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: () => true,
          onRotationCommitted: () => {},
        }),
      /Failed to archive/i
    );
    assert.equal(
      readStoredSessionPrivateKey(sepolia.id, PLAYER_A, partialQuotaStorage),
      PK_1
    );

    // Now archive succeeds, but replacement-key persistence fails -> active PK_1 & retired PK_1 both preserved
    failArchiveWrites = false;
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_1,
          currentPrivateKey: PK_1,
          storage: partialQuotaStorage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => ({
            revoked: true,
            alreadyRevoked: true,
            onChainSessionKey: ZERO_ADDR,
          }),
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: () => false,
          onRotationCommitted: () => {
            throw new Error("Must not commit when replacement persistence fails");
          },
        }),
      /Failed to persist and verify replacement/i
    );
    assert.equal(
      readStoredSessionPrivateKey(sepolia.id, PLAYER_A, partialQuotaStorage),
      PK_1
    );
    assert.equal(
      readRetiredSessionKeys(sepolia.id, PLAYER_A, partialQuotaStorage).length,
      1
    );
  });

  it("R-03: Fails closed on all ephemeral session mutations without Web Locks while preserving stored keys, main-wallet gameplay, and emergency revocation", async () => {
    const noLocksCoord = new SessionCoordinator({ locks: null });
    assert.equal(isWebLocksAvailable(null), false);
    const scope = { chainId: sepolia.id, walletAddress: PLAYER_A };
    const storage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storage);

    for (const op of [
      "init",
      "migrate",
      "fund",
      "write",
      "authorize_match",
      "rotate",
      "sweep",
      "journal",
    ]) {
      await assert.rejects(
        () => noLocksCoord.runExclusive(scope, op, async () => "unsafe"),
        SessionCrossTabUnavailableError
      );
    }

    // Existing stored key untouched
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);

    // Emergency main-wallet revocation IS permitted without Web Locks (and runs with zero unlocked storage writes)
    let onChainKey = SESSION_1;
    let revokeConfirmed = 0;
    const revokeRes = await noLocksCoord.runExclusive(scope, "revoke", () =>
      executeSessionRevocation({
        expectedChainId: sepolia.id,
        vaultHeistAddress: VAULT_HEIST,
        storage: null,
        getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
        readOnChainSessionKey: async () => onChainKey,
        submitRevokeTx: async () => TX_HASH,
        waitForReceipt: async () => {
          onChainKey = ZERO_ADDR;
          return { status: "success" };
        },
        onRevocationConfirmed: () => {
          revokeConfirmed++;
        },
      })
    );
    assert.equal(revokeRes.revoked, true);
    assert.equal(revokeConfirmed, 1);

    // Verify useSessionSigner.ts enforces fail-closed Web Locks & unlocked main-wallet bypass with no unlocked init fallback
    const hookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/hooks/useSessionSigner.ts"),
      "utf8"
    );
    assert.equal(
      hookSrc.includes("syncLocalSessionFromStorage(address);"),
      true
    );
    assert.equal(
      hookSrc.includes("Never fall back to unlocked init/migration"),
      true
    );
    assert.equal(
      hookSrc.includes("shouldUseSessionPath ="),
      true
    );
    assert.equal(
      hookSrc.includes("wantsMainWalletDirect ="),
      true
    );
  });

  it("R-04: Waiting Room, Lobby, and Active/Finished SessionKeyPanel instances share full prop parity", () => {
    const requiredProps = [
      "onChainSessionKey",
      "delegationStatus",
      "expectedChainId",
      "storageError",
      "archiveError",
      "webLocksAvailable",
      "unresolvedOperations",
      "retiredKeys",
      "onSweepRetiredKey",
      "onAcknowledgePendingOp",
    ];

    const files = ["src/app/page.tsx", "src/app/match/[id]/page.tsx"];
    const panels = [];
    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      const matches = content.match(/<SessionKeyPanel[\s\S]*?\/>/g) ?? [];
      for (const m of matches) {
        panels.push({ file: rel, block: m });
      }
    }

    assert.equal(panels.length, 3);
    for (const panel of panels) {
      for (const prop of requiredProps) {
        assert.ok(
          panel.block.includes(`${prop}=`),
          `${panel.file} SessionKeyPanel missing prop ${prop}`
        );
      }
    }
  });

  it("R-06: Distinguishes rejection vs ambiguous send failure, tracks replacement/cancellation, prevents stale reconciliation overwrites, and binds operation acknowledgment", async () => {
    const storage = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storage);

    // 1. Explicit user rejection removes awaiting_signature cleanly
    await assert.rejects(
      () =>
        executeSessionFunding({
          expectedChainId: sepolia.id,
          sessionAddress: SESSION_1,
          minBalance: 2_000_000_000_000_000n,
          topUpAmount: 5_000_000_000_000_000n,
          storage,
          operationId: "op-reject",
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getSignerEpoch: () => 1,
          getSessionBalance: async () => 0n,
          sendFundingTx: async () => {
            const e = new Error("User rejected the request.");
            e.code = 4001;
            throw e;
          },
          waitForReceipt: async () => ({ status: "success" }),
        }),
      /User rejected/
    );
    assert.equal(readPendingSessionOperations(sepolia.id, PLAYER_A, storage).length, 0);

    // 2. Non-rejection send failure preserves journal entry as "unknown" & preserves private key
    await assert.rejects(
      () =>
        executeSessionFunding({
          expectedChainId: sepolia.id,
          sessionAddress: SESSION_1,
          minBalance: 2_000_000_000_000_000n,
          topUpAmount: 5_000_000_000_000_000n,
          storage,
          operationId: "op-ambiguous-send",
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          getSignerEpoch: () => 1,
          getSessionBalance: async () => 0n,
          sendFundingTx: async () => {
            throw new Error("RPC upstream gateway timeout after possible broadcast");
          },
          waitForReceipt: async () => ({ status: "success" }),
        }),
      /gateway timeout/
    );
    let ops = readPendingSessionOperations(sepolia.id, PLAYER_A, storage);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, "unknown");
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);

    // 3. Reload before txHash is persisted preserves awaiting_signature entry and blocks rotation
    const storageNoHash = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storageNoHash);
    upsertPendingSessionOperation(
      {
        operationId: "op-no-hash",
        kind: "fund",
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        sessionAddress: SESSION_1,
        status: "awaiting_signature",
        startedAt: 1000,
        updatedAt: 1000,
      },
      storageNoHash
    );
    const reconciledNoHash = await reconcilePendingSessionOperations({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: storageNoHash,
      lookupTransactionStatus: async () => ({ state: "confirmed_success" }),
    });
    assert.equal(reconciledNoHash.length, 1);
    assert.equal(reconciledNoHash[0].status, "awaiting_signature");

    // 4. Replacement transaction handling via onReplaced + reconciliation
    const storageReplace = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storageReplace);
    let balReplace = 0n;
    const fundedReplaced = await executeSessionFunding({
      expectedChainId: sepolia.id,
      sessionAddress: SESSION_1,
      minBalance: 2_000_000_000_000_000n,
      topUpAmount: 5_000_000_000_000_000n,
      storage: storageReplace,
      operationId: "op-replaced",
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      getSignerEpoch: () => 1,
      getSessionBalance: async () => balReplace,
      sendFundingTx: async () => TX_HASH,
      waitForReceipt: async (_hash, hooks) => {
        hooks?.onReplaced?.({ reason: "repriced", hash: TX_HASH_2 });
        const midOps = readPendingSessionOperations(
          sepolia.id,
          PLAYER_A,
          storageReplace
        );
        assert.equal(midOps[0].txHash, TX_HASH_2);
        assert.equal(midOps[0].replacementReason, "repriced");
        balReplace = 5_000_000_000_000_000n;
        return { status: "success", replacementHash: TX_HASH_2 };
      },
    });
    assert.equal(fundedReplaced.funded, true);
    assert.equal(
      readPendingSessionOperations(sepolia.id, PLAYER_A, storageReplace).length,
      0
    );

    // 5. Cancelled transaction removes journal entry so rotation is NOT bricked
    const storageCancel = createMockStorage();
    writeStoredSessionPrivateKey(sepolia.id, PLAYER_A, PK_1, storageCancel);
    upsertPendingSessionOperation(
      {
        operationId: "op-cancelled",
        kind: "fund",
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        sessionAddress: SESSION_1,
        status: "submitted",
        txHash: TX_HASH,
        startedAt: 1000,
        updatedAt: 1000,
      },
      storageCancel
    );
    const afterCancel = await reconcilePendingSessionOperations({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: storageCancel,
      lookupTransactionStatus: async () => ({
        state: "replaced",
        reason: "cancelled",
        replacementHash: TX_HASH_2,
      }),
    });
    assert.equal(afterCancel.length, 0);

    // 6. Temporary RPC failure & transaction-not-found preserve journal entry cleanly
    const storageRpc = createMockStorage();
    upsertPendingSessionOperation(
      {
        operationId: "op-rpc",
        kind: "fund",
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        sessionAddress: SESSION_1,
        status: "submitted",
        txHash: TX_HASH,
        startedAt: 1000,
        updatedAt: 1000,
      },
      storageRpc
    );
    const afterNotFound = await reconcilePendingSessionOperations({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: storageRpc,
      lookupTransactionStatus: async () => ({ state: "not_found" }),
    });
    assert.equal(afterNotFound[0].status, "not_found");

    // 7. Concurrent journal insertion during async reconciliation is NOT overwritten
    let releaseLookup;
    const concPromise = reconcilePendingSessionOperations({
      chainId: sepolia.id,
      walletAddress: PLAYER_A,
      storage: storageRpc,
      lookupTransactionStatus: () =>
        new Promise((resolve) => {
          releaseLookup = resolve;
        }),
    });
    // Another operation inserts while RPC lookup is in flight
    upsertPendingSessionOperation(
      {
        operationId: "op-concurrent-new",
        kind: "sweep",
        chainId: sepolia.id,
        ownerAddress: PLAYER_A,
        sessionAddress: SESSION_1,
        status: "submitted",
        txHash: TX_HASH_2,
        startedAt: 2000,
        updatedAt: 2000,
      },
      storageRpc
    );
    releaseLookup({ state: "rpc_error", message: "429 rate limited" });
    const mergedOps = await concPromise;
    assert.equal(mergedOps.length, 2);
    assert.equal(
      mergedOps.find((o) => o.operationId === "op-rpc")?.status,
      "unknown"
    );
    assert.equal(
      mergedOps.find((o) => o.operationId === "op-concurrent-new")?.txHash,
      TX_HASH_2
    );

    // 8 & 9. Bound acknowledgment requires confirmation, refreshes on-chain, disables session mode, preserves op + key, and still blocks unsafe rotation
    let refreshedOnAck = false;
    let sessionModeEnabled = true;
    await assert.rejects(
      () =>
        acknowledgeUnresolvedSessionOperation({
          expectedChainId: sepolia.id,
          operationId: "op-ambiguous-send",
          sessionAddress: SESSION_1,
          userConfirmed: false,
          storage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          refreshOnChainState: async () => {},
          disableSessionMode: () => {},
        }),
      /Explicit operator confirmation/i
    );

    const acked = await acknowledgeUnresolvedSessionOperation({
      expectedChainId: sepolia.id,
      operationId: "op-ambiguous-send",
      sessionAddress: SESSION_1,
      userConfirmed: true,
      storage,
      getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
      refreshOnChainState: async () => {
        refreshedOnAck = true;
      },
      disableSessionMode: () => {
        sessionModeEnabled = false;
      },
    });
    assert.equal(refreshedOnAck, true);
    assert.equal(sessionModeEnabled, false);
    assert.ok(typeof acked.acknowledgedAt === "number");
    assert.equal(readPendingSessionOperations(sepolia.id, PLAYER_A, storage).length, 1);
    assert.equal(readStoredSessionPrivateKey(sepolia.id, PLAYER_A, storage), PK_1);

    // Rotation remains safely blocked until uncertain operation is resolved
    await assert.rejects(
      () =>
        executeSafeSessionRotation({
          expectedChainId: sepolia.id,
          currentSessionAddress: SESSION_1,
          currentPrivateKey: PK_1,
          storage,
          getValidatedContext: () => ({ account: PLAYER_A, chainId: sepolia.id }),
          readOnChainSessionKey: async () => ZERO_ADDR,
          getSessionBalance: async () => 0n,
          reconcilePendingOps: (w) =>
            Promise.resolve(readPendingSessionOperations(sepolia.id, w, storage)),
          prepareSweep: async () => {
            throw new Error("unused");
          },
          revokeOnChain: async () => ({
            revoked: true,
            alreadyRevoked: true,
            onChainSessionKey: ZERO_ADDR,
          }),
          generateReplacementKey: () => ({ privateKey: PK_2, address: SESSION_2 }),
          persistNewKey: () => true,
          onRotationCommitted: () => {},
        }),
      /unresolved funding/i
    );
  });
});
