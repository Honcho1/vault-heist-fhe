# Vault Heist — Confidential FHE Tactical Bidding Game

> **Zama Developer Program / Season 5 Submission**  
> Built on **Zama fhEVM** (`@fhevm/solidity` + `@zama-fhe/relayer-sdk`) and **OpenZeppelin Confidential Contracts** (`ERC7984`).

Vault Heist is a simultaneous blind-bidding strategy game for **1–4 players** (including an instant **Solo vs. On-Chain FHE Shadow Bot** mode). Across **5 turns**, operatives allocate a secret **100 Encrypted Energy** reserve across **3 vaults**—two public Schelling focal-point vaults and one **on-chain FHE-encrypted Mystery Vault**—while wielding a one-time **Scanner** gadget and a one-time **Smoke Bomb** bluff.

Unlike commit-reveal games, **bids, targets, Smoke Bomb usage, and remaining Energy stay encrypted across all 5 turns**—never revealed mid-match to rivals, observers, or mempool sniffers.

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

### Why Commit-Reveal Cannot Replicate Vault Heist

1. **Persistent Hidden Energy Clamping (`FHE.min` & `FHE.sub`)**: Classic commit-reveal must unseal bids and balances in cleartext to verify a player can afford their bid—leaking remaining Energy after Turn 1. fhEVM clamps overbids and updates Energy across all 5 turns homomorphically.
2. **Selective Private Scanner Re-Encryption (`FHE.allow`)**: Commit-reveal cannot let a single player decrypt an on-chain `FHE.randEuint8()` Mystery Vault privately without leaking it to everyone or trusting an off-chain backend. fhEVM grants per-address KMS/relayer re-encryption.
3. **Oblivious Contested Resolution & Hidden Smoke Bombs (`FHE.select`)**: Commit-reveal unseals losing bids, losing targets, and gadget usage during reveal. fhEVM resolves ties, half-energy penalties (`FHE.shr`), and `Code 99` Smoke cancellations while revealing *only* the winning index.

### On-Chain Fairness, Gas Hygiene & UX

- **On-Chain Randomness**: Mystery Vault payouts (`20 + (FHE.randEuint8() % 90)`) and Solo Shadow Bot moves (`targetVault`, `bid`, `12.5%` Smoke threshold) are sampled inside the FHE coprocessor—tamper-proof against validators and players.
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

## 4. Quickstart (< 2 Minutes)

### Prerequisites
- Node.js `>= 20` and `npm`
- Sepolia ETH in a MetaMask / browser wallet for live testnet play (optional for local Hardhat FHEVM tests)

### 1. Install & Run Smart Contract Tests (30s)

```bash
npm install
npm run test:contracts
```

This compiles `VaultHeist.sol`, `HeistLootToken.sol`, and `HeistMath.sol` (`solc 0.8.27`, `evmVersion: "cancun"`) and executes the full `@fhevm/hardhat-plugin` mock FHEVM test suite (move clamping, Smoke Bomb `Code 99`, tie resolution, timeout recovery, Shadow Bot Solo flow, and ERC-7984 `cLOOT` minting).

### 2. Deploy Contracts to Sepolia

Configure `packages/contracts/.env` (copy from `packages/contracts/.env.example`):

```env
SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
PRIVATE_KEY=0xYOUR_DEPLOYER_PRIVATE_KEY
ETHERSCAN_API_KEY=OPTIONAL_FOR_VERIFY
```

Deploy to Sepolia:

```bash
npm run deploy:sepolia
```

The deployment script (`packages/contracts/deploy/01_deploy_heist.ts`) automatically:
1. Deploys `HeistLootToken` and `VaultHeist`.
2. Calls `HeistLootToken.setGameMinter(vaultHeistAddress)`.
3. Exports deployed Sepolia addresses and full `as const` ABIs directly into `packages/frontend/src/lib/contracts.ts`.

### 3. Launch the Frontend

Configure `packages/frontend/.env.local` (copy from `packages/frontend/.env.example`):

```env
NEXT_PUBLIC_CHAIN_ENV=sepolia
NEXT_PUBLIC_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=YOUR_WALLETCONNECT_ID
```

Start the dev server:

```bash
npm run dev:frontend
```

Open **`http://localhost:3000`** in your browser.

---

## 5. Testing Modes in Under 2 Minutes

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
