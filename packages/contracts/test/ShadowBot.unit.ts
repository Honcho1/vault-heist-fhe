import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { HeistLootToken, VaultHeist } from "../typechain-types";

describe("VaultHeist (Part 1: Lobby, Session Keys, Vault Spawning & Solo Shadow Bot)", function () {
  const SHADOW_BOT_ADDRESS = "0x000000000000000000000000000000000000b071";

  let deployer: HardhatEthersSigner;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let carol: HardhatEthersSigner;
  let dave: HardhatEthersSigner;
  let eve: HardhatEthersSigner;
  let sessionAlice: HardhatEthersSigner;
  let sessionAliceNew: HardhatEthersSigner;
  let sessionBob: HardhatEthersSigner;

  let lootToken: HeistLootToken;
  let lootTokenAddress: string;
  let vaultHeist: VaultHeist;
  let vaultHeistAddress: string;

  async function expectDecryptEuint16ToFail(handle: string, signer: HardhatEthersSigner): Promise<void> {
    let failed = false;
    try {
      await fhevm.userDecryptEuint(FhevmType.euint16, handle, vaultHeistAddress, signer);
    } catch {
      failed = true;
    }
    expect(failed).to.equal(true);
  }

  async function deployFixture() {
    const tokenFactory = await ethers.getContractFactory("HeistLootToken");
    const deployedToken = (await tokenFactory.deploy(deployer.address)) as unknown as HeistLootToken;
    await deployedToken.waitForDeployment();
    const deployedTokenAddress = await deployedToken.getAddress();

    const heistFactory = await ethers.getContractFactory("VaultHeist");
    const deployedHeist = (await heistFactory.deploy(deployedTokenAddress)) as unknown as VaultHeist;
    await deployedHeist.waitForDeployment();
    const deployedHeistAddress = await deployedHeist.getAddress();

    await (await deployedToken.connect(deployer).setGameMinter(deployedHeistAddress)).wait();

    return {
      lootToken: deployedToken,
      lootTokenAddress: deployedTokenAddress,
      vaultHeist: deployedHeist,
      vaultHeistAddress: deployedHeistAddress,
    };
  }

  beforeEach(async function () {
    if (!fhevm.isMock) {
      this.skip();
    }

    [deployer, alice, bob, carol, dave, eve, sessionAlice, sessionAliceNew, sessionBob] =
      await ethers.getSigners();
    ({ lootToken, lootTokenAddress, vaultHeist, vaultHeistAddress } = await deployFixture());
  });

  describe("Deployment & Constants", function () {
    it("reverts when deployed with zero lootToken address", async function () {
      const heistFactory = await ethers.getContractFactory("VaultHeist");
      await expect(heistFactory.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        vaultHeist,
        "InvalidLootToken",
      );
    });

    it("stores immutable lootToken and expected constants", async function () {
      expect(await vaultHeist.lootToken()).to.equal(lootTokenAddress);
      expect(await lootToken.gameMinter()).to.equal(vaultHeistAddress);
      expect(await vaultHeist.MAX_TURNS()).to.equal(5);
      expect(await vaultHeist.STARTING_ENERGY()).to.equal(100);
      expect(await vaultHeist.MIN_PLAYERS()).to.equal(2);
      expect(await vaultHeist.MAX_PLAYERS()).to.equal(4);
      expect((await vaultHeist.SHADOW_BOT_ADDRESS()).toLowerCase()).to.equal(SHADOW_BOT_ADDRESS);
      expect(await vaultHeist.TURN_TIMEOUT()).to.equal(120n);
      expect(await vaultHeist.nextMatchId()).to.equal(1n);
    });
  });

  describe("Solo Mode (vs Shadow Bot)", function () {
    it("immediately starts a solo match, initializes encrypted state, and seeds 5 turns of vaults", async function () {
      const tx = await vaultHeist.connect(alice).createMatch(true, sessionAlice.address);
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt!.blockNumber);

      await expect(tx)
        .to.emit(vaultHeist, "SessionKeyUpdated")
        .withArgs(alice.address, ethers.ZeroAddress, sessionAlice.address)
        .and.to.emit(vaultHeist, "MatchCreated")
        .withArgs(1n, alice.address, true)
        .and.to.emit(vaultHeist, "PlayerJoined")
        .withArgs(1n, alice.address)
        .and.to.emit(vaultHeist, "PlayerJoined")
        .withArgs(1n, ethers.getAddress(SHADOW_BOT_ADDRESS))
        .and.to.emit(vaultHeist, "MatchStarted")
        .withArgs(1n, 1, BigInt(block!.timestamp) + 120n, 2n);

      const matchData = await vaultHeist.getMatch(1n);
      expect(matchData.id).to.equal(1n);
      expect(matchData.creator).to.equal(alice.address);
      expect(matchData.currentTurn).to.equal(1);
      expect(matchData.status).to.equal(1n); // MatchStatus.Active
      expect(matchData.vsShadowBot).to.equal(true);
      expect(matchData.turnDeadline).to.equal(BigInt(block!.timestamp) + 120n);
      expect(matchData.players).to.deep.equal([alice.address, ethers.getAddress(SHADOW_BOT_ADDRESS)]);

      const aliceState = await vaultHeist.getPlayerState(1n, alice.address);
      expect(aliceState.joined).to.equal(true);
      expect(aliceState.scannerUsed).to.equal(false);
      expect(aliceState.smokeBombUsed).to.equal(false);

      const decryptedEnergy = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        aliceState.encryptedEnergy,
        vaultHeistAddress,
        alice,
      );
      const decryptedLoot = await fhevm.userDecryptEuint(
        FhevmType.euint32,
        aliceState.encryptedLoot,
        vaultHeistAddress,
        alice,
      );
      expect(decryptedEnergy).to.equal(100n);
      expect(decryptedLoot).to.equal(0n);

      const botState = await vaultHeist.getPlayerState(1n, SHADOW_BOT_ADDRESS);
      expect(botState.joined).to.equal(true);

      for (let turn = 1; turn <= 5; turn++) {
        const vaults = await vaultHeist.getTurnVaults(1n, turn);
        expect(vaults.publicVaults[0]).to.be.gte(30n).and.lte(49n);
        expect(vaults.publicVaults[1]).to.be.gte(50n).and.lte(75n);
        expect(vaults.mysteryVault).to.not.equal(ethers.ZeroHash);
      }

      // Alice cannot decrypt Turn 1 Mystery Vault before using Scanner
      const turn1Vaults = await vaultHeist.getTurnVaults(1n, 1);
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, alice);

      // Joining an already-active solo match reverts
      await expect(vaultHeist.connect(bob).joinMatch(1n, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotWaiting")
        .withArgs(1n, 1);
    });
  });

  describe("Multiplayer Match Lobby", function () {
    it("creates a waiting lobby, enforces lobby rules, and allows creator (or session key) to start", async function () {
      await expect(vaultHeist.connect(alice).createMatch(false, sessionAlice.address))
        .to.emit(vaultHeist, "MatchCreated")
        .withArgs(1n, alice.address, false)
        .and.to.emit(vaultHeist, "PlayerJoined")
        .withArgs(1n, alice.address);

      const waitingMatch = await vaultHeist.getMatch(1n);
      expect(waitingMatch.status).to.equal(0n); // MatchStatus.Waiting
      expect(waitingMatch.currentTurn).to.equal(0);
      expect(waitingMatch.vsShadowBot).to.equal(false);
      expect(waitingMatch.players).to.deep.equal([alice.address]);

      // Cannot start with only 1 player
      await expect(vaultHeist.connect(alice).startMultiplayerMatch(1n))
        .to.be.revertedWithCustomError(vaultHeist, "NotEnoughPlayers")
        .withArgs(1n, 1n);

      // Duplicate join reverts
      await expect(vaultHeist.connect(alice).joinMatch(1n, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(vaultHeist, "AlreadyJoined")
        .withArgs(1n, alice.address);

      // Bob joins with session key
      await expect(vaultHeist.connect(bob).joinMatch(1n, sessionBob.address))
        .to.emit(vaultHeist, "PlayerJoined")
        .withArgs(1n, bob.address);

      // Non-creator cannot start
      await expect(vaultHeist.connect(bob).startMultiplayerMatch(1n))
        .to.be.revertedWithCustomError(vaultHeist, "UnauthorizedCaller")
        .withArgs(1n, bob.address);

      // Creator's session key can start once MIN_PLAYERS (2) have joined
      await expect(vaultHeist.connect(sessionAlice).startMultiplayerMatch(1n)).to.emit(vaultHeist, "MatchStarted");

      const activeMatch = await vaultHeist.getMatch(1n);
      expect(activeMatch.status).to.equal(1n); // MatchStatus.Active
      expect(activeMatch.currentTurn).to.equal(1);
      expect(activeMatch.players).to.deep.equal([alice.address, bob.address]);

      // Both players have initialized encrypted energy (100) and loot (0)
      for (const player of [alice, bob]) {
        const state = await vaultHeist.getPlayerState(1n, player.address);
        expect(
          await fhevm.userDecryptEuint(FhevmType.euint16, state.encryptedEnergy, vaultHeistAddress, player),
        ).to.equal(100n);
        expect(
          await fhevm.userDecryptEuint(FhevmType.euint32, state.encryptedLoot, vaultHeistAddress, player),
        ).to.equal(0n);
      }

      // All 5 turns are seeded
      for (let turn = 1; turn <= 5; turn++) {
        const vaults = await vaultHeist.getTurnVaults(1n, turn);
        expect(vaults.publicVaults[0]).to.be.gte(30n).and.lte(49n);
        expect(vaults.publicVaults[1]).to.be.gte(50n).and.lte(75n);
        expect(vaults.mysteryVault).to.not.equal(ethers.ZeroHash);
      }
    });

    it("auto-starts when MAX_PLAYERS (4) join and rejects a 5th player", async function () {
      await (await vaultHeist.connect(alice).createMatch(false, ethers.ZeroAddress)).wait();
      await (await vaultHeist.connect(bob).joinMatch(1n, ethers.ZeroAddress)).wait();
      await (await vaultHeist.connect(carol).joinMatch(1n, ethers.ZeroAddress)).wait();

      expect((await vaultHeist.getMatch(1n)).status).to.equal(0n);

      await expect(vaultHeist.connect(dave).joinMatch(1n, ethers.ZeroAddress))
        .to.emit(vaultHeist, "PlayerJoined")
        .withArgs(1n, dave.address)
        .and.to.emit(vaultHeist, "MatchStarted");

      const activeMatch = await vaultHeist.getMatch(1n);
      expect(activeMatch.status).to.equal(1n);
      expect(activeMatch.players).to.deep.equal([alice.address, bob.address, carol.address, dave.address]);

      await expect(vaultHeist.connect(eve).joinMatch(1n, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotWaiting")
        .withArgs(1n, 1);
    });
  });

  describe("Session Key Delegation", function () {
    it("supports setting, rotating, and revoking session keys and enforces uniqueness", async function () {
      await expect(vaultHeist.connect(alice).setSessionKey(sessionAlice.address))
        .to.emit(vaultHeist, "SessionKeyUpdated")
        .withArgs(alice.address, ethers.ZeroAddress, sessionAlice.address);

      expect(await vaultHeist.sessionKeyOf(alice.address)).to.equal(sessionAlice.address);
      expect(await vaultHeist.playerOfSessionKey(sessionAlice.address)).to.equal(alice.address);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, alice.address)).to.equal(true);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, sessionAlice.address)).to.equal(true);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, bob.address)).to.equal(false);

      // Another player cannot steal Alice's active session key
      await expect(vaultHeist.connect(bob).setSessionKey(sessionAlice.address))
        .to.be.revertedWithCustomError(vaultHeist, "SessionKeyAlreadyAssigned")
        .withArgs(sessionAlice.address);

      // Cannot delegate to self or SHADOW_BOT_ADDRESS
      await expect(vaultHeist.connect(alice).setSessionKey(alice.address))
        .to.be.revertedWithCustomError(vaultHeist, "InvalidSessionKey")
        .withArgs(alice.address);
      await expect(vaultHeist.connect(alice).setSessionKey(SHADOW_BOT_ADDRESS))
        .to.be.revertedWithCustomError(vaultHeist, "InvalidSessionKey")
        .withArgs(ethers.getAddress(SHADOW_BOT_ADDRESS));

      // Rotate Alice's session key
      await expect(vaultHeist.connect(alice).setSessionKey(sessionAliceNew.address))
        .to.emit(vaultHeist, "SessionKeyUpdated")
        .withArgs(alice.address, sessionAlice.address, sessionAliceNew.address);

      expect(await vaultHeist.playerOfSessionKey(sessionAlice.address)).to.equal(ethers.ZeroAddress);
      expect(await vaultHeist.playerOfSessionKey(sessionAliceNew.address)).to.equal(alice.address);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, sessionAlice.address)).to.equal(false);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, sessionAliceNew.address)).to.equal(true);

      // Revoke Alice's session key
      await expect(vaultHeist.connect(alice).setSessionKey(ethers.ZeroAddress))
        .to.emit(vaultHeist, "SessionKeyUpdated")
        .withArgs(alice.address, sessionAliceNew.address, ethers.ZeroAddress);

      expect(await vaultHeist.sessionKeyOf(alice.address)).to.equal(ethers.ZeroAddress);
      expect(await vaultHeist.playerOfSessionKey(sessionAliceNew.address)).to.equal(ethers.ZeroAddress);
      expect(await vaultHeist.isAuthorizedSigner(alice.address, sessionAliceNew.address)).to.equal(false);
    });
  });

  describe("activateScanner & Mystery Vault Confidentiality", function () {
    it("allows ONLY the scanning player (via wallet or sessionKey) to decrypt Turn 1 mysteryVault", async function () {
      await (await vaultHeist.connect(alice).createMatch(false, sessionAlice.address)).wait();
      await (await vaultHeist.connect(bob).joinMatch(1n, sessionBob.address)).wait();

      // Cannot scan while Waiting
      await expect(vaultHeist.connect(sessionAlice).activateScanner(1n))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotActive")
        .withArgs(1n, 0);

      await (await vaultHeist.connect(sessionAlice).startMultiplayerMatch(1n)).wait();

      const turn1Vaults = await vaultHeist.getTurnVaults(1n, 1);
      const turn2Vaults = await vaultHeist.getTurnVaults(1n, 2);

      // Neither Alice nor Bob can decrypt Turn 1 mysteryVault before scanning
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, alice);
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, bob);

      // Alice's session key activates Scanner in Turn 1
      await expect(vaultHeist.connect(sessionAlice).activateScanner(1n))
        .to.emit(vaultHeist, "ScannerActivated")
        .withArgs(1n, alice.address, 1);

      const aliceState = await vaultHeist.getPlayerState(1n, alice.address);
      const bobState = await vaultHeist.getPlayerState(1n, bob.address);
      expect(aliceState.scannerUsed).to.equal(true);
      expect(bobState.scannerUsed).to.equal(false);

      // Alice can now decrypt Turn 1 mysteryVault (range 20..109)
      const aliceMysteryValue = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        turn1Vaults.mysteryVault,
        vaultHeistAddress,
        alice,
      );
      expect(aliceMysteryValue).to.be.gte(20n).and.lte(109n);

      // Bob STILL cannot decrypt Turn 1 mysteryVault
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, bob);

      // Eve (outsider) cannot decrypt Turn 1 mysteryVault
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, eve);

      // Alice CANNOT decrypt Turn 2 mysteryVault (permission granted only for currentTurn = 1)
      await expectDecryptEuint16ToFail(turn2Vaults.mysteryVault, alice);

      // Alice cannot activate Scanner twice (either directly or via session key)
      await expect(vaultHeist.connect(alice).activateScanner(1n))
        .to.be.revertedWithCustomError(vaultHeist, "ScannerAlreadyUsed")
        .withArgs(1n, alice.address);
      await expect(vaultHeist.connect(sessionAlice).activateScanner(1n))
        .to.be.revertedWithCustomError(vaultHeist, "ScannerAlreadyUsed")
        .withArgs(1n, alice.address);

      // Outsider Eve cannot activate Scanner
      await expect(vaultHeist.connect(eve).activateScanner(1n))
        .to.be.revertedWithCustomError(vaultHeist, "NotMatchPlayer")
        .withArgs(1n, eve.address);

      // Bob activates his own Scanner via sessionBob and decrypts the same Turn 1 mysteryVault value
      await expect(vaultHeist.connect(sessionBob).activateScanner(1n))
        .to.emit(vaultHeist, "ScannerActivated")
        .withArgs(1n, bob.address, 1);

      const bobMysteryValue = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        turn1Vaults.mysteryVault,
        vaultHeistAddress,
        bob,
      );
      expect(bobMysteryValue).to.equal(aliceMysteryValue);
    });

    it("blocks a revoked session key from activating Scanner and works in Solo mode", async function () {
      await (await vaultHeist.connect(alice).createMatch(true, sessionAlice.address)).wait();

      // Revoke Alice's session key
      await (await vaultHeist.connect(alice).setSessionKey(ethers.ZeroAddress)).wait();

      // Revoked session key can no longer act
      await expect(vaultHeist.connect(sessionAlice).activateScanner(1n))
        .to.be.revertedWithCustomError(vaultHeist, "NotMatchPlayer")
        .withArgs(1n, sessionAlice.address);

      // Alice rotates to a new session key and scans
      await (await vaultHeist.connect(alice).setSessionKey(sessionAliceNew.address)).wait();
      await expect(vaultHeist.connect(sessionAliceNew).activateScanner(1n))
        .to.emit(vaultHeist, "ScannerActivated")
        .withArgs(1n, alice.address, 1);

      const turn1Vaults = await vaultHeist.getTurnVaults(1n, 1);
      const mysteryValue = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        turn1Vaults.mysteryVault,
        vaultHeistAddress,
        alice,
      );
      expect(mysteryValue).to.be.gte(20n).and.lte(109n);

      // Outsider Bob cannot decrypt Alice's solo match Mystery Vault
      await expectDecryptEuint16ToFail(turn1Vaults.mysteryVault, bob);
    });
  });
});
