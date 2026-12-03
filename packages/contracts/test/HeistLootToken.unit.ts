import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { HeistLootToken, MockGameMinter } from "../typechain-types";

describe("HeistLootToken", function () {
  let deployer: HardhatEthersSigner;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let newOwner: HardhatEthersSigner;

  let token: HeistLootToken;
  let tokenAddress: string;
  let mockMinter: MockGameMinter;
  let mockMinterAddress: string;

  async function deployFixture() {
    const tokenFactory = await ethers.getContractFactory("HeistLootToken");
    const deployedToken = (await tokenFactory.deploy(deployer.address)) as unknown as HeistLootToken;
    await deployedToken.waitForDeployment();
    const deployedTokenAddress = await deployedToken.getAddress();

    const minterFactory = await ethers.getContractFactory("MockGameMinter");
    const deployedMinter = (await minterFactory.deploy(deployedTokenAddress)) as unknown as MockGameMinter;
    await deployedMinter.waitForDeployment();
    const deployedMinterAddress = await deployedMinter.getAddress();

    return {
      token: deployedToken,
      tokenAddress: deployedTokenAddress,
      mockMinter: deployedMinter,
      mockMinterAddress: deployedMinterAddress,
    };
  }

  beforeEach(async function () {
    if (!fhevm.isMock) {
      this.skip();
    }

    [deployer, alice, bob, newOwner] = await ethers.getSigners();
    ({ token, tokenAddress, mockMinter, mockMinterAddress } = await deployFixture());
  });

  describe("Deployment & Metadata", function () {
    it("sets token metadata and initial owner correctly", async function () {
      expect(await token.name()).to.equal("Confidential Heist Loot");
      expect(await token.symbol()).to.equal("cLOOT");
      expect(await token.decimals()).to.equal(6);
      expect(await token.owner()).to.equal(deployer.address);
      expect(await token.gameMinter()).to.equal(ethers.ZeroAddress);
    });
  });

  describe("Access Control & Ownable2Step", function () {
    it("allows owner to set gameMinter and emits GameMinterUpdated", async function () {
      await expect(token.connect(deployer).setGameMinter(mockMinterAddress))
        .to.emit(token, "GameMinterUpdated")
        .withArgs(ethers.ZeroAddress, mockMinterAddress);

      expect(await token.gameMinter()).to.equal(mockMinterAddress);
    });

    it("reverts when non-owner tries to set gameMinter", async function () {
      await expect(token.connect(alice).setGameMinter(mockMinterAddress))
        .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount")
        .withArgs(alice.address);
    });

    it("reverts when setting gameMinter to zero address", async function () {
      await expect(token.connect(deployer).setGameMinter(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(token, "InvalidGameMinter")
        .withArgs(ethers.ZeroAddress);
    });

    it("supports two-step ownership transfer", async function () {
      await token.connect(deployer).transferOwnership(newOwner.address);
      expect(await token.owner()).to.equal(deployer.address);
      expect(await token.pendingOwner()).to.equal(newOwner.address);

      await token.connect(newOwner).acceptOwnership();
      expect(await token.owner()).to.equal(newOwner.address);

      await expect(token.connect(newOwner).setGameMinter(mockMinterAddress))
        .to.emit(token, "GameMinterUpdated")
        .withArgs(ethers.ZeroAddress, mockMinterAddress);
    });

    it("reverts when unauthorized account attempts to mint", async function () {
      await expect(token.connect(alice).mintPlaintextReward(alice.address, 100n))
        .to.be.revertedWithCustomError(token, "UnauthorizedMinter")
        .withArgs(alice.address);

      await expect(token.connect(alice).mintEncryptedReward(alice.address, ethers.ZeroHash))
        .to.be.revertedWithCustomError(token, "UnauthorizedMinter")
        .withArgs(alice.address);
    });
  });

  describe("Confidential Reward Minting", function () {
    beforeEach(async function () {
      await token.connect(deployer).setGameMinter(mockMinterAddress);
    });

    it("mints plaintext-wrapped and encrypted rewards to Alice and decrypts her balance accurately", async function () {
      // 1. Mint plaintext-wrapped reward (1,000,000 = 1.000000 cLOOT)
      const plaintextReward = 1_000_000n;
      const tx1 = await mockMinter.connect(deployer).rewardPlaintext(alice.address, plaintextReward);
      await tx1.wait();

      let aliceBalanceHandle = await token.confidentialBalanceOf(alice.address);
      let aliceDecryptedBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        aliceBalanceHandle,
        tokenAddress,
        alice,
      );
      expect(aliceDecryptedBalance).to.equal(plaintextReward);

      // 2. Mint an encrypted reward sourced from client externalEuint64 input (2,500,000 = 2.500000 cLOOT)
      const encryptedInputReward = 2_500_000n;
      const encryptedInput = await fhevm
        .createEncryptedInput(mockMinterAddress, deployer.address)
        .add64(encryptedInputReward)
        .encrypt();

      const tx2 = await mockMinter
        .connect(deployer)
        .rewardEncryptedFromExternal(alice.address, encryptedInput.handles[0], encryptedInput.inputProof);
      await tx2.wait();

      aliceBalanceHandle = await token.confidentialBalanceOf(alice.address);
      aliceDecryptedBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        aliceBalanceHandle,
        tokenAddress,
        alice,
      );
      expect(aliceDecryptedBalance).to.equal(plaintextReward + encryptedInputReward);

      // 3. Mint an on-chain FHE-computed encrypted reward (500,000 + 250,000 = 750,000)
      const baseReward = 500_000n;
      const bonusReward = 250_000n;
      const tx3 = await mockMinter.connect(deployer).rewardComputedEncrypted(alice.address, baseReward, bonusReward);
      await tx3.wait();

      aliceBalanceHandle = await token.confidentialBalanceOf(alice.address);
      aliceDecryptedBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        aliceBalanceHandle,
        tokenAddress,
        alice,
      );
      expect(aliceDecryptedBalance).to.equal(plaintextReward + encryptedInputReward + baseReward + bonusReward);
    });

    it("mints an encrypted reward as the very first mint on a fresh token (uninitialized totalSupply)", async function () {
      const initialEncryptedReward = 777_000n;
      const encryptedInput = await fhevm
        .createEncryptedInput(mockMinterAddress, deployer.address)
        .add64(initialEncryptedReward)
        .encrypt();

      const tx = await mockMinter
        .connect(deployer)
        .rewardEncryptedFromExternal(alice.address, encryptedInput.handles[0], encryptedInput.inputProof);
      await tx.wait();

      const aliceBalanceHandle = await token.confidentialBalanceOf(alice.address);
      const aliceDecryptedBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        aliceBalanceHandle,
        tokenAddress,
        alice,
      );
      expect(aliceDecryptedBalance).to.equal(initialEncryptedReward);
    });

    it("reverts mintEncryptedReward when gameMinter forgets FHE.allowTransient for the token", async function () {
      await expect(mockMinter.connect(deployer).rewardEncryptedWithoutTokenAllow(alice.address, 500n))
        .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedUseOfEncryptedAmount");
    });

    it("reverts when minting to the zero address", async function () {
      await expect(mockMinter.connect(deployer).rewardPlaintext(ethers.ZeroAddress, 100n))
        .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
        .withArgs(ethers.ZeroAddress);
    });

    it("preserves confidentiality (Bob cannot decrypt Alice's balance) and supports ERC-7984 transfers", async function () {
      await (await mockMinter.connect(deployer).rewardPlaintext(alice.address, 1_000_000n)).wait();

      const aliceBalanceHandle = await token.confidentialBalanceOf(alice.address);
      let bobDecryptionFailed = false;
      try {
        await fhevm.userDecryptEuint(FhevmType.euint64, aliceBalanceHandle, tokenAddress, bob);
      } catch {
        bobDecryptionFailed = true;
      }
      expect(bobDecryptionFailed).to.equal(true);

      // Alice confidentially transfers 400,000 cLOOT units to Bob
      const transferAmount = 400_000n;
      const encryptedTransfer = await fhevm
        .createEncryptedInput(tokenAddress, alice.address)
        .add64(transferAmount)
        .encrypt();

      const transferTx = await token
        .connect(alice)
        ["confidentialTransfer(address,bytes32,bytes)"](
          bob.address,
          encryptedTransfer.handles[0],
          encryptedTransfer.inputProof,
        );
      await transferTx.wait();

      const aliceNewBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        await token.confidentialBalanceOf(alice.address),
        tokenAddress,
        alice,
      );
      const bobNewBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        await token.confidentialBalanceOf(bob.address),
        tokenAddress,
        bob,
      );

      expect(aliceNewBalance).to.equal(600_000n);
      expect(bobNewBalance).to.equal(400_000n);
    });
  });
});
