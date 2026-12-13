import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import {
  SEPOLIA_HTTP_BATCH_CONFIG,
  createVisibilityAwarePoller,
} from "../src/lib/rpcPolling.ts";
import { pollVaultHeistEventsStep } from "../src/lib/scannerRecovery.ts";
import { VAULT_HEIST_ABI } from "../src/lib/contracts.ts";

const VAULT_HEIST_ADDR = "0xE490B54f3B1747CB222d436f376b23816FBe54B3";

describe("Phase E/G: Visibility-aware polling & conservative HTTP JSON-RPC batching", () => {
  it("pauses polling while hidden, prevents overlapping polls, and runs single catch-up poll on visible", async () => {
    let hidden = false;
    let visibilityListener = null;
    let intervalCallback = null;
    let cleared = 0;
    let pollCalls = 0;
    let releaseSlowPoll = null;

    const poller = createVisibilityAwarePoller({
      intervalMs: 4000,
      isHidden: () => hidden,
      subscribeVisibility: (fn) => {
        visibilityListener = fn;
        return () => {
          visibilityListener = null;
        };
      },
      setIntervalFn: (fn) => {
        intervalCallback = fn;
        return 42;
      },
      clearIntervalFn: () => {
        cleared++;
        intervalCallback = null;
      },
      onPoll: async () => {
        pollCalls++;
        if (pollCalls === 1) {
          await new Promise((resolve) => {
            releaseSlowPoll = resolve;
          });
        }
      },
    });

    assert.equal(pollCalls, 1);
    await poller.trigger();
    await poller.trigger();
    assert.equal(pollCalls, 1);

    releaseSlowPoll();
    await Promise.resolve();
    await Promise.resolve();

    await intervalCallback();
    assert.equal(pollCalls, 2);

    hidden = true;
    visibilityListener();
    assert.equal(cleared, 1);
    assert.equal(intervalCallback, null);
    await poller.trigger();
    assert.equal(pollCalls, 2);

    hidden = false;
    visibilityListener();
    await Promise.resolve();
    assert.equal(pollCalls, 3);
    assert.notEqual(intervalCallback, null);

    poller.stop();
    assert.equal(poller.isStopped(), true);
    assert.equal(visibilityListener, null);
    assert.equal(intervalCallback, null);
  });

  it("uses conservative batchSize=10 to split 20 calls cleanly and preserves <=10-block eth_getLogs", async () => {
    assert.equal(SEPOLIA_HTTP_BATCH_CONFIG.batchSize, 10);

    const httpRequests = [];
    const loggedRanges = [];

    const mockFetch = async (_url, init) => {
      const payload = JSON.parse(String(init.body));
      httpRequests.push(payload);

      const handleSingle = (req) => {
        if (req.method === "eth_blockNumber") {
          return { jsonrpc: "2.0", id: req.id, result: "0xbb9a80" };
        }
        if (req.method === "eth_getLogs") {
          const from = BigInt(req.params[0].fromBlock);
          const to = BigInt(req.params[0].toBlock);
          loggedRanges.push({ from, to, span: to - from + 1n });
          return { jsonrpc: "2.0", id: req.id, result: [] };
        }
        if (req.method === "eth_call") {
          return {
            jsonrpc: "2.0",
            id: req.id,
            result:
              "0x0000000000000000000000000000000000000000000000000000000000000001",
          };
        }
        return { jsonrpc: "2.0", id: req.id, result: "0x0" };
      };

      const responseBody = Array.isArray(payload)
        ? payload.map(handleSingle)
        : handleSingle(payload);

      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createPublicClient({
      chain: sepolia,
      transport: http("https://rpc.example.invalid", {
        batch: SEPOLIA_HTTP_BATCH_CONFIG,
        fetchFn: mockFetch,
      }),
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        client.readContract({
          address: VAULT_HEIST_ADDR,
          abi: VAULT_HEIST_ABI,
          functionName: "nextMatchId",
        })
      )
    );

    assert.equal(results.length, 20);
    assert.ok(results.every((r) => r === 1n));
    // 20 concurrent calls split into 2 batches of 10
    assert.equal(httpRequests.length, 2);
    assert.equal(httpRequests[0].length, 10);
    assert.equal(httpRequests[1].length, 10);

    const step = await pollVaultHeistEventsStep({
      client,
      address: VAULT_HEIST_ADDR,
      abi: VAULT_HEIST_ABI,
      lastBlock: 12294750n,
    });
    assert.equal(step.gapTooLarge, true);
    assert.ok(loggedRanges.length > 0);
    for (const r of loggedRanges) {
      assert.ok(r.span >= 1n && r.span <= 10n, `span ${r.span} exceeded 10`);
    }
  });

  it("isolates per-item JSON-RPC errors inside a batch and fails cleanly on whole-batch HTTP 429", async () => {
    let callCounter = 0;
    const mockPerItemFetch = async (_url, init) => {
      const payload = JSON.parse(String(init.body));
      const handleSingle = (req) => {
        callCounter++;
        if (callCounter === 2) {
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32000, message: "execution reverted: simulated per-item error" },
          };
        }
        return {
          jsonrpc: "2.0",
          id: req.id,
          result:
            "0x0000000000000000000000000000000000000000000000000000000000000005",
        };
      };
      const body = Array.isArray(payload)
        ? payload.map(handleSingle)
        : handleSingle(payload);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const perItemClient = createPublicClient({
      chain: sepolia,
      transport: http("https://rpc.example.invalid", {
        batch: SEPOLIA_HTTP_BATCH_CONFIG,
        retryCount: 0,
        fetchFn: mockPerItemFetch,
      }),
    });

    const settled = await Promise.allSettled([
      perItemClient.readContract({
        address: VAULT_HEIST_ADDR,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      }),
      perItemClient.readContract({
        address: VAULT_HEIST_ADDR,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      }),
      perItemClient.readContract({
        address: VAULT_HEIST_ADDR,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      }),
    ]);

    assert.equal(settled[0].status, "fulfilled");
    assert.equal(settled[0].value, 5n);
    assert.equal(settled[1].status, "rejected");
    assert.match(String(settled[1].reason), /simulated per-item error/);
    assert.equal(settled[2].status, "fulfilled");
    assert.equal(settled[2].value, 5n);

    // Now simulate whole-batch HTTP 429 followed by healthy recovery
    let failNextBatch = true;
    const http429Client = createPublicClient({
      chain: sepolia,
      transport: http("https://rpc.example.invalid", {
        batch: SEPOLIA_HTTP_BATCH_CONFIG,
        retryCount: 0,
        fetchFn: async (_url, init) => {
          if (failNextBatch) {
            return new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
              status: 429,
              headers: { "content-type": "application/json" },
            });
          }
          const payload = JSON.parse(String(init.body));
          const body = Array.isArray(payload)
            ? payload.map((req) => ({
                jsonrpc: "2.0",
                id: req.id,
                result:
                  "0x0000000000000000000000000000000000000000000000000000000000000009",
              }))
            : {
                jsonrpc: "2.0",
                id: payload.id,
                result:
                  "0x0000000000000000000000000000000000000000000000000000000000000009",
              };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    });

    const batch429 = await Promise.allSettled([
      http429Client.readContract({
        address: VAULT_HEIST_ADDR,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      }),
      http429Client.readContract({
        address: VAULT_HEIST_ADDR,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      }),
    ]);
    assert.equal(batch429[0].status, "rejected");
    assert.equal(batch429[1].status, "rejected");

    failNextBatch = false;
    const recovered = await http429Client.readContract({
      address: VAULT_HEIST_ADDR,
      abi: VAULT_HEIST_ABI,
      functionName: "nextMatchId",
    });
    assert.equal(recovered, 9n);
  });
});
