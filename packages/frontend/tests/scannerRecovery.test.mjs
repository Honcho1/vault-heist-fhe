import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import {
  buildInclusiveChunkBackward,
  buildInclusiveChunkForward,
  clearInFlightRecoveries,
  decodeScannerActivatedFromLog,
  decodeScannerActivatedFromReceipt,
  getDeploymentLowerBoundBlock,
  pollVaultHeistEventsStep,
  readPersistedMatchAnchor,
  readPersistedScannerMetadata,
  readPersistedScannerRecoveryCursor,
  recoverScannerMetadataBounded,
  recoverScannerMetadataFromTxHash,
  resolveScannedMysteryHandle,
  verifyScannerMetadataAgainstChain,
  writePersistedMatchAnchor,
  writePersistedScannerMetadata,
} from "../src/lib/scannerRecovery.ts";

const SCANNER_EVENT = parseAbiItem(
  "event ScannerActivated(uint256 indexed matchId, address indexed player, uint8 turn)"
);
const MOVE_EVENT = parseAbiItem(
  "event MoveSubmitted(uint256 indexed matchId, uint8 indexed turn, address indexed player)"
);

const VAULT_HEIST_ADDR = "0xE490B54f3B1747CB222d436f376b23816FBe54B3";
const OTHER_CONTRACT_ADDR = "0x1111111111111111111111111111111111111111";
const PLAYER_A = "0x000000000000000000000000000000000000000a";
const PLAYER_B = "0x000000000000000000000000000000000000000b";

const TX_HASH_1 =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TX_HASH_2 =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BLOCK_HASH_1 =
  "0x1111111111111111111111111111111111111111111111111111111111111111";
const BLOCK_HASH_REORG =
  "0x9999999999999999999999999999999999999999999999999999999999999999";

const HANDLE_TURN_1 =
  "0x0000000000000000000000000000000000000000000000000000000000000101";
const HANDLE_TURN_2 =
  "0x0000000000000000000000000000000000000000000000000000000000000202";
const HANDLE_TURN_3 =
  "0x0000000000000000000000000000000000000000000000000000000000000303";

function createMockStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function createBlockedStorage() {
  return {
    getItem() {
      throw new Error("SecurityError: storage blocked");
    },
    setItem() {
      throw new Error("QuotaExceededError: storage blocked");
    },
    removeItem() {
      throw new Error("SecurityError: storage blocked");
    },
  };
}

function makeScannerLog({
  address = VAULT_HEIST_ADDR,
  matchId = 1n,
  player = PLAYER_A,
  turn = 1,
  blockNumber = 12300050n,
  blockHash = BLOCK_HASH_1,
  transactionHash = TX_HASH_1,
  logIndex = 0,
  removed = false,
} = {}) {
  const topics = encodeEventTopics({
    abi: [SCANNER_EVENT],
    eventName: "ScannerActivated",
    args: { matchId, player },
  });
  const data = encodeAbiParameters([{ type: "uint8" }], [turn]);
  return {
    address,
    topics,
    data,
    blockNumber,
    blockHash,
    transactionHash,
    transactionIndex: 0,
    logIndex,
    removed,
  };
}

function makeUnrelatedMoveLog({
  address = VAULT_HEIST_ADDR,
  matchId = 1n,
  turn = 1,
  player = PLAYER_A,
  blockNumber = 12300050n,
} = {}) {
  const topics = encodeEventTopics({
    abi: [MOVE_EVENT],
    eventName: "MoveSubmitted",
    args: { matchId, turn, player },
  });
  return {
    address,
    topics,
    data: "0x",
    blockNumber,
    blockHash: BLOCK_HASH_1,
    transactionHash: TX_HASH_2,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  };
}

function makeReceipt({
  status = "success",
  transactionHash = TX_HASH_1,
  blockNumber = 12300050n,
  blockHash = BLOCK_HASH_1,
  logs = [],
} = {}) {
  return {
    status,
    transactionHash,
    blockNumber,
    blockHash,
    transactionIndex: 0,
    from: PLAYER_A,
    to: VAULT_HEIST_ADDR,
    contractAddress: null,
    cumulativeGasUsed: 100000n,
    effectiveGasPrice: 1000000000n,
    gasUsed: 100000n,
    logs,
    logsBloom: "0x00",
    type: "eip1559",
  };
}

const baseIdentity = {
  chainId: 11155111,
  contractAddress: VAULT_HEIST_ADDR,
  matchId: 1n,
  playerAddress: PLAYER_A,
};

