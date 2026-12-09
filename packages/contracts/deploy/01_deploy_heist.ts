import fs from "node:fs";
import path from "node:path";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { DeployFunction, DeploymentSubmission, Receipt } from "hardhat-deploy/types";
import type { HardhatRuntimeEnvironment } from "hardhat/types";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

interface DeploymentAddresses {
  HeistLootToken: string;
  VaultHeist: string;
}

interface DeployedContractInfo {
  address: string;
  newlyDeployed: boolean;
}

function normalizeArg(value: unknown): unknown {
  if (typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value)) {
    return value.toLowerCase();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeArg);
  }
  return value;
}

/**
 * Deploys (or reuses an identical on-chain deployment of) `name` using Hardhat's native Ethers v6
 * `ContractFactory` and persists standard `hardhat-deploy` metadata via `deployments.save(...)`.
 *
 * Avoids `hardhat-deploy@0.14.1`'s internal Ethers v5 `deployments.deploy(...)` path, which sets
 * `customData: undefined` on non-zkSync deployment transactions and fails Ethers v5
 * `JsonRpcProvider.hexlifyTransaction` property validation (`invalid object key - customData`).
 */
async function deployOrReuseContract(
  hre: HardhatRuntimeEnvironment,
  name: string,
  signer: HardhatEthersSigner,
  args: unknown[],
  waitConfirmations: number,
): Promise<DeployedContractInfo> {
  const { deployments, ethers } = hre;
  const extendedArtifact = await deployments.getExtendedArtifact(name);
  const existing = await deployments.getOrNull(name);

  if (existing?.address) {
    const sameBytecode = existing.bytecode === extendedArtifact.bytecode;
    const sameArgs =
      JSON.stringify((existing.args ?? []).map(normalizeArg)) === JSON.stringify(args.map(normalizeArg));

    if (sameBytecode && sameArgs) {
      const onChainCode = await ethers.provider.getCode(existing.address);
      if (onChainCode && onChainCode !== "0x" && onChainCode !== "0x0") {
        const checksumAddress = ethers.getAddress(existing.address);
        console.log(`reusing "${name}" at ${checksumAddress}`);
        return {
          address: checksumAddress,
          newlyDeployed: false,
        };
      }
    }
  }

  console.log(`deploying "${name}"...`);
  const factory = await ethers.getContractFactory(name, signer);
  const contract = await factory.deploy(...args);
  const deployTx = contract.deploymentTransaction();

  if (!deployTx) {
    throw new Error(`Deployment transaction was not created for "${name}".`);
  }

  console.log(
    `  tx: ${deployTx.hash} (waiting for ${waitConfirmations} confirmation${waitConfirmations === 1 ? "" : "s"})...`,
  );
  const receipt = await deployTx.wait(waitConfirmations);
  if (!receipt || receipt.status !== 1) {
    throw new Error(`Deployment of "${name}" failed in transaction ${deployTx.hash}.`);
  }

  const address = ethers.getAddress(await contract.getAddress());
  const formattedReceipt: Receipt = {
    from: receipt.from,
    to: receipt.to ?? undefined,
    contractAddress: address,
    transactionHash: receipt.hash,
    blockHash: receipt.blockHash,
    blockNumber: receipt.blockNumber,
    transactionIndex: receipt.index,
    cumulativeGasUsed: receipt.cumulativeGasUsed.toString(),
    gasUsed: receipt.gasUsed.toString(),
    logsBloom: receipt.logsBloom,
    status: receipt.status ?? 1,
    logs: receipt.logs.map((log) => ({
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      transactionIndex: log.transactionIndex,
      logIndex: log.index,
      removed: log.removed,
      address: log.address,
      topics: [...log.topics],
      data: log.data,
    })),
  };

  const submission: DeploymentSubmission = {
    ...extendedArtifact,
    address,
    args,
    transactionHash: receipt.hash,
    receipt: formattedReceipt,
  };
  await deployments.save(name, submission);

  console.log(`"${name}" deployed at ${address} with ${receipt.gasUsed.toString()} gas`);
  return {
    address,
    newlyDeployed: true,
  };
}

