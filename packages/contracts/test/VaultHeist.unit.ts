import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { HeistLootToken, VaultHeist } from "../typechain-types";

describe("VaultHeist (Move Submission, Homomorphic Resolution, Timeout & ERC-7984 Payouts)", function () {
  const SHADOW_BOT_ADDRESS = "0x000000000000000000000000000000000000B071";

  let deployer: HardhatEthersSigner;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let eve: HardhatEthersSigner;
  let sessionAlice: HardhatEthersSigner;
  let sessionBob: HardhatEthersSigner;

  let lootToken: HeistLootToken;
  let lootTokenAddress: string;
  let vaultHeist: VaultHeist;
  let vaultHeistAddress: string;

  async function encryptMove(
    senderAddress: string,
    targetVault: number,
    bidAmount: number,
    useSmokeBomb: number,
  ) {
    return fhevm
      .createEncryptedInput(vaultHeistAddress, senderAddress)
      .add8(targetVault)
      .add16(bidAmount)
      .add8(useSmokeBomb)
      .encrypt();
  }

  async function submitEncryptedMove(
    matchId: bigint,
    player: HardhatEthersSigner,
    caller: HardhatEthersSigner,
    targetVault: number,
    bidAmount: number,
    useSmokeBomb: number,
  ) {
    const encrypted = await encryptMove(caller.address, targetVault, bidAmount, useSmokeBomb);
    return vaultHeist
      .connect(caller)
      .submitMove(
        matchId,
        player.address,
        encrypted.handles[0],
        encrypted.handles[1],
        encrypted.handles[2],
        encrypted.inputProof,
      );
  }

  async function expectDecryptToFail(decryptFn: () => Promise<unknown>): Promise<void> {
    let failed = false;
    try {
      await decryptFn();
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

  async function createActiveMultiplayerMatch(): Promise<bigint> {
    await (await vaultHeist.connect(alice).createMatch(false, sessionAlice.address)).wait();
    await (await vaultHeist.connect(bob).joinMatch(1n, sessionBob.address)).wait();
    await (await vaultHeist.connect(alice).startMultiplayerMatch(1n)).wait();
    return 1n;
  }

  async function decryptPlayerBalances(matchId: bigint, player: HardhatEthersSigner) {
    const state = await vaultHeist.getPlayerState(matchId, player.address);
    const energy = await fhevm.userDecryptEuint(
      FhevmType.euint16,
      state.encryptedEnergy,
      vaultHeistAddress,
      player,
    );
    const loot = await fhevm.userDecryptEuint(FhevmType.euint32, state.encryptedLoot, vaultHeistAddress, player);
    return { energy, loot, state };
  }

  beforeEach(async function () {
    if (!fhevm.isMock) {
      this.skip();
    }

    [deployer, alice, bob, eve, sessionAlice, sessionBob] = await ethers.getSigners();
    ({ lootToken, lootTokenAddress, vaultHeist, vaultHeistAddress } = await deployFixture());
  });

  describe("Homomorphic Bid Clamping", function () {
    it("clamps an encrypted bid of 250 down to starting Energy (100) without reverting", async function () {
      const matchId = await createActiveMultiplayerMatch();

      const tx = await submitEncryptedMove(matchId, alice, alice, 2, 250, 0);
      await expect(tx).to.emit(vaultHeist, "MoveSubmitted").withArgs(matchId, 1, alice.address);

      expect(await vaultHeist.hasSubmitted(matchId, 1, alice.address)).to.equal(true);
      expect(await vaultHeist.hasSubmitted(matchId, 1, bob.address)).to.equal(false);

      const move = await vaultHeist.getTurnMove(matchId, 1, alice.address);
      const decryptedVault = await fhevm.userDecryptEuint(
        FhevmType.euint8,
        move.targetVault,
        vaultHeistAddress,
        alice,
      );
      const decryptedBid = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        move.validBid,
        vaultHeistAddress,
        alice,
      );
      const decryptedSmoke = await fhevm.userDecryptEbool(move.validSmoke, vaultHeistAddress, alice);

      expect(decryptedVault).to.equal(2n);
      expect(decryptedBid).to.equal(100n);
      expect(decryptedSmoke).to.equal(false);
    });

    it("preserves an in-range encrypted bid accurately", async function () {
      const matchId = await createActiveMultiplayerMatch();

      await (await submitEncryptedMove(matchId, bob, sessionBob, 3, 45, 0)).wait();

      const move = await vaultHeist.getTurnMove(matchId, 1, bob.address);
      const decryptedVault = await fhevm.userDecryptEuint(
        FhevmType.euint8,
        move.targetVault,
        vaultHeistAddress,
        bob,
      );
      const decryptedBid = await fhevm.userDecryptEuint(
        FhevmType.euint16,
        move.validBid,
        vaultHeistAddress,
        bob,
      );

      expect(decryptedVault).to.equal(3n);
      expect(decryptedBid).to.equal(45n);
    });
  });

  describe("Homomorphic Target Vault Clamping", function () {
    it("clamps out-of-bounds targetVault values (0 and 9) cleanly to 1", async function () {
      const matchId = await createActiveMultiplayerMatch();

      // Alice submits targetVault = 0 (too low), Bob submits targetVault = 9 (too high)
      await (await submitEncryptedMove(matchId, alice, alice, 0, 20, 0)).wait();
      await (await submitEncryptedMove(matchId, bob, bob, 9, 30, 0)).wait();

      const aliceMove = await vaultHeist.getTurnMove(matchId, 1, alice.address);
      const bobMove = await vaultHeist.getTurnMove(matchId, 1, bob.address);

      expect(
        await fhevm.userDecryptEuint(FhevmType.euint8, aliceMove.targetVault, vaultHeistAddress, alice),
      ).to.equal(1n);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint8, bobMove.targetVault, vaultHeistAddress, bob),
      ).to.equal(1n);
    });

    it("keeps valid targetVault choices (1, 2, 3) unchanged across turns", async function () {
      await (await vaultHeist.connect(alice).createMatch(true, sessionAlice.address)).wait();

      for (const vaultChoice of [1, 2, 3]) {
        const currentTurn = Number((await vaultHeist.getMatch(1n)).currentTurn);
        await (await submitEncryptedMove(1n, alice, sessionAlice, vaultChoice, 15, 0)).wait();

        const move = await vaultHeist.getTurnMove(1n, currentTurn, alice.address);
        expect(
          await fhevm.userDecryptEuint(FhevmType.euint8, move.targetVault, vaultHeistAddress, alice),
        ).to.equal(BigInt(vaultChoice));
      }
    });
  });

  describe("Encrypted Smoke Bomb Tracking", function () {
    it("sets validSmoke = true on Turn 1 and validSmoke = false on Turn 2 when extUseSmokeBomb = 1 twice", async function () {
      const matchId = await createActiveMultiplayerMatch();

      // Initially hasUsedSmoke is false
      expect(
        await fhevm.userDecryptEbool(
          await vaultHeist.hasUsedSmoke(matchId, alice.address),
          vaultHeistAddress,
          alice,
        ),
      ).to.equal(false);

      // Turn 1: Alice uses Smoke Bomb (1), Bob does not (0) -> triggers _resolveTurn to Turn 2
      await (await submitEncryptedMove(matchId, alice, alice, 2, 25, 1)).wait();
      await expect(submitEncryptedMove(matchId, bob, bob, 1, 25, 0))
        .to.emit(vaultHeist, "TurnResolved")
        .withArgs(matchId, 1);

      expect((await vaultHeist.getMatch(matchId)).currentTurn).to.equal(2);

      // Turn 1 validSmoke == true, hasUsedSmoke == true
      const turn1Move = await vaultHeist.getTurnMove(matchId, 1, alice.address);
      expect(await fhevm.userDecryptEbool(turn1Move.validSmoke, vaultHeistAddress, alice)).to.equal(true);
      expect(
        await fhevm.userDecryptEbool(
          await vaultHeist.hasUsedSmoke(matchId, alice.address),
          vaultHeistAddress,
          alice,
        ),
      ).to.equal(true);

      // Turn 2: Alice attempts Smoke Bomb (1) a second time -> homomorphically rejected (validSmoke == false)
      await (await submitEncryptedMove(matchId, alice, sessionAlice, 3, 20, 1)).wait();
      await (await submitEncryptedMove(matchId, bob, sessionBob, 2, 10, 1)).wait();

      const turn2AliceMove = await vaultHeist.getTurnMove(matchId, 2, alice.address);
      expect(await fhevm.userDecryptEbool(turn2AliceMove.validSmoke, vaultHeistAddress, alice)).to.equal(false);

      // Bob saved his Smoke Bomb in Turn 1, so his Turn 2 Smoke Bomb succeeds
      const turn2BobMove = await vaultHeist.getTurnMove(matchId, 2, bob.address);
      expect(await fhevm.userDecryptEbool(turn2BobMove.validSmoke, vaultHeistAddress, bob)).to.equal(true);
      expect(
        await fhevm.userDecryptEbool(await vaultHeist.hasUsedSmoke(matchId, bob.address), vaultHeistAddress, bob),
      ).to.equal(true);
    });
  });

  describe("Solo Mode (vsShadowBot) via Delegated Session Key", function () {
    it("records both human and Shadow Bot encrypted moves in one sessionKey tx and auto-resolves turn", async function () {
      await (await vaultHeist.connect(alice).createMatch(true, sessionAlice.address)).wait();

      const tx = await submitEncryptedMove(1n, alice, sessionAlice, 3, 60, 1);

      await expect(tx)
        .to.emit(vaultHeist, "MoveSubmitted")
        .withArgs(1n, 1, alice.address)
        .and.to.emit(vaultHeist, "MoveSubmitted")
        .withArgs(1n, 1, SHADOW_BOT_ADDRESS)
        .and.to.emit(vaultHeist, "TurnResolved")
        .withArgs(1n, 1);

      expect(await vaultHeist.hasSubmitted(1n, 1, alice.address)).to.equal(true);
      expect(await vaultHeist.hasSubmitted(1n, 1, SHADOW_BOT_ADDRESS)).to.equal(true);

      // Turn auto-advanced to Turn 2
      const matchData = await vaultHeist.getMatch(1n);
      expect(matchData.currentTurn).to.equal(2);
      expect(matchData.status).to.equal(1n); // Active

      // Human move decrypted accurately by Alice
      const aliceMove = await vaultHeist.getTurnMove(1n, 1, alice.address);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint8, aliceMove.targetVault, vaultHeistAddress, alice),
      ).to.equal(3n);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint16, aliceMove.validBid, vaultHeistAddress, alice),
      ).to.equal(60n);
      expect(await fhevm.userDecryptEbool(aliceMove.validSmoke, vaultHeistAddress, alice)).to.equal(true);

      // Shadow Bot move handles are populated and kept strictly confidential from Alice
      const botMove = await vaultHeist.getTurnMove(1n, 1, SHADOW_BOT_ADDRESS);
      expect(botMove.targetVault).to.not.equal(ethers.ZeroHash);
      expect(botMove.validBid).to.not.equal(ethers.ZeroHash);
      expect(botMove.validSmoke).to.not.equal(ethers.ZeroHash);

      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint8, botMove.targetVault, vaultHeistAddress, alice),
      );
      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint16, botMove.validBid, vaultHeistAddress, alice),
      );
      await expectDecryptToFail(() => fhevm.userDecryptEbool(botMove.validSmoke, vaultHeistAddress, alice));
    });

    it("advances through all 5 turns and marks match Finished on Turn 5", async function () {
      await (await vaultHeist.connect(alice).createMatch(true, sessionAlice.address)).wait();

      for (let turn = 1; turn <= 5; turn++) {
        await (await submitEncryptedMove(1n, alice, sessionAlice, 2, 10, 0)).wait();
      }

      const finalMatch = await vaultHeist.getMatch(1n);
      expect(finalMatch.status).to.equal(2n); // MatchStatus.Finished
      expect(finalMatch.currentTurn).to.equal(5);

      await expect(submitEncryptedMove(1n, alice, sessionAlice, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotActive")
        .withArgs(1n, 2);
    });
  });

  describe("Authorization, Duplicate Prevention & Rival Confidentiality", function () {
    it("enforces match status, participant, session authorization, and duplicate move guards", async function () {
      await (await vaultHeist.connect(alice).createMatch(false, sessionAlice.address)).wait();

      // Cannot submit while match is Waiting
      await expect(submitEncryptedMove(1n, alice, alice, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotActive")
        .withArgs(1n, 0);

      await (await vaultHeist.connect(bob).joinMatch(1n, sessionBob.address)).wait();
      await (await vaultHeist.connect(alice).startMultiplayerMatch(1n)).wait();

      // Non-participant player reverts
      await expect(submitEncryptedMove(1n, eve, eve, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "NotMatchPlayer")
        .withArgs(1n, eve.address);

      // Unauthorized caller submitting on behalf of Alice reverts
      await expect(submitEncryptedMove(1n, alice, bob, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "UnauthorizedCaller")
        .withArgs(1n, bob.address);

      // Bob's session key cannot submit on behalf of Alice
      await expect(submitEncryptedMove(1n, alice, sessionBob, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "UnauthorizedCaller")
        .withArgs(1n, sessionBob.address);

      // Alice submits Turn 1 move
      await (await submitEncryptedMove(1n, alice, sessionAlice, 2, 40, 1)).wait();

      // Duplicate submission in the same turn reverts (via wallet or sessionKey)
      await expect(submitEncryptedMove(1n, alice, alice, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "MoveAlreadySubmitted")
        .withArgs(1n, 1, alice.address);
      await expect(submitEncryptedMove(1n, alice, sessionAlice, 1, 10, 0))
        .to.be.revertedWithCustomError(vaultHeist, "MoveAlreadySubmitted")
        .withArgs(1n, 1, alice.address);

      // Rival Bob cannot decrypt Alice's move or Smoke Bomb status
      const aliceMove = await vaultHeist.getTurnMove(1n, 1, alice.address);
      const aliceSmokeFlag = await vaultHeist.hasUsedSmoke(1n, alice.address);

      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint8, aliceMove.targetVault, vaultHeistAddress, bob),
      );
      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint16, aliceMove.validBid, vaultHeistAddress, bob),
      );
      await expectDecryptToFail(() => fhevm.userDecryptEbool(aliceMove.validSmoke, vaultHeistAddress, bob));
      await expectDecryptToFail(() => fhevm.userDecryptEbool(aliceSmokeFlag, vaultHeistAddress, bob));
    });
  });

  describe("Branchless Homomorphic Vault Resolution & Selective Public Reveals", function () {
    it("allows solo 0-Energy infiltration to win 100% of vault loot and deduct 0 Energy", async function () {
      const matchId = await createActiveMultiplayerMatch();
      const turn1Vaults = await vaultHeist.getTurnVaults(matchId, 1);

      // Alice infiltrates Vault 1 uncontested with 0 Energy; Bob infiltrates Mystery Vault 3 uncontested with 0 Energy
      await (await submitEncryptedMove(matchId, alice, sessionAlice, 1, 0, 0)).wait();
      await expect(submitEncryptedMove(matchId, bob, sessionBob, 3, 0, 0))
        .to.emit(vaultHeist, "TurnResolved")
        .withArgs(matchId, 1);

      // Selective public reveals for Turn 1
      const summary = await vaultHeist.getTurnPublicSummary(matchId, 1);
      const winnerV1 = await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[0]);
      const winnerV2 = await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[1]);
      const winnerV3 = await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[2]);
      const revealedMystery = await fhevm.publicDecryptEuint(FhevmType.euint16, summary.mysteryLoot);

      expect(winnerV1).to.equal(1n); // Alice (1-based index 1)
      expect(winnerV2).to.equal(0n); // Unvisited
      expect(winnerV3).to.equal(2n); // Bob (1-based index 2)
      expect(revealedMystery).to.be.gte(20n).and.lte(109n);

      const aliceBal = await decryptPlayerBalances(matchId, alice);
      const bobBal = await decryptPlayerBalances(matchId, bob);

      expect(aliceBal.loot).to.equal(turn1Vaults.publicVaults[0]);
      expect(aliceBal.energy).to.equal(100n);
      expect(bobBal.loot).to.equal(revealedMystery);
      expect(bobBal.energy).to.equal(100n);
    });

    it("resolves contested vault (Alice 40 vs Bob 20): winner pays full, loser pays half, private state stays hidden", async function () {
      const matchId = await createActiveMultiplayerMatch();
      const turn1Vaults = await vaultHeist.getTurnVaults(matchId, 1);

      await (await submitEncryptedMove(matchId, alice, sessionAlice, 2, 40, 0)).wait();
      await (await submitEncryptedMove(matchId, bob, sessionBob, 2, 20, 0)).wait();

      const summary = await vaultHeist.getTurnPublicSummary(matchId, 1);
      expect(await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[0])).to.equal(0n);
      expect(await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[1])).to.equal(1n);
      expect(await fhevm.publicDecryptEuint(FhevmType.euint8, summary.vaultWinnerCodes[2])).to.equal(0n);

      const aliceBal = await decryptPlayerBalances(matchId, alice);
      const bobBal = await decryptPlayerBalances(matchId, bob);

      expect(aliceBal.loot).to.equal(turn1Vaults.publicVaults[1]);
      expect(aliceBal.energy).to.equal(60n); // 100 - 40
      expect(bobBal.loot).to.equal(0n);
      expect(bobBal.energy).to.equal(90n); // 100 - (20 >> 1)

      // CRITICAL SECURITY INVARIANT: Bob's bid and updated Energy are NOT publicly decryptable and NOT readable by Alice
      const bobMove = await vaultHeist.getTurnMove(matchId, 1, bob.address);
      await expectDecryptToFail(() => fhevm.publicDecryptEuint(FhevmType.euint16, bobMove.validBid));
      await expectDecryptToFail(() => fhevm.publicDecryptEuint(FhevmType.euint16, bobBal.state.encryptedEnergy));
      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint16, bobMove.validBid, vaultHeistAddress, alice),
      );
      await expectDecryptToFail(() =>
        fhevm.userDecryptEuint(FhevmType.euint16, bobBal.state.encryptedEnergy, vaultHeistAddress, alice),
      );
    });

    it("resolves contested tie (Alice 30 vs Bob 30, no smoke): winnerCode = 0, no loot, both lose half bid (15)", async function () {
      const matchId = await createActiveMultiplayerMatch();

      await (await submitEncryptedMove(matchId, alice, alice, 2, 30, 0)).wait();
      await (await submitEncryptedMove(matchId, bob, bob, 2, 30, 0)).wait();

      const winnerV2 = await fhevm.publicDecryptEuint(
        FhevmType.euint8,
        await vaultHeist.turnVaultWinnerCode(matchId, 1, 2),
      );
      expect(winnerV2).to.equal(0n);

      const aliceBal = await decryptPlayerBalances(matchId, alice);
      const bobBal = await decryptPlayerBalances(matchId, bob);

      expect(aliceBal.loot).to.equal(0n);
      expect(bobBal.loot).to.equal(0n);
      expect(aliceBal.energy).to.equal(85n); // 100 - (30 >> 1)
      expect(bobBal.energy).to.equal(85n); // 100 - (30 >> 1)
    });

    it("cancels contested vault on Smoke Bomb (Alice 50 vs Bob 10 + Smoke): winnerCode = 99, 0 loot, 0 Energy lost", async function () {
      const matchId = await createActiveMultiplayerMatch();

      await (await submitEncryptedMove(matchId, alice, sessionAlice, 2, 50, 0)).wait();
      await (await submitEncryptedMove(matchId, bob, sessionBob, 2, 10, 1)).wait();

      const winnerV2 = await fhevm.publicDecryptEuint(
        FhevmType.euint8,
        await vaultHeist.turnVaultWinnerCode(matchId, 1, 2),
      );
      expect(winnerV2).to.equal(99n);

      const aliceBal = await decryptPlayerBalances(matchId, alice);
      const bobBal = await decryptPlayerBalances(matchId, bob);

      expect(aliceBal.loot).to.equal(0n);
      expect(bobBal.loot).to.equal(0n);
      expect(aliceBal.energy).to.equal(100n);
      expect(bobBal.energy).to.equal(100n);
    });
  });

  describe("Timeout Recovery, 5-Turn Settlement & ERC-7984 cLOOT Payouts", function () {
    it("supports forceResolveExpiredTurn, finalizes after 5 turns, publicly reveals finalScores, and mints matching cLOOT", async function () {
      const matchId = await createActiveMultiplayerMatch();

      // Cannot force-resolve before turnDeadline
      await expect(vaultHeist.connect(eve).forceResolveExpiredTurn(matchId)).to.be.revertedWithCustomError(
        vaultHeist,
        "TurnNotExpired",
      );

      // Turn 1: Alice submits Vault 2 (bid 20), Bob stalls past deadline -> Eve force-resolves!
      // Bob gets default move (Vault 1, bid 0, smoke false), so Alice wins Vault 2 solo and Bob wins Vault 1 solo.
      const t1Vaults = await vaultHeist.getTurnVaults(matchId, 1);
      await (await submitEncryptedMove(matchId, alice, sessionAlice, 2, 20, 0)).wait();

      await time.increase(121);
      await expect(vaultHeist.connect(eve).forceResolveExpiredTurn(matchId))
        .to.emit(vaultHeist, "TurnForceResolved")
        .withArgs(matchId, 1, eve.address)
        .and.to.emit(vaultHeist, "TurnResolved")
        .withArgs(matchId, 1);

      expect((await vaultHeist.getMatch(matchId)).currentTurn).to.equal(2);
      const t1Summary = await vaultHeist.getTurnPublicSummary(matchId, 1);
      expect(await fhevm.publicDecryptEuint(FhevmType.euint8, t1Summary.vaultWinnerCodes[0])).to.equal(2n); // Bob default vault 1
      expect(await fhevm.publicDecryptEuint(FhevmType.euint8, t1Summary.vaultWinnerCodes[1])).to.equal(1n); // Alice vault 2

      let expectedAliceLoot = t1Vaults.publicVaults[1];
      let expectedAliceEnergy = 80n;
      let expectedBobLoot = t1Vaults.publicVaults[0];
      let expectedBobEnergy = 100n;

      // Turns 2..5: Alice targets Vault 1 (bid 10), Bob targets Vault 2 (bid 15) uncontested
      for (let turn = 2; turn <= 5; turn++) {
        const tv = await vaultHeist.getTurnVaults(matchId, turn);
        await (await submitEncryptedMove(matchId, alice, sessionAlice, 1, 10, 0)).wait();

        const tx = submitEncryptedMove(matchId, bob, sessionBob, 2, 15, 0);
        if (turn === 5) {
          await expect(tx)
            .to.emit(vaultHeist, "TurnResolved")
            .withArgs(matchId, 5)
            .and.to.emit(vaultHeist, "MatchFinalized")
            .withArgs(matchId);
        } else {
          await (await tx).wait();
        }

        expectedAliceLoot += tv.publicVaults[0];
        expectedAliceEnergy -= 10n;
        expectedBobLoot += tv.publicVaults[1];
        expectedBobEnergy -= 15n;
      }

      const finalMatch = await vaultHeist.getMatch(matchId);
      expect(finalMatch.status).to.equal(2n); // Finished

      const expectedAliceScore = expectedAliceLoot + expectedAliceEnergy;
      const expectedBobScore = expectedBobLoot + expectedBobEnergy;

      // Publicly decrypt finalScores via getFinalScores
      const [players, scores] = await vaultHeist.getFinalScores(matchId);
      expect(players).to.deep.equal([alice.address, bob.address]);

      const publicAliceScore = await fhevm.publicDecryptEuint(FhevmType.euint32, scores[0]);
      const publicBobScore = await fhevm.publicDecryptEuint(FhevmType.euint32, scores[1]);

      expect(publicAliceScore).to.equal(expectedAliceScore);
      expect(publicBobScore).to.equal(expectedBobScore);

      // Verify matching confidential ERC-7984 cLOOT balances minted to Alice and Bob
      const aliceTokenBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        await lootToken.confidentialBalanceOf(alice.address),
        lootTokenAddress,
        alice,
      );
      const bobTokenBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        await lootToken.confidentialBalanceOf(bob.address),
        lootTokenAddress,
        bob,
      );

      expect(aliceTokenBalance).to.equal(expectedAliceScore);
      expect(bobTokenBalance).to.equal(expectedBobScore);

      // Cannot force-resolve after match is Finished
      await time.increase(200);
      await expect(vaultHeist.connect(eve).forceResolveExpiredTurn(matchId))
        .to.be.revertedWithCustomError(vaultHeist, "MatchNotActive")
        .withArgs(matchId, 2);
    });

    it("mints confidential cLOOT only to the human player after a 5-turn solo Shadow Bot match", async function () {
      await (await vaultHeist.connect(alice).createMatch(true, sessionAlice.address)).wait();

      for (let turn = 1; turn <= 5; turn++) {
        await (await submitEncryptedMove(1n, alice, sessionAlice, 1, 10, 0)).wait();
      }

      const [players, scores] = await vaultHeist.getFinalScores(1n);
      expect(players).to.deep.equal([alice.address, SHADOW_BOT_ADDRESS]);

      const aliceFinalScore = await fhevm.publicDecryptEuint(FhevmType.euint32, scores[0]);
      const botFinalScore = await fhevm.publicDecryptEuint(FhevmType.euint32, scores[1]);
      expect(aliceFinalScore).to.be.gt(0n);
      expect(botFinalScore).to.be.gt(0n);

      const aliceTokenBalance = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        await lootToken.confidentialBalanceOf(alice.address),
        lootTokenAddress,
        alice,
      );
      expect(aliceTokenBalance).to.equal(aliceFinalScore);
      expect(await lootToken.confidentialBalanceOf(SHADOW_BOT_ADDRESS)).to.equal(ethers.ZeroHash);
    });
  });
});