describe("scannerRecovery regression suite", () => {
  beforeEach(() => {
    clearInFlightRecoveries();
  });

  it("1. decodes confirmed scanner activation receipt and persists public metadata", () => {
    const storage = createMockStorage();
    const log = makeScannerLog({ matchId: 1n, player: PLAYER_A, turn: 1 });
    const receipt = makeReceipt({ logs: [makeUnrelatedMoveLog(), log] });

    const decoded = decodeScannerActivatedFromReceipt(receipt, baseIdentity);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.metadata.turn, 1);
    assert.equal(decoded.metadata.txHash, TX_HASH_1);
    assert.equal(decoded.metadata.blockNumber, "12300050");
    assert.equal(decoded.metadata.blockHash, BLOCK_HASH_1);
    assert.equal(decoded.metadata.source, "receipt");

    const stored = writePersistedScannerMetadata(decoded.metadata, storage);
    assert.ok(stored);

    const readBack = readPersistedScannerMetadata(baseIdentity, storage);
    assert.deepEqual(readBack, stored);
  });

  it("2. recovers scanner metadata across browser reload with zero eth_getLogs requests", async () => {
    const storage = createMockStorage();
    const log = makeScannerLog({ turn: 1, blockNumber: 12300050n });
    const decoded = decodeScannerActivatedFromReceipt(
      makeReceipt({ logs: [log] }),
      baseIdentity
    );
    assert.equal(decoded.ok, true);
    writePersistedScannerMetadata(decoded.metadata, storage);

    let getLogsCalls = 0;
    const mockClient = {
      async getBlockNumber() {
        return 12300500n;
      },
      async getContractEvents() {
        getLogsCalls += 1;
        throw new Error("Should not call eth_getLogs when cached metadata exists");
      },
      async readContract({ args }) {
        assert.equal(args[0], 1n);
        assert.equal(args[1], 1);
        return [[35, 62], HANDLE_TURN_1];
      },
    };

    const recovery = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      { storage }
    );
    assert.equal(recovery.status, "recovered");
    assert.equal(recovery.fromCache, true);
    assert.equal(recovery.requestsUsed, 0);
    assert.equal(getLogsCalls, 0);

    const handle = await resolveScannedMysteryHandle({
      client: mockClient,
      contractAddress: VAULT_HEIST_ADDR,
      matchId: 1n,
      confirmedTurn: recovery.metadata.turn,
      currentTurnVaults: { turn: 3, mysteryVaultHandle: HANDLE_TURN_3 },
    });
    assert.equal(handle, HANDLE_TURN_1);
  });

  it("3. recovers scanner activated on an earlier turn (Turn 1 while match is on Turn 3)", async () => {
    const storage = createMockStorage();
    const latestBlock = 12300050n;
    const scanBlock = 12300018n;
    writePersistedMatchAnchor(
      {
        chainId: 11155111,
        contractAddress: VAULT_HEIST_ADDR,
        matchId: 1n,
        createdBlockNumber: 12300000n,
      },
      storage
    );

    const observedRanges = [];
    const mockClient = {
      async getBlockNumber() {
        return latestBlock;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        observedRanges.push({ fromBlock, toBlock });
        if (fromBlock <= scanBlock && scanBlock <= toBlock) {
          return [makeScannerLog({ turn: 1, blockNumber: scanBlock })];
        }
        return [];
      },
      async readContract({ args }) {
        assert.equal(args[1], 1);
        return [[40, 60], HANDLE_TURN_1];
      },
    };

    const result = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        maxRequests: 10,
        baseDelayMs: 0,
      }
    );

    assert.equal(result.status, "recovered");
    assert.equal(result.metadata.turn, 1);
    assert.equal(result.metadata.blockNumber, scanBlock.toString());
    assert.ok(observedRanges.length >= 1);

    // Resolving mystery handle when match is currently on Turn 3 must fetch Turn 1!
    const handle = await resolveScannedMysteryHandle({
      client: mockClient,
      contractAddress: VAULT_HEIST_ADDR,
      matchId: 1n,
      confirmedTurn: result.metadata.turn,
      currentTurnVaults: { turn: 3, mysteryVaultHandle: HANDLE_TURN_3 },
    });
    assert.equal(handle, HANDLE_TURN_1);
  });

  it("4. strictly validates contract, matchId, player, removed flag, and turn bounds", () => {
    // Wrong contract
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ address: OTHER_CONTRACT_ADDR, turn: 1 }),
        baseIdentity,
        "watcher"
      ),
      null
    );

    // Wrong matchId
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ matchId: 2n, turn: 1 }),
        baseIdentity,
        "watcher"
      ),
      null
    );

    // Wrong player
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ player: PLAYER_B, turn: 1 }),
        baseIdentity,
        "watcher"
      ),
      null
    );

    // Removed log (reorg)
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ removed: true, turn: 1 }),
        baseIdentity,
        "watcher"
      ),
      null
    );

    // Out-of-bounds turn (0 or 6)
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ turn: 0 }),
        baseIdentity,
        "watcher"
      ),
      null
    );
    assert.equal(
      decodeScannerActivatedFromLog(
        makeScannerLog({ turn: 6 }),
        baseIdentity,
        "watcher"
      ),
      null
    );

    // Receipt containing only unrelated events -> event_not_found
    const noScannerReceipt = makeReceipt({ logs: [makeUnrelatedMoveLog()] });
    const missing = decodeScannerActivatedFromReceipt(
      noScannerReceipt,
      baseIdentity
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "event_not_found");
  });

  it("5. handles turn-advancement races during scanner confirmation without substituting wrong turn handle", async () => {
    // Case A: Frontend snapshot was Turn 1 before tx, but tx confirmed on Turn 2.
    const turn2Receipt = makeReceipt({
      logs: [makeScannerLog({ turn: 2, blockNumber: 12300080n })],
      blockNumber: 12300080n,
    });
    const decodedA = decodeScannerActivatedFromReceipt(
      turn2Receipt,
      baseIdentity
    );
    assert.equal(decodedA.ok, true);
    assert.equal(decodedA.metadata.turn, 2);

    const handleA = await resolveScannedMysteryHandle({
      client: {
        async readContract() {
          throw new Error("Should reuse matching Turn 2 snapshot");
        },
      },
      contractAddress: VAULT_HEIST_ADDR,
      matchId: 1n,
      confirmedTurn: decodedA.metadata.turn,
      currentTurnVaults: { turn: 2, mysteryVaultHandle: HANDLE_TURN_2 },
      fallbackTurnVaults: { turn: 1, mysteryVaultHandle: HANDLE_TURN_1 },
    });
    assert.equal(handleA, HANDLE_TURN_2);

    // Case B: Tx confirmed on Turn 1, then match immediately advanced to Turn 2 before post-tx refetch.
    const turn1Receipt = makeReceipt({
      logs: [makeScannerLog({ turn: 1, blockNumber: 12300079n })],
      blockNumber: 12300079n,
    });
    const decodedB = decodeScannerActivatedFromReceipt(
      turn1Receipt,
      baseIdentity
    );
    assert.equal(decodedB.ok, true);
    assert.equal(decodedB.metadata.turn, 1);

    let queriedTurn = null;
    const handleB = await resolveScannedMysteryHandle({
      client: {
        async readContract({ args }) {
          queriedTurn = args[1];
          return [[32, 61], HANDLE_TURN_1];
        },
      },
      contractAddress: VAULT_HEIST_ADDR,
      matchId: 1n,
      confirmedTurn: decodedB.metadata.turn,
      currentTurnVaults: { turn: 2, mysteryVaultHandle: HANDLE_TURN_2 },
      fallbackTurnVaults: null,
    });
    assert.equal(queriedTurn, 1);
    assert.equal(handleB, HANDLE_TURN_1);
  });

  it("6. isolates cached metadata across player account, network, contract, and match IDs", () => {
    const storage = createMockStorage();
    const decoded = decodeScannerActivatedFromReceipt(
      makeReceipt({ logs: [makeScannerLog({ turn: 2 })] }),
      baseIdentity
    );
    assert.equal(decoded.ok, true);
    writePersistedScannerMetadata(decoded.metadata, storage);

    assert.ok(readPersistedScannerMetadata(baseIdentity, storage));
    assert.equal(
      readPersistedScannerMetadata(
        { ...baseIdentity, playerAddress: PLAYER_B },
        storage
      ),
      null
    );
    assert.equal(
      readPersistedScannerMetadata({ ...baseIdentity, chainId: 31337 }, storage),
      null
    );
    assert.equal(
      readPersistedScannerMetadata(
        { ...baseIdentity, contractAddress: OTHER_CONTRACT_ADDR },
        storage
      ),
      null
    );
    assert.equal(
      readPersistedScannerMetadata({ ...baseIdentity, matchId: 2n }, storage),
      null
    );
  });

  it("7. handles malformed, stale, reorged, missing, and blocked storage safely", async () => {
    // Malformed JSON in storage is ignored and purged cleanly
    const storage = createMockStorage();
    const key = `vault-heist:scanner-meta:v1:11155111:${VAULT_HEIST_ADDR.toLowerCase()}:1:${PLAYER_A.toLowerCase()}`;
    storage.setItem(key, "{invalid json");
    assert.equal(readPersistedScannerMetadata(baseIdentity, storage), null);
    assert.equal(storage.getItem(key), null);

    // Invalid schema (turn 9, or blockHash without blockNumber)
    storage.setItem(
      key,
      JSON.stringify({
        version: 1,
        chainId: 11155111,
        contractAddress: VAULT_HEIST_ADDR,
        matchId: "1",
        playerAddress: PLAYER_A,
        turn: 9,
        txHash: TX_HASH_1,
        blockNumber: "100",
        blockHash: BLOCK_HASH_1,
        logIndex: 0,
        source: "receipt",
        updatedAt: Date.now(),
      })
    );
    assert.equal(readPersistedScannerMetadata(baseIdentity, storage), null);

    // Blocked storage never throws
    const blocked = createBlockedStorage();
    assert.equal(readPersistedScannerMetadata(baseIdentity, blocked), null);
    const decoded = decodeScannerActivatedFromReceipt(
      makeReceipt({ logs: [makeScannerLog({ turn: 1 })] }),
      baseIdentity
    );
    assert.equal(decoded.ok, true);
    assert.ok(writePersistedScannerMetadata(decoded.metadata, blocked));

    // Reorg detection: orphaned tx receipt invalidates cache
    const orphanedResult = await verifyScannerMetadataAgainstChain(
      {
        async getBlock() {
          return {
            number: 12300050n,
            hash: BLOCK_HASH_REORG,
            timestamp: 1700000000n,
          };
        },
        async getTransactionReceipt() {
          throw new Error("Transaction receipt not found");
        },
      },
      baseIdentity,
      decoded.metadata
    );
    assert.equal(orphanedResult.valid, false);
    assert.equal(orphanedResult.reason, "receipt_not_found");

    // Reorg detection without txHash via canonical block hash mismatch
    const logOnlyMeta = { ...decoded.metadata, txHash: null };
    const reorgResult = await verifyScannerMetadataAgainstChain(
      {
        async getBlock() {
          return {
            number: 12300050n,
            hash: BLOCK_HASH_REORG,
            timestamp: 1700000000n,
          };
        },
        async getContractEvents() {
          return [];
        },
      },
      baseIdentity,
      logOnlyMeta
    );
    assert.equal(reorgResult.valid, false);
    assert.equal(reorgResult.reason, "reorg_detected");
  });

  it("8. rejects reverted transactions and discards aborted async recovery results", async () => {
    const storage = createMockStorage();
    const revertedReceipt = makeReceipt({
      status: "reverted",
      logs: [makeScannerLog({ turn: 1 })],
    });
    const decoded = decodeScannerActivatedFromReceipt(
      revertedReceipt,
      baseIdentity
    );
    assert.equal(decoded.ok, false);
    assert.equal(decoded.reason, "reverted");
    assert.equal(readPersistedScannerMetadata(baseIdentity, storage), null);

    // Aborted async recovery must not write metadata or cursor
    const controller = new AbortController();
    const mockClient = {
      async getBlockNumber() {
        return 12300100n;
      },
      async getContractEvents() {
        controller.abort();
        return [makeScannerLog({ turn: 1, blockNumber: 12300095n })];
      },
    };

    const result = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: 12300000n,
        signal: controller.signal,
      }
    );
    assert.equal(result.status, "aborted");
    assert.equal(readPersistedScannerMetadata(baseIdentity, storage), null);
    assert.equal(readPersistedScannerRecoveryCursor(baseIdentity, storage), null);
  });

  it("9. guarantees every historical eth_getLogs request is concrete and <= 10 inclusive blocks", async () => {
    // Chunk helpers enforce inclusive range <= 10
    const back = buildInclusiveChunkBackward(100n, 85n, 10n);
    assert.deepEqual(back, { fromBlock: 91n, toBlock: 100n });
    assert.equal(back.toBlock - back.fromBlock + 1n, 10n);

    const fwd = buildInclusiveChunkForward(85n, 100n, 10n);
    assert.deepEqual(fwd, { fromBlock: 85n, toBlock: 94n });
    assert.equal(fwd.toBlock - fwd.fromBlock + 1n, 10n);

    // Verify Sepolia deployment lower bound exists
    assert.equal(
      getDeploymentLowerBoundBlock(11155111, VAULT_HEIST_ADDR),
      12297950n
    );

    // Test Turn-1 timestamp anchor recovery across a large 5000-block gap
    const storage = createMockStorage();
    const deployBlock = 12297950n;
    const latestBlock = 12302950n;
    const turn1StartBlock = 12298500n;
    const scanBlock = 12298503n; // 3 blocks after Turn 1 started!
    const turn1StartTs = 1700000000n;
    const turnDeadline = turn1StartTs + 120n;

    const getLogsCalls = [];
    const mockClient = {
      async getBlockNumber() {
        return latestBlock;
      },
      async getBlock({ blockNumber }) {
        // 12 seconds per block starting at deployBlock
        const ts = turn1StartTs + (blockNumber - turn1StartBlock) * 12n;
        return { number: blockNumber, hash: BLOCK_HASH_1, timestamp: ts };
      },
      async getContractEvents({ fromBlock, toBlock }) {
        assert.equal(typeof fromBlock, "bigint");
        assert.equal(typeof toBlock, "bigint");
        assert.ok(fromBlock >= deployBlock);
        assert.ok(toBlock <= latestBlock);
        assert.ok(toBlock >= fromBlock);
        assert.ok(
          toBlock - fromBlock + 1n <= 10n,
          `Range [${fromBlock}, ${toBlock}] exceeded 10 inclusive blocks`
        );
        getLogsCalls.push({ fromBlock, toBlock });
        if (fromBlock <= scanBlock && scanBlock <= toBlock) {
          return [makeScannerLog({ turn: 1, blockNumber: scanBlock })];
        }
        return [];
      },
    };

    const result = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        currentTurn: 1,
        turnDeadline,
        maxRequests: 10,
        baseDelayMs: 0,
      }
    );

    assert.equal(result.status, "recovered");
    assert.equal(result.metadata.turn, 1);
    assert.equal(result.metadata.blockNumber, scanBlock.toString());
    assert.ok(getLogsCalls.length <= 10);
  });

  it("10. enforces unified request budgets and resumes via persisted cursor without re-scanning blocks", async () => {
    const storage = createMockStorage();
    const lowerBound = 12300000n;
    const latestBlock = 12300049n; // 50 blocks total = 5 chunks of 10
    const targetBlock = 12300005n;

    const scannedWindows = [];
    const mockClient = {
      async getBlockNumber() {
        return latestBlock;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        scannedWindows.push(`${fromBlock}-${toBlock}`);
        if (fromBlock <= targetBlock && targetBlock <= toBlock) {
          return [makeScannerLog({ turn: 1, blockNumber: targetBlock })];
        }
        return [];
      },
    };

    // Pass 1: budget of 3 requests = 1 getBlockNumber + 2 getContractEvents (12300040-12300049, 12300030-12300039)
    const pass1 = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: lowerBound,
        maxRequests: 3,
        baseDelayMs: 0,
      }
    );
    assert.equal(pass1.status, "unavailable");
    assert.equal(pass1.canResume, true);
    assert.equal(pass1.requestsUsed, 3);
    assert.equal(pass1.remainingBlocks, 30n);
    assert.ok(readPersistedScannerRecoveryCursor(baseIdentity, storage));

    // Pass 2: budget of 3 requests = 1 getBlockNumber + 2 getContractEvents (12300020-12300029, 12300010-12300019)
    const pass2 = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: lowerBound,
        maxRequests: 3,
        baseDelayMs: 0,
      }
    );
    assert.equal(pass2.status, "unavailable");
    assert.equal(pass2.canResume, true);
    assert.equal(pass2.requestsUsed, 3);
    assert.equal(pass2.remainingBlocks, 10n);

    // Pass 3: finds event in 12300000-12300009 and clears cursor
    const pass3 = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: lowerBound,
        maxRequests: 3,
        baseDelayMs: 0,
      }
    );
    assert.equal(pass3.status, "recovered");
    assert.equal(pass3.metadata.blockNumber, targetBlock.toString());
    assert.equal(readPersistedScannerRecoveryCursor(baseIdentity, storage), null);

    // Confirm zero duplicate block windows across all 3 passes
    assert.deepEqual(scannedWindows, [
      "12300040-12300049",
      "12300030-12300039",
      "12300020-12300029",
      "12300010-12300019",
      "12300000-12300009",
    ]);
  });

  it("11. deduplicates concurrent in-flight recovery operations for the same identity", async () => {
    const storage = createMockStorage();
    let getBlockNumberCalls = 0;
    let getLogsCalls = 0;

    const mockClient = {
      async getBlockNumber() {
        getBlockNumberCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return 12300010n;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        getLogsCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return [makeScannerLog({ turn: 1, blockNumber: toBlock })];
      },
    };

    const [r1, r2] = await Promise.all([
      recoverScannerMetadataBounded(mockClient, baseIdentity, {
        storage,
        matchAnchorBlock: 12300001n,
      }),
      recoverScannerMetadataBounded(mockClient, baseIdentity, {
        storage,
        matchAnchorBlock: 12300001n,
      }),
    ]);

    assert.equal(r1.status, "recovered");
    assert.equal(r2.status, "recovered");
    assert.equal(getBlockNumberCalls, 1);
    assert.equal(getLogsCalls, 1);
  });

  it("12. retries transient RPC errors with bounded backoff and recovers", async () => {
    const storage = createMockStorage();
    let attempts = 0;

    const mockClient = {
      async getBlockNumber() {
        return 12300009n;
      },
      async getContractEvents({ toBlock }) {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("429 Too Many Requests: rate limit exceeded");
          err.status = 429;
          throw err;
        }
        return [makeScannerLog({ turn: 2, blockNumber: toBlock })];
      },
    };

    const result = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: 12300000n,
        maxRetriesPerChunk: 2,
        baseDelayMs: 1,
      }
    );

    assert.equal(result.status, "recovered");
    assert.equal(attempts, 3);
    assert.equal(result.metadata.turn, 2);
  });

  it("13. does NOT retry deterministic invalid-range (-32600 / HTTP 400) RPC errors", async () => {
    const storage = createMockStorage();
    let attempts = 0;

    const mockClient = {
      async getBlockNumber() {
        return 12300009n;
      },
      async getContractEvents() {
        attempts += 1;
        const err = new Error(
          "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Upgrade to PAYG for expanded block range."
        );
        err.code = -32600;
        err.status = 400;
        throw err;
      },
    };

    const result = await recoverScannerMetadataBounded(
      mockClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: 12300000n,
        maxRetriesPerChunk: 3,
        baseDelayMs: 1,
      }
    );

    assert.equal(result.status, "error");
    assert.equal(result.errorKind, "deterministic_invalid_range");
    assert.equal(result.canResume, false);
    assert.equal(attempts, 1);
  });

  it("14. returns recoverable unavailable state on failure and supports direct tx-hash recovery", async () => {
    const storage = createMockStorage();

    // Even when eth_getLogs fails, recovery returns a structured result instead of throwing
    const failingClient = {
      async getBlockNumber() {
        return 12300050n;
      },
      async getContractEvents() {
        const err = new Error("503 Service Unavailable");
        err.status = 503;
        throw err;
      },
      async getTransactionReceipt({ hash }) {
        assert.equal(hash, TX_HASH_1);
        return makeReceipt({
          logs: [makeScannerLog({ turn: 1, blockNumber: 12300012n })],
          blockNumber: 12300012n,
        });
      },
    };

    const failedPass = await recoverScannerMetadataBounded(
      failingClient,
      baseIdentity,
      {
        storage,
        matchAnchorBlock: 12300000n,
        maxRetriesPerChunk: 0,
        baseDelayMs: 0,
      }
    );
    assert.equal(failedPass.status, "error");
    assert.equal(failedPass.canResume, true);

    // Direct tx-hash recovery restores exact activation metadata in 1 receipt RPC call
    const byTx = await recoverScannerMetadataFromTxHash(
      failingClient,
      baseIdentity,
      TX_HASH_1,
      { storage }
    );
    assert.equal(byTx.status, "recovered");
    assert.equal(byTx.requestsUsed, 1);
    assert.equal(byTx.metadata.turn, 1);
    assert.equal(byTx.metadata.source, "tx_hash_recovery");
  });

  it("15. never persists decrypted private intelligence, HUD fields, private keys, or signatures", () => {
    const storage = createMockStorage();
    const decoded = decodeScannerActivatedFromReceipt(
      makeReceipt({ logs: [makeScannerLog({ turn: 1 })] }),
      baseIdentity
    );
    assert.equal(decoded.ok, true);

    // Attempt to pass extra private fields at runtime
    const polluted = {
      ...decoded.metadata,
      scannedMysteryLoot: 109,
      energy: 100,
      loot: 45,
      privateKey: "0xdeadbeef",
      signature: "0xsig",
    };

    writePersistedScannerMetadata(polluted, storage);
    writePersistedMatchAnchor(
      {
        chainId: 11155111,
        contractAddress: VAULT_HEIST_ADDR,
        matchId: 1n,
        createdBlockNumber: 12300000n,
      },
      storage
    );

    for (const [k, rawJson] of storage.map.entries()) {
      const parsed = JSON.parse(rawJson);
      assert.equal("scannedMysteryLoot" in parsed, false, `Unexpected private field in ${k}`);
      assert.equal("energy" in parsed, false, `Unexpected private field in ${k}`);
      assert.equal("loot" in parsed, false, `Unexpected private field in ${k}`);
      assert.equal("privateKey" in parsed, false, `Unexpected private field in ${k}`);
      assert.equal("signature" in parsed, false, `Unexpected private field in ${k}`);
      assert.equal(rawJson.includes("109"), false);
      assert.equal(rawJson.includes("0xdeadbeef"), false);
    }

    assert.equal(readPersistedMatchAnchor(baseIdentity, storage)?.createdBlockNumber, "12300000");
  });

  it("16. detects tampered localStorage metadata even when blockHash is valid, and rejects unverifiable cache", async () => {
    const storage = createMockStorage();
    const realReceipt = makeReceipt({
      logs: [makeScannerLog({ turn: 1, blockNumber: 12300050n })],
      blockNumber: 12300050n,
      blockHash: BLOCK_HASH_1,
    });

    // Tampered cache: valid canonical blockHash, but turn was modified from 1 -> 3!
    const tamperedTurnMeta = {
      version: 1,
      chainId: 11155111,
      contractAddress: VAULT_HEIST_ADDR,
      matchId: "1",
      playerAddress: PLAYER_A,
      turn: 3,
      txHash: TX_HASH_1,
      blockNumber: "12300050",
      blockHash: BLOCK_HASH_1,
      logIndex: 0,
      source: "receipt",
      updatedAt: Date.now(),
    };

    const verifiedCorrected = await verifyScannerMetadataAgainstChain(
      {
        async getBlock() {
          return { number: 12300050n, hash: BLOCK_HASH_1, timestamp: 1700000000n };
        },
        async getTransactionReceipt() {
          return realReceipt;
        },
      },
      baseIdentity,
      tamperedTurnMeta
    );
    assert.equal(verifiedCorrected.valid, true);
    assert.equal(verifiedCorrected.updated, true);
    assert.equal(verifiedCorrected.metadata.turn, 1);

    // Tampered cache with txHash belonging to an unrelated non-Scanner tx -> rejected
    const unrelatedTxMeta = { ...tamperedTurnMeta, txHash: TX_HASH_2 };
    const rejected = await verifyScannerMetadataAgainstChain(
      {
        async getBlock() {
          return { number: 12300050n, hash: BLOCK_HASH_1, timestamp: 1700000000n };
        },
        async getTransactionReceipt() {
          return makeReceipt({
            transactionHash: TX_HASH_2,
            logs: [makeUnrelatedMoveLog()],
          });
        },
      },
      baseIdentity,
      unrelatedTxMeta
    );
    assert.equal(rejected.valid, false);
    assert.equal(rejected.reason, "invalid_or_orphaned_receipt");

    // Unverifiable cache lacking both txHash and blockNumber -> rejected
    const unverifiable = await verifyScannerMetadataAgainstChain(
      {},
      baseIdentity,
      {
        ...tamperedTurnMeta,
        txHash: null,
        blockNumber: null,
        blockHash: null,
      }
    );
    assert.equal(unverifiable.valid, false);
    assert.equal(unverifiable.reason, "unverifiable_metadata");
    assert.equal(readPersistedScannerMetadata(baseIdentity, storage), null);
  });

  it("17. treats unverified match anchors as soft hints only and purges reorged anchors", async () => {
    const storage = createMockStorage();
    // Unverified anchor (no blockHash) points at 12300030, while real scanner event is at 12300005
    writePersistedMatchAnchor(
      {
        chainId: 11155111,
        contractAddress: VAULT_HEIST_ADDR,
        matchId: 1n,
        createdBlockNumber: 12300030n,
      },
      storage
    );

    const mockClient = {
      async getBlockNumber() {
        return 12300040n;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        if (fromBlock <= 12300005n && 12300005n <= toBlock) {
          return [makeScannerLog({ turn: 1, blockNumber: 12300005n })];
        }
        return [];
      },
    };

    const res = await recoverScannerMetadataBounded(mockClient, baseIdentity, {
      storage,
      deploymentBlock: 12300000n,
      maxRequests: 10,
      baseDelayMs: 0,
    });
    assert.equal(res.status, "recovered");
    assert.equal(res.metadata.blockNumber, "12300005");

    // Now test a reorged anchor with mismatched canonical blockHash -> purged cleanly
    const storage2 = createMockStorage();
    writePersistedMatchAnchor(
      {
        chainId: 11155111,
        contractAddress: VAULT_HEIST_ADDR,
        matchId: 1n,
        createdBlockNumber: 12300020n,
        createdBlockHash: BLOCK_HASH_1,
      },
      storage2
    );

    const res2 = await recoverScannerMetadataBounded(
      {
        ...mockClient,
        async getBlock() {
          return {
            number: 12300020n,
            hash: BLOCK_HASH_REORG,
            timestamp: 1700000000n,
          };
        },
      },
      baseIdentity,
      {
        storage: storage2,
        deploymentBlock: 12300000n,
        maxRequests: 10,
        baseDelayMs: 0,
      }
    );
    assert.equal(res2.status, "recovered");
    assert.equal(res2.metadata.blockNumber, "12300005");
    assert.equal(readPersistedMatchAnchor(baseIdentity, storage2), null);
  });

  it("18. enforces unified attempt cap across getBlockNumber, probes, retries, and concurrency=2", async () => {
    const storage = createMockStorage();
    let totalRpcCalls = 0;

    const mockClient = {
      async getBlockNumber() {
        totalRpcCalls += 1;
        return 12300500n;
      },
      async getBlock({ blockNumber }) {
        totalRpcCalls += 1;
        return {
          number: blockNumber,
          hash: BLOCK_HASH_1,
          timestamp: 1700000000n + (blockNumber - 12297950n) * 12n,
        };
      },
      async getContractEvents() {
        totalRpcCalls += 1;
        const err = new Error("429 rate limited");
        err.status = 429;
        throw err;
      },
    };

    const result = await recoverScannerMetadataBounded(mockClient, baseIdentity, {
      storage,
      deploymentBlock: 12297950n,
      currentTurn: 1,
      turnDeadline: 1700000120n,
      maxRequests: 6,
      concurrency: 2,
      maxRetriesPerChunk: 2,
      baseDelayMs: 1,
    });

    assert.ok(totalRpcCalls <= 6, `Expected <= 6 RPC calls, got ${totalRpcCalls}`);
    assert.ok(result.requestsUsed <= 6);
    assert.notEqual(result.status, "recovered");
  });

  it("19. pollVaultHeistEventsStep strictly caps eth_getLogs to <= 10 blocks across inactivity gaps and rewinds", async () => {
    const ranges = [];
    const client = {
      currentBlock: 100n,
      async getBlockNumber() {
        return this.currentBlock;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        assert.equal(typeof fromBlock, "bigint");
        assert.equal(typeof toBlock, "bigint");
        assert.ok(toBlock - fromBlock + 1n <= 10n);
        ranges.push([fromBlock, toBlock]);
        return [makeScannerLog({ blockNumber: toBlock, turn: 1 })];
      },
    };

    // Initial tick seeds lastBlock with 0 eth_getLogs calls
    const step0 = await pollVaultHeistEventsStep({
      client,
      address: VAULT_HEIST_ADDR,
      abi: [SCANNER_EVENT],
      lastBlock: null,
    });
    assert.equal(step0.nextLastBlock, 100n);
    assert.equal(ranges.length, 0);

    // Normal 12-block advance -> 2 bounded chunks ([101..110], [111..112])
    client.currentBlock = 112n;
    const step1 = await pollVaultHeistEventsStep({
      client,
      address: VAULT_HEIST_ADDR,
      abi: [SCANNER_EVENT],
      lastBlock: step0.nextLastBlock,
    });
    assert.equal(step1.gapTooLarge, false);
    assert.equal(step1.nextLastBlock, 112n);
    assert.deepEqual(ranges, [
      [101n, 110n],
      [111n, 112n],
    ]);

    // Large browser inactivity gap (5000 blocks) -> only 1 newest 10-block chunk + gapTooLarge=true!
    ranges.length = 0;
    client.currentBlock = 5112n;
    const step2 = await pollVaultHeistEventsStep({
      client,
      address: VAULT_HEIST_ADDR,
      abi: [SCANNER_EVENT],
      lastBlock: step1.nextLastBlock,
    });
    assert.equal(step2.gapTooLarge, true);
    assert.equal(step2.nextLastBlock, 5112n);
    assert.deepEqual(ranges, [[5103n, 5112n]]);

    // Chain rewind -> reorgDetected=true with 0 eth_getLogs calls
    ranges.length = 0;
    client.currentBlock = 5090n;
    const step3 = await pollVaultHeistEventsStep({
      client,
      address: VAULT_HEIST_ADDR,
      abi: [SCANNER_EVENT],
      lastBlock: step2.nextLastBlock,
    });
    assert.equal(step3.reorgDetected, true);
    assert.equal(step3.nextLastBlock, 5090n);
    assert.equal(ranges.length, 0);
  });

  it("20. discards stale recovery cursor on chain rewind and prioritizes verified deployment over env", async () => {
    const storage = createMockStorage();
    // Stale cursor recorded highestScannedBlock 12300500, but chain rewound to 12300020
    const rewoundClient = {
      async getBlockNumber() {
        return 12300020n;
      },
      async getContractEvents({ fromBlock, toBlock }) {
        if (fromBlock <= 12300005n && 12300005n <= toBlock) {
          return [makeScannerLog({ turn: 1, blockNumber: 12300005n })];
        }
        return [];
      },
    };

    // Seed a stale cursor pointing at 12300500
    await recoverScannerMetadataBounded(
      {
        async getBlockNumber() {
          return 12300500n;
        },
        async getContractEvents() {
          return [];
        },
      },
      baseIdentity,
      {
        storage,
        deploymentBlock: 12300000n,
        maxRequests: 2,
        baseDelayMs: 0,
      }
    );
    assert.ok(readPersistedScannerRecoveryCursor(baseIdentity, storage));

    clearInFlightRecoveries();
    const recoveredAfterRewind = await recoverScannerMetadataBounded(
      rewoundClient,
      baseIdentity,
      {
        storage,
        deploymentBlock: 12300000n,
        maxRequests: 5,
        baseDelayMs: 0,
      }
    );
    assert.equal(recoveredAfterRewind.status, "recovered");
    assert.equal(recoveredAfterRewind.metadata.blockNumber, "12300005");

    // Verify Hardhat chainId 31337 returns 0n and Sepolia VaultHeist returns 12297950n
    // even when NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK is set
    const prevEnv = process.env.NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK;
    process.env.NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK = "99999999";
    try {
      assert.equal(
        getDeploymentLowerBoundBlock(11155111, VAULT_HEIST_ADDR),
        12297950n
      );
      assert.equal(getDeploymentLowerBoundBlock(31337, OTHER_CONTRACT_ADDR), 0n);
      assert.equal(
        getDeploymentLowerBoundBlock(11155111, OTHER_CONTRACT_ADDR),
        99999999n
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env.NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK;
      } else {
        process.env.NEXT_PUBLIC_VAULT_HEIST_DEPLOY_BLOCK = prevEnv;
      }
    }
  });
});
