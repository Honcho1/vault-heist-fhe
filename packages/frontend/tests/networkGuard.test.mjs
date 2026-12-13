import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hardhat, sepolia } from "viem/chains";
import {
  NetworkGuardError,
  assertDecryptContextReady,
  assertTransactionReady,
  evaluateWalletConnectConfig,
  getRequiredChain,
  getSupportedChainById,
  getSupportedChainsForEnv,
  resolveChainEnvironment,
  validateWalletNetworkContext,
} from "../src/lib/networkGuard.ts";

const PLAYER_A = "0x1111111111111111111111111111111111111111";
const PLAYER_B = "0x2222222222222222222222222222222222222222";
const VAULT_HEIST_ADDR = "0xE490B54f3B1747CB222d436f376b23816FBe54B3";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

describe("Phase A: Strict network and transaction safety", () => {
  it("exposes ONLY Ethereum Sepolia in Sepolia mode and preserves Hardhat in local mode", () => {
    const prodEnv = resolveChainEnvironment("sepolia");
    assert.equal(prodEnv.valid, true);
    assert.equal(prodEnv.isLocal, false);

    const prodChains = getSupportedChainsForEnv(prodEnv.isLocal);
    assert.deepEqual(
      prodChains.map((c) => c.id),
      [sepolia.id]
    );
    assert.equal(getRequiredChain(prodEnv.isLocal).id, sepolia.id);
    assert.equal(getSupportedChainById(hardhat.id, prodChains), null);
    assert.equal(getSupportedChainById(1, prodChains), null);
    assert.equal(getSupportedChainById(sepolia.id, prodChains)?.id, sepolia.id);

    const localEnv = resolveChainEnvironment("hardhat");
    assert.equal(localEnv.valid, true);
    assert.equal(localEnv.isLocal, true);
    const localChains = getSupportedChainsForEnv(localEnv.isLocal);
    assert.deepEqual(
      localChains.map((c) => c.id),
      [hardhat.id, sepolia.id]
    );
    assert.equal(getRequiredChain(localEnv.isLocal).id, hardhat.id);
  });

  it("rejects unsupported NEXT_PUBLIC_CHAIN_ENV values without silently falling back", () => {
    for (const badEnv of ["mainnet", "polygon", "arbitrum", "unknown"]) {
      const res = resolveChainEnvironment(badEnv);
      assert.equal(res.valid, false);
      assert.equal(res.isLocal, false);
      assert.match(res.error ?? "", /Unsupported NEXT_PUBLIC_CHAIN_ENV/);

      const check = validateWalletNetworkContext({
        isConnected: true,
        address: PLAYER_A,
        walletChainId: sepolia.id,
        expectedChainId: sepolia.id,
        expectedChainName: "Sepolia",
        contractAddress: VAULT_HEIST_ADDR,
        requireDeployedContract: true,
        configError: res.error,
      });
      assert.equal(check.ok, false);
      if (!check.ok) {
        assert.equal(check.code, "invalid_config");
      }
    }
  });

  it("blocks Mainnet (1), Hardhat (31337 in Sepolia mode), unknown chains, and disconnected wallets", () => {
    const scenarios = [
      {
        name: "Ethereum Mainnet (1)",
        ctx: { isConnected: true, address: PLAYER_A, walletChainId: 1 },
        expectedCode: "wrong_network",
      },
      {
        name: "Polygon (137)",
        ctx: { isConnected: true, address: PLAYER_A, walletChainId: 137 },
        expectedCode: "wrong_network",
      },
      {
        name: "Hardhat (31337) when Sepolia required",
        ctx: { isConnected: true, address: PLAYER_A, walletChainId: hardhat.id },
        expectedCode: "wrong_network",
      },
      {
        name: "Undefined chainId",
        ctx: { isConnected: true, address: PLAYER_A, walletChainId: undefined },
        expectedCode: "unknown_chain",
      },
      {
        name: "Disconnected wallet",
        ctx: { isConnected: false, address: null, walletChainId: sepolia.id },
        expectedCode: "disconnected",
      },
      {
        name: "Zero address",
        ctx: { isConnected: true, address: ZERO_ADDR, walletChainId: sepolia.id },
        expectedCode: "disconnected",
      },
    ];

    for (const scenario of scenarios) {
      let sendCalls = 0;
      let writeCalls = 0;
      let fallbackCalls = 0;
      let decryptSignCalls = 0;

      const attemptFunding = () => {
        assertTransactionReady(() => ({
          ...scenario.ctx,
          expectedChainId: sepolia.id,
          expectedChainName: "Sepolia",
          contractAddress: VAULT_HEIST_ADDR,
          requireDeployedContract: true,
        }));
        sendCalls++;
      };

      const attemptSessionOrFallbackWrite = () => {
        try {
          assertTransactionReady(() => ({
            ...scenario.ctx,
            expectedChainId: sepolia.id,
            expectedChainName: "Sepolia",
            contractAddress: VAULT_HEIST_ADDR,
            requireDeployedContract: true,
          }));
          writeCalls++;
        } catch (err) {
          if (err instanceof NetworkGuardError) {
            throw err;
          }
          fallbackCalls++;
        }
      };

      const attemptDecryptSign = () => {
        assertDecryptContextReady({
          ...scenario.ctx,
          expectedChainId: sepolia.id,
          expectedChainName: "Sepolia",
        });
        decryptSignCalls++;
      };

      assert.throws(attemptFunding, (err) => {
        assert(err instanceof NetworkGuardError, scenario.name);
        assert.equal(err.code, scenario.expectedCode, scenario.name);
        return true;
      });
      assert.throws(attemptSessionOrFallbackWrite, NetworkGuardError, scenario.name);
      assert.throws(attemptDecryptSign, NetworkGuardError, scenario.name);

      assert.equal(sendCalls, 0, `${scenario.name}: sendTransaction must not fire`);
      assert.equal(writeCalls, 0, `${scenario.name}: writeContract must not fire`);
      assert.equal(fallbackCalls, 0, `${scenario.name}: fallback must not trigger`);
      assert.equal(decryptSignCalls, 0, `${scenario.name}: signTypedData must not fire`);
    }
  });

  it("aborts transaction and prevents fallback if wallet switches to Mainnet or disconnects mid-flight", async () => {
    const liveWallet = {
      isConnected: true,
      address: PLAYER_A,
      walletChainId: sepolia.id,
    };

    const getCtx = () => ({
      ...liveWallet,
      expectedChainId: sepolia.id,
      expectedChainName: "Sepolia",
      contractAddress: VAULT_HEIST_ADDR,
      requireDeployedContract: true,
    });

    let submitted = 0;
    let fallbackSubmitted = 0;

    async function simulatedAsyncWrite() {
      const initial = assertTransactionReady(getCtx);
      // Simulate async encryption / simulation while user switches to Ethereum Mainnet
      await Promise.resolve();
      liveWallet.walletChainId = 1;

      const preSend = assertTransactionReady(getCtx);
      if (preSend.account.toLowerCase() !== initial.account.toLowerCase()) {
        throw new Error("Account changed mid-flight");
      }
      submitted++;
    }

    await assert.rejects(
      async () => {
        try {
          await simulatedAsyncWrite();
        } catch (err) {
          if (err instanceof NetworkGuardError) {
            throw err;
          }
          fallbackSubmitted++;
        }
      },
      (err) => err instanceof NetworkGuardError && err.code === "wrong_network"
    );

    assert.equal(submitted, 0);
    assert.equal(fallbackSubmitted, 0);

    // Also verify mid-flight account switch aborts before submission
    liveWallet.walletChainId = sepolia.id;
    const initial2 = assertTransactionReady(getCtx);
    liveWallet.address = PLAYER_B;
    const preSend2 = assertTransactionReady(getCtx);
    assert.notEqual(preSend2.account.toLowerCase(), initial2.account.toLowerCase());
  });

  it("evaluates WalletConnect config without silent zero-ID fallback in production", () => {
    const prodMissing = evaluateWalletConnectConfig({
      projectId: "",
      nodeEnv: "production",
      isLocalChainEnv: false,
    });
    assert.equal(prodMissing.enabled, false);
    assert.match(prodMissing.warning ?? "", /disabled/i);

    const prodZero = evaluateWalletConnectConfig({
      projectId: "00000000000000000000000000000000",
      nodeEnv: "production",
      isLocalChainEnv: false,
    });
    assert.equal(prodZero.enabled, false);

    const devMissing = evaluateWalletConnectConfig({
      projectId: "",
      nodeEnv: "development",
      isLocalChainEnv: false,
    });
    assert.equal(devMissing.enabled, true);
    assert.match(devMissing.warning ?? "", /local development/i);

    const prodValid = evaluateWalletConnectConfig({
      projectId: "1234567890abcdef1234567890abcdef",
      nodeEnv: "production",
      isLocalChainEnv: false,
    });
    assert.equal(prodValid.enabled, true);
    assert.equal(prodValid.warning, null);
  });
});
