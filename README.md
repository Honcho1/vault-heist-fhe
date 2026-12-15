# Vault Heist — Confidential FHE Tactical Bidding Game

> **Zama Developer Program / Season 5 Submission** — Built on **Zama fhEVM** (`@fhevm/solidity` + `@zama-fhe/relayer-sdk`) and **OpenZeppelin Confidential Contracts** (`ERC7984`).
>
> **Ethereum Sepolia Deployment:** Both smart contracts are deployed and source-code verified on Etherscan — jump to [Verified Sepolia Deployment](#verified-sepolia-deployment).

Vault Heist is a simultaneous blind-bidding strategy game for **1–4 players** (including an instant **Solo vs. On-Chain FHE Shadow Bot** mode). Across **5 turns**, operatives allocate a secret **100 Encrypted Energy** reserve across **3 vaults**—two public Schelling focal-point vaults and one **on-chain FHE-encrypted Mystery Vault**—while wielding a one-time **Scanner** gadget and a one-time **Smoke Bomb** bluff.

Unlike commit-reveal games, **bids, targets, Smoke Bomb usage, and remaining Energy stay encrypted across all 5 turns**—never revealed mid-match to rivals, observers, or mempool sniffers.

> This project is not audited, endorsed or operated by Zama. Use at your own risk.

---

## Verified Sepolia Deployment

### Network & Deployment Status

- **Network:** Ethereum Sepolia Testnet
- **Chain ID:** `11155111`
- **Block Explorer:** [https://sepolia.etherscan.io/](https://sepolia.etherscan.io/)
- **Deployment Status:** Successfully deployed
- **Source Code Verification:** Both contracts successfully verified on Etherscan *(source-code verification confirms that published Solidity sources match deployed bytecode; it is not a security audit)*

### Deployed Contracts

| Contract | Address | Verified Source Code | Deployment Transaction | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **HeistLootToken** (`cLOOT`) | `0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9` | [Verified Source](https://sepolia.etherscan.io/address/0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9#code) | [`0xff6577...d509c0`](https://sepolia.etherscan.io/tx/0xff65774fc0483c95e1cd814106c20244d2a34b44c80d004187be1bde4dd509c0) | ERC-7984 confidential reward token (`cLOOT`) used by Vault Heist to mint encrypted match payouts. |
| **VaultHeist** | `0xE490B54f3B1747CB222d436f376b23816FBe54B3` | [Verified Source](https://sepolia.etherscan.io/address/0xE490B54f3B1747CB222d436f376b23816FBe54B3#code) | [`0x5e0422...9b9240`](https://sepolia.etherscan.io/tx/0x5e0422b656575b94fc128092a9670dfea4430243565b83b12c9850d5e69b9240) | Core FHE game contract managing solo/multiplayer match lobbies, session-key delegation, encrypted move validation & clamping, on-chain Shadow Bot moves, branchless vault resolution, selective public reveals, turn-timeout recovery, and end-of-match `cLOOT` minting. |

### Game Minter Authorization

- `VaultHeist` (`0xE490B54f3B1747CB222d436f376b23816FBe54B3`) is authorized as the sole `gameMinter` on `HeistLootToken` (`0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9`) via `setGameMinter`.
- **Authorization Transaction:** [`0x47d97e4f46e420ab64b818fecd3c0e8f44feec6a3518c284e51136a5ac12f296`](https://sepolia.etherscan.io/tx/0x47d97e4f46e420ab64b818fecd3c0e8f44feec6a3518c284e51136a5ac12f296)

### Current Milestone Status

- **Completed:**
  - Smart contract test suite verified locally (`npm run test:contracts` — all **33** Hardhat mock FHEVM unit and integration tests passing).
  - `HeistLootToken` and `VaultHeist` deployed to Ethereum Sepolia, `gameMinter` configured, and typed ABIs/addresses exported to `packages/frontend/src/lib/contracts.ts`.
  - Both deployed contracts source-code verified on Sepolia Etherscan.
- **Remaining:**
  - Hosted production frontend deployment (the Next.js frontend currently runs locally against the verified Sepolia contracts).
  - Live end-to-end interactive Sepolia gameplay validation through the frontend.

---

## 1. Game Overview & Rules

- **Match Modes**:
  - **Solo Tactical Heist (`vsShadowBot = true`)**: Launches immediately against `SHADOW_BOT_ADDRESS` (`0x...B071`), whose target vault, Energy bid, and Smoke Bomb decisions are generated homomorphically on-chain using `FHE.randEuint8()`.
  - **Multiplayer Table (`vsShadowBot = false`)**: Supports **2–4 human players** (auto-starts at 4 players, or creator starts at 2+).
- **5 Turns & 3 Vaults per Turn**:
  - **Vault 1 (Low Risk · Public)**: `30–49 Gold` (plaintext).
  - **Vault 2 (High Contention · Public)**: `50–75 Gold` (plaintext).
  - **Vault 3 (Mystery Vault · Encrypted)**: `20–109 Gold` generated on-chain via `FHE.randEuint8()`.
- **Encrypted Starting Reserve**: Every player begins Turn 1 with **`100` Encrypted Energy (`euint16`)** and **`0` Encrypted Loot (`euint32`)**.
- **Blind Bid & Energy Cost Rules (Evaluated Obliviously via `FHE.select`)**:
  - **Overbid Protection**: Any bid exceeding remaining encrypted Energy is silently clamped via `FHE.min(rawBid, currentEnergy)`—no revert, no balance leak.
  - **Uncontested Vault (1 visitor)**: Visitor wins 100% of the vault's Gold and pays their full bid (`0` Energy bids win for free!).
  - **Contested Vault (2+ visitors, unique highest bid)**: Highest bidder wins 100% of the Gold and pays their full bid; losing bidders lose **half** their bid (`bid >> 1`).
  - **Contested Tie (multiple visitors tied for highest bid)**: **No Gold awarded** (`winnerCode = 0`); tied and losing bidders lose half their bid (`bid >> 1`).
- **Tactical Gadgets (1x per Match)**:
  - **Deploy Scanner (`activateScanner`)**: Grants *only* the calling player private ACL decryption (`FHE.allow`) to the current turn's `mysteryVault` ciphertext. Rivals see the public `ScannerActivated` event—creating psychological mind games—without learning what Vault 3 holds.
  - **Arm Smoke Bomb (`useSmokeBomb`)**: Tracked privately in an encrypted `ebool` (`hasUsedSmoke`). If your chosen vault is contested, the heist is aborted (`winnerCode = 99`): **0 Gold won, 0 Energy lost** for everyone at that vault, without revealing *who* threw the Smoke Bomb.
- **Turn Liveness (`120s` Timeout)**: If a multiplayer opponent stalls past `turnDeadline`, anyone can call `forceResolveExpiredTurn(matchId)` to assign default moves (`Vault 1, 0 Energy, no Smoke`) and advance the match.
- **Endgame Settlement & ERC-7984 `cLOOT` Rewards**:
  - After Turn 5 resolves, `finalScore = encryptedLoot + encryptedEnergy` (`euint32`) is marked publicly decryptable (`FHE.makePubliclyDecryptable`) for the Final Leaderboard.
  - Simultaneously, `VaultHeist` upcasts each human player's score once to `euint64`, grants transient ACL via `FHE.allowTransient`, and mints matching **`cLOOT` (`HeistLootToken`, ERC-7984)** confidentially to each human participant.

---

## 2. Confidentiality Architecture

### Encrypted vs. Public State Matrix

| State / Field | On-Chain Type | Visibility & ACL Policy | Why This Matters |
| :--- | :--- | :--- | :--- |
| `encryptedEnergy` | `euint16` | `FHE.allowThis` + `FHE.allow(player)` | Rivals never know your remaining bid capacity across Turns 1–5. |
| `encryptedLoot` | `euint32` | `FHE.allowThis` + `FHE.allow(player)` | Mid-game standings stay private; prevents runaway-leader dogpiling. |
| `hasUsedSmoke` | `ebool` | `FHE.allowThis` + `FHE.allow(player)` | Rivals never know if you still hold your Smoke Bomb or who triggered `Code 99`. |
| `_turnMoves` (`targetVault`, `validBid`, `validSmoke`) | `euint8`, `euint16`, `ebool` | `FHE.allowThis` + `FHE.allow(player)` | **Never** made publicly decryptable—even after a turn resolves. |
| `mysteryVault` (Vault 3) | `euint16` | `FHE.allowThis` (+ `FHE.allow(scannerCaller)` on scan) | Only the Scanner user can decrypt Vault 3 early via `userDecrypt`. |
| `turnVaultWinnerCode` & `revealedMysteryLoot` | `euint8[3]`, `euint16` | `FHE.makePubliclyDecryptable` on turn end | Selective reveal via `publicDecrypt`: only winner index (`0`, `1..N`, `99`) and settled Vault 3 Gold are disclosed. |
| `finalScore` | `euint32` | `FHE.makePubliclyDecryptable` on Turn 5 | Publicly settles the Endgame Leaderboard without exposing turn-by-turn move history. |
| `cLOOT` Token Balance (`HeistLootToken`) | `euint64` (`ERC7984`) | Owner ACL via OpenZeppelin `ERC7984` | Match payout minted confidentially (`mintEncryptedReward`), decrypted privately by the holder. |
| Coordination & Public Game State (`Match`, `publicVaults`, `scannerUsed`, `hasSubmitted`, `sessionKeyOf`) | Plaintext (`uint*`, `bool`, `address`) | Public on-chain storage & events | Intentionally plaintext for lobby matchmaking, `120s` timeout liveness, focal-point Vaults 1 & 2, public `ScannerActivated` mind games, and session-key authorization. |

### Contract Interaction & Confidential ERC-7984 Settlement

Both deployed contracts inherit `ZamaEthereumConfig` to bind to Zama's Sepolia FHEVM coprocessor configuration:

1. **Immutable Token Link & Minter Guard:** `VaultHeist` stores `HeistLootToken` as an `immutable lootToken` constructor parameter. `HeistLootToken` inherits OpenZeppelin `ERC7984` and `Ownable2Step`, restricting reward minting via `onlyGameMinter` to the authorized `VaultHeist` address configured by `setGameMinter`.
2. **Homomorphic Turn Engine (`VaultHeist` + `HeistMath`):** Players submit encrypted `targetVault` (`externalEuint8`), `bidAmount` (`externalEuint16`), and `useSmokeBomb` (`externalEuint8`) inputs with a ZKPoK `inputProof`. `VaultHeist` validates and clamps inputs via `HeistMath` (`FHE.fromExternal`, `FHE.min`, `FHE.select`), generates Solo Shadow Bot moves on-chain with `FHE.randEuint8()`, resolves all three vaults branchlessly, updates `encryptedEnergy` and `encryptedLoot`, and marks only `turnVaultWinnerCode` and `revealedMysteryLoot` publicly decryptable.
3. **Cross-Contract Confidential Minting:** On Turn 5 finalization (`_finalizeMatch`), `VaultHeist` computes each player's `finalScore = encryptedLoot + encryptedEnergy` (`euint32`), marks it publicly decryptable for leaderboard settlement, upcasts each human player's score once to `euint64`, grants one-transaction ACL access via `FHE.allowTransient(reward64, address(lootToken))`, and calls `lootToken.mintEncryptedReward(player, reward64)`. `HeistLootToken` verifies both caller and token ACL permissions (`FHE.isAllowed`) before calling ERC-7984 `_mint`, keeping each holder's `cLOOT` balance encrypted under ERC-7984 ACL rules.

### Why Commit-Reveal Cannot Replicate Vault Heist

1. **Persistent Hidden Energy Clamping (`FHE.min` & `FHE.sub`)**: Classic commit-reveal must unseal bids and balances in cleartext to verify a player can afford their bid—leaking remaining Energy after Turn 1. fhEVM clamps overbids and updates Energy across all 5 turns homomorphically.
2. **Selective Private Scanner Re-Encryption (`FHE.allow`)**: Commit-reveal cannot let a single player decrypt an on-chain `FHE.randEuint8()` Mystery Vault privately without leaking it to everyone or trusting an off-chain backend. fhEVM grants per-address KMS/relayer re-encryption.
3. **Oblivious Contested Resolution & Hidden Smoke Bombs (`FHE.select`)**: Commit-reveal unseals losing bids, losing targets, and gadget usage during reveal. fhEVM resolves ties, half-energy penalties (`FHE.shr`), and `Code 99` Smoke cancellations while revealing *only* the winning index.

### On-Chain Fairness, Gas Hygiene & UX

- **On-Chain Randomness**: Mystery Vault payouts (`20 + (FHE.randEuint8() % 90)`) and Solo Shadow Bot moves (`targetVault`, `bid`, `12.5%` Smoke threshold) are sampled on-chain inside the FHE coprocessor via `FHE.randEuint8()`, keeping outcomes hidden until authorized decryption. Public Vaults 1 & 2 are deterministically seeded from on-chain match entropy (`block.prevrandao`, `block.timestamp`, `matchId`, `turn`, `playerCount`).
- **Minimal FHE Bit-Width Hierarchy**: Uses `ebool`, `euint8`, and `euint16` inside all per-vault resolution loops, hoisting `zero8`/`zero16` once per turn, upcasting to `euint32` once per player per turn, and touching `euint64` only once per human player at Turn 5 finalization.
- **Zero-Popup Gameplay UX**:
  - **Ephemeral Session Key (`sessionKeyOf`)**: A browser-local `localStorage` signer funded with `0.005 ETH` submits `activateScanner` and `submitMove` transactions directly with zero wallet popups (with automatic wallet fallback).
  - **Cached EIP-712 Decryption**: `useFheRelayer` caches the Zama Relayer EIP-712 `userDecrypt` session in `sessionStorage` so your private Energy, Loot, and scanned Mystery Vault update automatically after each turn.

---

## 3. Repository Structure

```text
vault-heist-fhe/
├── packages/
│   ├── contracts/
│   │   ├── contracts/
│   │   │   ├── VaultHeist.sol             # Core FHE game engine + Shadow Bot + session keys
│   │   │   ├── HeistLootToken.sol         # OpenZeppelin ERC-7984 confidential cLOOT token
│   │   │   └── libraries/HeistMath.sol    # Branchless FHE clamping, smoke, bot & resolution math
│   │   ├── deploy/01_deploy_heist.ts      # Deploys contracts, sets gameMinter, exports typed ABIs
│   │   ├── hardhat.config.ts              # Sepolia network, Etherscan V2 & FHEVM verify hooks
│   │   └── test/                          # Hardhat local mock FHEVM unit & integration tests
│   └── frontend/
│       └── src/
│           ├── app/page.tsx               # Command Lobby (Solo, Multiplayer, Open Lobbies)
│           ├── app/match/[id]/page.tsx    # Playable Match Arena, Turn Stepper & Endgame Podium
│           ├── components/                # VaultCard, EnergyMeter, ActionConsole, TurnRecapModal, CipherInspector, ...
│           ├── hooks/                     # useVaultHeist, useFheRelayer, useSessionSigner, useVaultLobbies
│           └── lib/                       # Auto-generated contracts.ts + wagmi.ts
└── README.md
```

---

## 4. Quickstart

### Prerequisites
- Node.js `>= 20` and `npm`
- Sepolia ETH in a MetaMask / browser wallet for interacting with the deployed Sepolia contracts (not required for running the local Hardhat FHEVM test suite)

### 1. Install & Run Smart Contract Tests

```bash
npm install
npm run test:contracts
```

This compiles `VaultHeist.sol`, `HeistLootToken.sol`, and `HeistMath.sol` (`solc 0.8.27`, `evmVersion: "cancun"`) and executes the `@fhevm/hardhat-plugin` mock FHEVM test suite (**33 passing tests** covering move clamping, Smoke Bomb `Code 99`, tie resolution, timeout recovery, Shadow Bot Solo flow, and ERC-7984 `cLOOT` minting).

### 2. Launch the Frontend Locally (Uses Verified Sepolia Contracts)

> **No Redeployment Needed:** The verified Ethereum Sepolia contract addresses and typed ABIs are already exported in `packages/frontend/src/lib/contracts.ts`. Judges and reviewers do not need to redeploy contracts to inspect or connect to the existing Sepolia deployment.

Configure `packages/frontend/.env.local` (copy from `packages/frontend/.env.example`):

```env
NEXT_PUBLIC_CHAIN_ENV=sepolia
NEXT_PUBLIC_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=YOUR_WALLETCONNECT_ID
# Optional overrides (default to verified Sepolia addresses in src/lib/contracts.ts)
NEXT_PUBLIC_VAULT_HEIST_ADDRESS=
NEXT_PUBLIC_HEIST_LOOT_TOKEN_ADDRESS=
```

Start the local Next.js development server:

```bash
npm run dev:frontend
```

Open **`http://localhost:3000`** in your browser.

---

## 5. Deployment & Verification Reproducibility

All contract environment variables are loaded explicitly from `packages/contracts/.env` by `packages/contracts/hardhat.config.ts` (`dotenv.config({ path: path.resolve(__dirname, ".env") })`). Copy `packages/contracts/.env.example` to `packages/contracts/.env` and populate only the variables needed for your task (never commit `.env` or real secrets):

| Variable | Required For | Description |
| :--- | :--- | :--- |
| `SEPOLIA_RPC_URL` | Deploy / Verify | Ethereum Sepolia JSON-RPC URL (defaults to `https://ethereum-sepolia-rpc.publicnode.com`). |
| `PRIVATE_KEY` | Fresh Deployment Only | Deployer wallet private key used to sign Sepolia deployment and `setGameMinter` transactions. Not required to verify existing contracts. |
| `ETHERSCAN_API_KEY` | Verification | Etherscan V2 API key used by `@nomicfoundation/hardhat-verify` (trimmed automatically in `hardhat.config.ts`). |

### Verifying the Existing Deployed Contracts (No Redeployment)

`packages/contracts/hardhat.config.ts` includes two verification compatibility fixes for Sepolia FHEVM deployments:

- **Etherscan V2 API Configuration:** Sets `etherscan.apiKey` to a single API key string, configures a `sepolia` (`chainId: 11155111`) `customChains` entry targeting `https://api.etherscan.io/v2/api` and `https://sepolia.etherscan.io`, and disables Sourcify (`sourcify.enabled = false`).
- **Automatic Target-Network Compilation for FHEVM:** `@fhevm/hardhat-plugin` generates different `fhevmTemp/@fhevm/solidity/config/ZamaConfig.sol` sources for the local `hardhat` mock network vs. live networks (`sepolia`), altering `ZamaEthereumConfig` constructor creation bytecode. `hardhat.config.ts` wraps the `verify` task and `verify:verify` subtask to automatically run `TASK_COMPILE` under the target network before remote verification, synchronizing `ZamaConfig.sol` and `artifacts/build-info`.

To reproduce Etherscan verification against the already-deployed Sepolia contracts, run from `packages/contracts`:

```bash
cd packages/contracts
npx hardhat verify --network sepolia 0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9 0xC5f23181d01d879D036d9343eC044Fd3d7f04053
npx hardhat verify --network sepolia 0xE490B54f3B1747CB222d436f376b23816FBe54B3 0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9
```

- The first command verifies `HeistLootToken` with its constructor `initialOwner` argument (`0xC5f23181d01d879D036d9343eC044Fd3d7f04053`).
- The second command verifies `VaultHeist` with its constructor `lootTokenAddress` argument (`0x697eB5F91185da8d6c2EA47e3e775E5C5D9068d9`).

### Reproducing a Fresh Sepolia Deployment (Optional)

> Only run this if you intend to deploy a brand-new set of contracts from your own wallet. It is **not** needed to inspect, verify, or interact with the existing verified Sepolia deployment.

From the repository root (with `SEPOLIA_RPC_URL` and `PRIVATE_KEY` set in `packages/contracts/.env`):

```bash
npm run deploy:sepolia
```

The deployment script (`packages/contracts/deploy/01_deploy_heist.ts`) executes with native Ethers v6 `ContractFactory` transactions (preserving idempotent reuse and `hardhat-deploy` metadata in `packages/contracts/deployments/sepolia/`) and automatically:

1. Deploys `HeistLootToken(deployer)` and `VaultHeist(heistLootTokenAddress)` (waiting for 2 confirmations on Sepolia).
2. Authorizes `VaultHeist` as the sole `gameMinter` via `HeistLootToken.setGameMinter(vaultHeistAddress)`.
3. Exports the deployed contract addresses, `CHAIN_ID`, and full `as const` typed ABIs directly to `packages/frontend/src/lib/contracts.ts`.
4. Prints the corresponding `npx hardhat verify --network sepolia ...` commands for the newly deployed addresses.

---

## 6. Local Frontend Walkthrough

The walkthrough below describes how to exercise the Solo, Multiplayer, and Judge Inspector flows locally at `http://localhost:3000` against the verified Sepolia contracts *(note: production frontend hosting and live end-to-end Sepolia frontend gameplay validation are not yet marked complete)*.

### Mode A: Solo Tactical Heist (vs. On-Chain Shadow Bot)
1. Connect your wallet on Sepolia at `http://localhost:3000`.
2. Click **"Play Instant Solo Heist (vs. Onchain Shadow Bot)"** (if Zero-Popup Mode is on, confirm the 1-time `0.005 ETH` ephemeral session key top-up + match creation).
3. Enter the match arena (`/match/<id>`).
4. Click **"Unlock Private HUD"** once to authorize EIP-712 `userDecrypt` in `sessionStorage` (`100 / 100 ⚡`, `0 Gold`).
5. *(Optional)* Click **"Deploy Scanner (1x Match)"** on **Vault 03** to privately decrypt its `FHE.randEuint8` Gold bounty (`PRIVATE INTEL: XX GOLD`).
6. Select a Vault (`1`, `2`, or `3`), drag the Energy Bid slider, optionally arm your **Smoke Bomb**, and click **"Lock Encrypted Heist Plan"**.
7. Watch live FHE telemetry (`1. Generating Zero-Knowledge Input Proof` → `2. Executing FHE.gt & FHE.select on Sepolia` → `3. Revealing Vault Winners`) and the animated **Turn Recap Modal**.
8. Complete Turn 5 to view the **`publicDecrypt` Endgame Leaderboard** and your newly minted **`cLOOT` (ERC-7984)** confidential token balance!

### Mode B: 2-Browser Multiplayer on Sepolia
1. Open **Browser 1** (Wallet A) and **Browser 2** (Wallet B, e.g., an Incognito profile) on `http://localhost:3000`.
2. In Browser 1, click **"Create Multiplayer Lobby (2–4 Players)"** and enter the match page (or copy the `/match/<id>` URL).
3. In Browser 2, join the open lobby from the lobby list or directly via the shared `/match/<id>` link.
4. In Browser 1, click **"Start Multiplayer Heist"**.
5. Lock moves from both browsers simultaneously—neither browser can inspect the other's target, bid, Smoke Bomb, or remaining Energy.

### Judge Mode: Cipher Inspector Drawer
- Click **"Judge Mode · Cipher Inspector"** in the top bar of any match page to open the `"Sepolia Explorer vs. Zama fhEVM Inspector"` drawer.
- Inspect raw `bytes32` ciphertext handles read live from `VaultHeist` and `HeistLootToken` alongside the 3-point cryptographic comparison against commit-reveal designs.
