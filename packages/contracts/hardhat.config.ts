import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(__dirname, ".env") });
import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-verify";
import "@typechain/hardhat";
import "hardhat-deploy";
import type { VerifyTaskArgs } from "@nomicfoundation/hardhat-verify";
import { TASK_COMPILE } from "hardhat/builtin-tasks/task-names";
import { HardhatUserConfig, subtask, task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";

const SEPOLIA_RPC_URL = process.env.SEPOLIA_RPC_URL ?? "";
const PRIVATE_KEY = process.env.PRIVATE_KEY ?? "";
const ETHERSCAN_API_KEY = (process.env.ETHERSCAN_API_KEY ?? "").trim();

/**
 * `@fhevm/hardhat-plugin` rewrites `fhevmTemp/@fhevm/solidity/config/ZamaConfig.sol`
 * differently on the `hardhat` mock network vs. live networks (`sepolia` / `mainnet`),
 * which changes 20 bytes in `ZamaEthereumConfig` constructor creation bytecode while
 * leaving deployed runtime bytecode identical. Because `hardhat-verify` does not invoke
 * `TASK_COMPILE_SOLIDITY_GET_SOURCE_PATHS`, running `hardhat test` or `hardhat compile`
 * on `defaultNetwork` ("hardhat") leaves mock creation bytecode in `fhevmTemp` and
 * `artifacts/build-info`. Running `TASK_COMPILE` under the target network before
 * verification regenerates `ZamaConfig.sol` and synchronizes `build-info` for that network.
 */
async function ensureTargetNetworkCompilation(hre: HardhatRuntimeEnvironment): Promise<void> {
  if (hre.network.name !== "hardhat" && hre.network.name !== "localhost") {
    await hre.run(TASK_COMPILE, { quiet: true });
  }
}

task("verify").setAction(async (taskArgs: VerifyTaskArgs, hre, runSuper) => {
  if (!taskArgs.listNetworks) {
    await ensureTargetNetworkCompilation(hre);
  }
  return runSuper(taskArgs);
});

subtask("verify:verify").setAction(async (taskArgs, hre, runSuper) => {
  await ensureTargetNetworkCompilation(hre);
  return runSuper(taskArgs);
});

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  namedAccounts: {
    deployer: {
      default: 0,
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
    },
    sepolia: {
      url: SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
      chainId: 11155111,
      accounts: PRIVATE_KEY ? [PRIVATE_KEY] : [],
    },
  },
  solidity: {
    version: "0.8.27",
    settings: {
      metadata: {
        bytecodeHash: "none",
      },
      optimizer: {
        enabled: true,
        runs: 800,
      },
      evmVersion: "cancun",
    },
  },
  typechain: {
    outDir: "typechain-types",
    target: "ethers-v6",
  },
  etherscan: {
    apiKey: ETHERSCAN_API_KEY,
    customChains: [
      {
        network: "sepolia",
        chainId: 11155111,
        urls: {
          apiURL: "https://api.etherscan.io/v2/api",
          browserURL: "https://sepolia.etherscan.io",
        },
      },
    ],
  },
  sourcify: {
    enabled: false,
  },
};

export default config;