function readExistingDeployments(outputPath: string): Record<number, DeploymentAddresses> {
  const defaults: Record<number, DeploymentAddresses> = {
    31337: { HeistLootToken: ZERO_ADDRESS, VaultHeist: ZERO_ADDRESS },
    11155111: { HeistLootToken: ZERO_ADDRESS, VaultHeist: ZERO_ADDRESS },
  };

  if (!fs.existsSync(outputPath)) {
    return defaults;
  }

  const existingContent = fs.readFileSync(outputPath, "utf8");
  const entryRegex =
    /(\d+):\s*\{\s*HeistLootToken:\s*"(0x[a-fA-F0-9]{40})"(?:\s*as\s*EvmAddress)?,\s*VaultHeist:\s*"(0x[a-fA-F0-9]{40})"(?:\s*as\s*EvmAddress)?/g;

  for (const match of existingContent.matchAll(entryRegex)) {
    const id = Number(match[1]);
    if (!Number.isNaN(id)) {
      defaults[id] = {
        HeistLootToken: match[2],
        VaultHeist: match[3],
      };
    }
  }

  return defaults;
}

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { getNamedAccounts, artifacts, network, ethers } = hre;
  const namedAccounts = await getNamedAccounts();
  const fallbackSigner = (await ethers.getSigners())[0];
  const deployerAccount = namedAccounts.deployer ?? fallbackSigner?.address;

  if (!deployerAccount) {
    throw new Error(
      `No deployer account configured for network "${network.name}". Check PRIVATE_KEY in packages/contracts/.env.`,
    );
  }

  const deployerSigner = await ethers.getSigner(deployerAccount);
  const deployer = deployerSigner.address;

  const chainId = Number(network.config.chainId ?? (await ethers.provider.getNetwork()).chainId);
  const waitConfirmations = network.name === "sepolia" ? 2 : 1;

  console.log(`\n[VaultHeist Deploy] Network: ${network.name} (chainId: ${chainId})`);
  console.log(`[VaultHeist Deploy] Deployer: ${deployer}`);

  // 1. Deploy HeistLootToken(initialOwner)
  const heistLootToken = await deployOrReuseContract(
    hre,
    "HeistLootToken",
    deployerSigner,
    [deployer],
    waitConfirmations,
  );

  // 2. Deploy VaultHeist(heistLootTokenAddress)
  const vaultHeist = await deployOrReuseContract(
    hre,
    "VaultHeist",
    deployerSigner,
    [heistLootToken.address],
    waitConfirmations,
  );

  // 3. Authorize VaultHeist as the sole gameMinter on HeistLootToken
  const heistLootTokenContract = await ethers.getContractAt(
    "HeistLootToken",
    heistLootToken.address,
    deployerSigner,
  );
  const currentMinter = await heistLootTokenContract.gameMinter();
  if (currentMinter.toLowerCase() !== vaultHeist.address.toLowerCase()) {
    console.log(`executing HeistLootToken.setGameMinter(${vaultHeist.address})...`);
    const setMinterTx = await heistLootTokenContract.setGameMinter(vaultHeist.address);
    console.log(
      `  tx: ${setMinterTx.hash} (waiting for ${waitConfirmations} confirmation${waitConfirmations === 1 ? "" : "s"})...`,
    );
    const setMinterReceipt = await setMinterTx.wait(waitConfirmations);
    if (!setMinterReceipt || setMinterReceipt.status !== 1) {
      throw new Error(`HeistLootToken.setGameMinter failed in transaction ${setMinterTx.hash}.`);
    }
    console.log(`HeistLootToken.setGameMinter confirmed with ${setMinterReceipt.gasUsed.toString()} gas`);
  } else {
    console.log(`HeistLootToken.gameMinter already set to ${vaultHeist.address}`);
  }

  // 4. Export addresses, chainId, and full `as const` ABIs to packages/frontend/src/lib/contracts.ts
  const heistLootTokenArtifact = await artifacts.readArtifact("HeistLootToken");
  const vaultHeistArtifact = await artifacts.readArtifact("VaultHeist");

  const frontendContractsPath = path.resolve(__dirname, "../../frontend/src/lib/contracts.ts");
  fs.mkdirSync(path.dirname(frontendContractsPath), { recursive: true });

  const allDeployments = readExistingDeployments(frontendContractsPath);
  allDeployments[chainId] = {
    HeistLootToken: heistLootToken.address,
    VaultHeist: vaultHeist.address,
  };

  const deploymentEntries = Object.keys(allDeployments)
    .map(Number)
    .sort((a, b) => a - b)
    .map(
      (id) => `  ${id}: {
    HeistLootToken: "${allDeployments[id].HeistLootToken}" as EvmAddress,
    VaultHeist: "${allDeployments[id].VaultHeist}" as EvmAddress,
  },`,
    )
    .join("\n");

  const fileContents = `/* eslint-disable */
// Auto-generated by packages/contracts/deploy/01_deploy_heist.ts. Do not edit manually.

export type EvmAddress = \`0x\${string}\`;

export const CHAIN_ID = ${chainId} as const;
export const DEPLOYED_CHAIN_ID = CHAIN_ID;
export const DEPLOYED_NETWORK = "${network.name}" as const;

export const HEIST_LOOT_TOKEN_ADDRESS = "${heistLootToken.address}" as const satisfies EvmAddress;
export const VAULT_HEIST_ADDRESS = "${vaultHeist.address}" as const satisfies EvmAddress;

export const CONTRACT_ADDRESSES = {
  chainId: CHAIN_ID,
  network: DEPLOYED_NETWORK,
  HeistLootToken: HEIST_LOOT_TOKEN_ADDRESS,
  VaultHeist: VAULT_HEIST_ADDRESS,
} as const;

export const DEPLOYMENTS = {
${deploymentEntries}
} as const;

export function getContractAddresses(chainId: number = CHAIN_ID): {
  HeistLootToken: EvmAddress;
  VaultHeist: EvmAddress;
} {
  const entry = (DEPLOYMENTS as Record<number, { HeistLootToken: EvmAddress; VaultHeist: EvmAddress } | undefined>)[
    chainId
  ];
  return (
    entry ?? {
      HeistLootToken: HEIST_LOOT_TOKEN_ADDRESS,
      VaultHeist: VAULT_HEIST_ADDRESS,
    }
  );
}

export const HEIST_LOOT_TOKEN_ABI = ${JSON.stringify(heistLootTokenArtifact.abi, null, 2)} as const;

export const VAULT_HEIST_ABI = ${JSON.stringify(vaultHeistArtifact.abi, null, 2)} as const;

export const CONTRACTS = {
  chainId: CHAIN_ID,
  HeistLootToken: {
    address: HEIST_LOOT_TOKEN_ADDRESS,
    abi: HEIST_LOOT_TOKEN_ABI,
  },
  VaultHeist: {
    address: VAULT_HEIST_ADDRESS,
    abi: VAULT_HEIST_ABI,
  },
} as const;
`;

  fs.writeFileSync(frontendContractsPath, fileContents, "utf8");
  console.log(`[VaultHeist Deploy] Exported typed ABIs & addresses to ${frontendContractsPath}`);

  if (network.name === "sepolia" || chainId === 11155111) {
    console.log("\n[VaultHeist Deploy] Etherscan Verification Commands:");
    console.log(`npx hardhat verify --network sepolia ${heistLootToken.address} ${deployer}`);
    console.log(`npx hardhat verify --network sepolia ${vaultHeist.address} ${heistLootToken.address}`);
  }
};

func.id = "deploy_vault_heist";
func.tags = ["all", "HeistLootToken", "VaultHeist"];

export default func;
