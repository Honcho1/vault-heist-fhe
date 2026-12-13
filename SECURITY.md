# Vault Heist — Security & Pre-Production Deployment Guide

> **Audit Disclaimer:** Vault Heist has undergone internal pre-production security hardening and dependency reachability review, **not** a formal third-party smart-contract or application security certification. No system is guaranteed secure; operate on **Ethereum Sepolia testnet** only with low-value test ETH.

---

## 1. Network Scope (Ethereum Sepolia Only)

- Production frontend builds (`NEXT_PUBLIC_CHAIN_ENV=sepolia`) expose **only Ethereum Sepolia (`11155111`)** in `SUPPORTED_CHAINS`. Hardhat (`31337`) is excluded unless `NEXT_PUBLIC_CHAIN_ENV` is explicitly set to `"hardhat"`, `"localhost"`, or `"local"`.
- Unsupported `NEXT_PUBLIC_CHAIN_ENV` values fail closed (`CHAIN_CONFIG_ERROR`) instead of falling back silently.
- Every wallet transaction (`sendTransactionAsync`, `writeContractAsync`, session-key writes, revocations, match creation/joining, and ETH sweeps) and EIP-712 FHE decryption authorization validates the wallet's actual connected `chainId`, re-validates after async encryption/simulation/funding waits, binds explicit `account` and `chainId`, and blocks execution with a **"Switch to Ethereum Sepolia"** banner if mismatched.

---

## 2. Ephemeral Session Wallet Security, Concurrency & Recovery

- **Purpose:** Zero-popup gameplay uses an ephemeral keypair generated via Web Crypto CSPRNG (`viem/accounts` `generatePrivateKey`). It is intended **strictly as a low-balance Sepolia gas wallet** (`0.005 ETH` default top-up).
- **On-Chain Scope (`VaultHeist.sol`):** Delegated session keys can call `activateScanner`, `submitMove`, and (for match creators) `startMultiplayerMatch`. They **cannot** transfer ERC-7984 `cLOOT` tokens, call `setSessionKey`, or decrypt private FHE ciphertexts (`FHE.allow` grants decryption strictly to the main wallet).
- **No On-Chain Expiration / Match Binding:** `VaultHeist.sessionKeyOf[player]` remains authorized across matches with **no on-chain expiry** until explicitly revoked or replaced. Disconnecting your main wallet does **not** revoke on-chain delegation.
- **Chain-Scoped Browser Storage (`v2`) & Migration:**
  - Ephemeral keys and mode flags are scoped by both chain ID and owning wallet (`vault-heist:session-pk:v2:<chainId>:<wallet>` and `vault-heist:session-mode:v2:<chainId>:<wallet>`), preventing cross-chain collisions (e.g., rotating on Hardhat `31337` cannot overwrite a funded Sepolia `11155111` key).
  - Pre-existing `v1` keys are non-destructively migrated to `v2` without overwriting existing `v2` entries and without deleting `v1` material so legacy balances across both Sepolia and Hardhat remain recoverable.
  - Key writes perform immediate read-back verification. If `localStorage` is unavailable or full (`QuotaExceededError`), initialization fails closed without exposing an unpersisted fundable session key, keeping standard main-wallet signing available.
  - **`localStorage` is NOT protected against cross-site scripting (XSS) or malicious browser extensions.** Clearing browser storage or transferring funds externally before sweeping may make funds unrecoverable.
- **Cross-Tab & Same-Tab Coordination:**
  - Mutations (`init`, `migrate`, `fund`, `write`, `authorize_match`, `sweep`, `rotate`, `journal`) are serialized per `(chainId, walletAddress)` via the **Web Locks API** (`navigator.locks`, using `{ ifAvailable: true }` for mutations and serialized `{ ifAvailable: false }` for initial generation) combined with a same-tab coordinator lock map and a source-aware pub/sub event bus (`emitSessionSync` with `sourceId` filtering + `storage` events).
  - If `navigator.locks` is unavailable (requires a modern browser and secure HTTPS/localhost context), **all** ephemeral session generation, migration, funding, authorization, writes, rotation, sweeping, and journal mutations fail closed and zero-popup mode is forced off; standard main-wallet gameplay (passing `zeroAddress`) and emergency main-wallet on-chain revocation remain available with zero unlocked storage writes.
- **Orphaned Revocation, Safe Sweep & Pending-Operation Recovery:**
  - **Revoke On-Chain** tracks `sessionKeyOf(player)` independently (`none` | `local_authorized` | `other_authorized` | `unknown`), allowing users to revoke an orphaned or different on-chain key even if local storage was cleared or unavailable. Revocation calls `setSessionKey(address(0))` from the main wallet, waits for confirmation, verifies `sessionKeyOf == 0x0` before re-checking active account context, and never deletes recoverable local key material.
  - **Sweep ETH** binds confirmation state explicitly to `(account, chainId, sessionAddress)`, resets confirmations across account/chain/session changes, uses explicit EIP-1559 (`maxFeePerGas` + `maxPriorityFeePerGas`) or legacy (`gasPrice`) fees without mixing incompatible fields, inspects recipient bytecode for contract wallets (20% gas buffer + bounded circular value/gas re-estimation, no silent `21_000` fallback), and waits for receipt confirmation.
  - **Pending-Operation Journal & Uncertainty Recovery (`vault-heist:session-journal:v2:*`):** Only explicit wallet rejections (`4001`/rejection message) remove pre-send entries; non-rejection send errors transition entries to `"unknown"`. Receipt listeners track Viem `onReplaced` events (updating replacement hashes live or clearing conclusively cancelled transactions), reconciliation distinguishes `pending` / `not_found` / `rpc_error` using operation-ID live merge to prevent lost updates, and uncertain entries require explicit identity-bound operator acknowledgment (**without** assuming cancellation or unlocking unsafe rotation).
  - **Safe Rotation** performs a pre-flight check on the retired-key archive (`vault-heist:session-retired:v2:*`, capacity limit `20` distinct keys) and **fails closed** (never evicting older keys and never overwriting corrupted JSON) if capacity or integrity fails. When clear, it verifies owning wallet/chain, captured epoch/stored key identity, confirmed on-chain revocation, post-revocation zero/dust balance re-check, equal `pending`/`latest` transaction nonces, zero unresolved journal operations, archival of the previous key, and read-back verification of the new key. Late ETH transfers arriving on retired keys remain discoverable and sweepable from the panel.

---

## 3. FHE Privacy, Decryption Cleanup & Signer Proof Binding

- EIP-712 `userDecrypt` keypairs/signatures are cached in `window.sessionStorage` (`vault-heist:fhe-decrypt-sig:v1:<chainId>:<wallet>`).
- Transient Wagmi `"connecting"` / `"reconnecting"` hydration during page reload preserves cached `sessionStorage` sessions while withholding decrypted plaintext until connection is verified as `"connected"`; mismatched keys are pruned on verification, and explicit disconnect, account/chain switches, or clicking **Lock HUD** clear `sessionStorage` and reset `privateHud` while preserving public scanner metadata in `localStorage`.
- `withCancellationAwareRetry` stops retrying immediately on manual **Lock HUD**, account/chain/match changes, `NetworkGuardError`, or user-rejected signatures. Background auto-decryption (`interactive: false`) never opens unsolicited EIP-712 signature prompts.
- `InFlightSignatureCoordinator` prevents stale settled EIP-712 signing promises from evicting newer cache entries or clobbering UI state.
- `submitMove` binds encrypted TFHE ZKPoK proofs to the exact signer (`expectedSignerAddress`) and aborts cleanly if a session-bound proof loses its session signer before broadcast rather than submitting a mismatched proof from the main wallet.

---

## 4. Contract Ownership & Trust Assumptions

- **`HeistLootToken` (`Ownable2Step`):** Owner (`0xC5f23181d01d879D036d9343eC044Fd3d7f04053`) can call `setGameMinter(address)` to update the authorized `cLOOT` minter. Acceptable for Sepolia testnet; before any mainnet deployment, transfer ownership to a multisig or renounce it.
- **`VaultHeist` Lobbies:** `createMatch` is permissionless; the lobby list displays the 20 most recent match IDs, while direct `/match/<id>` routes remain accessible for all valid positive `uint256` match IDs.
- **External Trust Dependencies:** Relies on Zama Sepolia FHEVM coprocessor/relayer (`https://relayer.testnet.zama.org`), Ethereum Sepolia RPC, and WalletConnect Cloud relay infrastructure.

---

## 5. Dependency Posture & Residual Advisories

- `@zama-fhe/relayer-sdk` is pinned to `0.4.1`.
- Root `package.json` `overrides` preserve RainbowKit/WalletConnect compatibility (`@rainbow-me/rainbowkit > cuer > qr: 0.5.5`) and patch:
  - `hardhat-deploy > axios: 0.36.0` and `axios-retry > axios: 1.22.0` (eliminates `axios@0.21.4` peer-hoisting vulnerability)
  - `next > postcss: 8.5.34` (patches build-time CSS processing)
  - `elliptic: 6.6.1` (eliminates the 3 Critical findings from `zksync-ethers` dev tooling)
- **Live Audit Counts (`npm audit --omit=dev`):**
  - Baseline `main` (`b625bd97c535fb3915c7b477ba3a4386fa7914cb`): **34 vulnerabilities** (`16` moderate, `18` high, `0` critical).
  - Hardened branch (`security/pre-production-hardening`): **31 vulnerabilities** (`15` moderate, `16` high, `0` critical) across root production audit and `packages/frontend` workspace production audit (reduction of `3` findings: `axios`, `postcss`, and `next` meta-finding).
- **Five Underlying Residual Production Packages Flagged by `npm audit --omit=dev`:**
  1. **`ws` (`8.18.0` in WalletConnect/Reown packages; `8.21.0` hoisted under `ethers@6.16.0` / `engine.io-client` — High/Moderate):** Note that `ws@7.5.14` (`@walletconnect/jsonrpc-ws-connection`, `dev: false`) and `ws@8.23.1` (`viem`, `@solana/rpc-subscriptions-channel-websocket`, `dev: false`) are also present in the lockfile outside the flagged `8.0.0 - 8.22.2` range. Browser code uses native `WebSocket`, and Next.js SSR configures `http()` transports without WebSocket servers; static inspection alone does not prove complete non-reachability across all transitive packages, so Tier B `ws` overrides remain deferred to avoid breaking wallet SDKs.
  2. **`decode-uri-component@0.2.2` (`query-string@7.1.3` — High/Moderate):** Overriding to `0.5.1` (ESM-only) breaks CommonJS `query-string@7.1.3` (`TypeError: decodeComponent is not a function`). Not observed in static `.next` bundle inspection.
  3. **`zod@3.22.4` (`@reown/appkit-wallet` — High):** Requires breaking upstream upgrade to Zod `4.6.6+`. Although `W3mFrameSchema.js` uses `z.string().email()` schemas, static inspection of `.next` indicates `@reown/appkit-wallet` / `W3mFrameSchema` is not bundled under RainbowKit's `getDefaultConfig` setup (while noting static bundle inspection is not conclusive proof of unreachability).
  4. **`css-what@6.2.2` (`@vanilla-extract/css` — Moderate):** CSS selector tooling associated with RainbowKit build-time styling; not observed in runtime `.next` bundles.
  5. **`uuid@8.3.2` / `uuid@9.0.1` (`@metamask/*` — Moderate):** Advisory (`GHSA-w5hq-g745-h8pq`) targets `v3`/`v5`/`v6` with user-provided `buf`; `@metamask/sdk` browser usage and `.next` output do not show `uuid/v3`/`v5`/`v6` invocation (note `@metamask/utils` `uuid.v4()` resides in its Node `fs.mjs` helper).
- **Dev-Only Advisories (`packages/contracts`):** `elliptic@6.6.1` (Low), `cookie@0.4.2`, `diff@7.0.0`, `glob`, `minimatch`, `serialize-javascript@6.0.2`, `tmp@0.0.33` are excluded from frontend builds and Vercel deployments.

---

## 6. RPC Polling & Batching Configuration

- Historical scanner recovery and live event polling (`pollVaultHeistEventsStep`) strictly cap every `eth_getLogs` query to `<= 10` inclusive blocks.
- Hidden browser tabs pause polling cleanly and trigger one single-flight catch-up poll when visible (`createVisibilityAwarePoller`), without interrupting pending `waitForTransactionReceipt` promises.
- Sepolia HTTP transport uses conservative batching (`SEPOLIA_HTTP_BATCH_CONFIG = { batchSize: 10, wait: 30 }`) for compatibility with fallback RPC limits and smaller blast radius on batch failures. Note that JSON-RPC HTTP batching reduces HTTP request count, **not** Alchemy Compute Unit (CU) consumption, because providers meter each method call inside a batch individually.

---

## 7. Operator Credential Rotation & Provider Restrictions (Action Required Before Public Launch)

1. **Rotate Previously Exposed Alchemy Key:** Revoke/delete any Alchemy API key previously used in local `.env.local` or `.env` files.
2. **Create Dedicated Production Sepolia Key:**
   - Network: **Ethereum Sepolia only** (disable Mainnet and all other chains).
   - **Allowlists:** Restrict **HTTP Referer / Origins** strictly to your production Vercel domain(s) (e.g., `https://<your-app>.vercel.app` and custom domain).
   - **Usage Caps:** Configure daily Compute Unit (CU) caps and spend/rate alerts.
3. **Restrict Reown / WalletConnect Cloud Project ID:**
   - In Reown Cloud, set **Allowed Domains** strictly to your production Vercel domain(s).
   - Ensure `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` is set in Vercel; production intentionally disables WalletConnect QR pairing (rather than silently using an all-zero ID) if unset.
4. **Separate Contract Secrets:** Never add `PRIVATE_KEY` or `ETHERSCAN_API_KEY` to Vercel environment variables.

---

## 8. HTTP Security Headers & Nonce-Based CSP Promotion Plan

- `packages/frontend/next.config.ts` preserves `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (required for `SharedArrayBuffer` and FHEVM WASM), disables `X-Powered-By`, and sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, and `Permissions-Policy`.
- **`Content-Security-Policy-Report-Only`** is retained during remediation so Preview validation can confirm compatibility without blocking runtime scripts/workers (`'wasm-unsafe-eval'`, `worker-src 'self' blob:`, and explicit RPC/Zama/WalletConnect origins).
- **Note:** `Content-Security-Policy-Report-Only` is an observation header and does **not** enforce or block XSS attacks.
- **3-Stage Enforcement Plan:**
  1. **Stage 1 (Hosted Vercel Preview Validation):** Deploy to Vercel Preview and test MetaMask, WalletConnect QR, Solo Heist, Scanner + reload recovery, Smoke Bomb, Turn Recap, Endgame Leaderboard, and `cLOOT` decryption with DevTools Console + Network open to confirm zero CSP violations and zero COEP resource-load blocks. (Inspect whether `https://rpc.walletconnect.org` or `https://secure-mobile.walletconnect.org` are requested during WalletConnect modal flows before expanding the allowlist.)
  2. **Stage 2 (Enforcing CSP Rollout):** Promote `Content-Security-Policy-Report-Only` -> enforcing `Content-Security-Policy` in `next.config.ts` while preserving `COOP: same-origin`, `COEP: require-corp`, `'wasm-unsafe-eval'`, and `worker-src 'self' blob:`.
  3. **Stage 3 (Post-Preview Nonce-Based `script-src` Hardening):** Add Next.js `middleware.ts` generating a per-request CSPRNG nonce (`script-src 'self' 'nonce-<n>' 'strict-dynamic' 'wasm-unsafe-eval'`), removing `'unsafe-inline'` from `script-src` to harden `localStorage`-resident session keys against XSS. Note that Next.js per-request nonce middleware converts statically prerendered HTML routes (such as `/`) to dynamic SSR responses with slightly higher TTFB, while static JS/CSS/WASM bundles remain CDN-cached.

---

## 9. Vercel Monorepo Deployment Configuration

- **Root Directory:** `packages/frontend`
- **Node.js Version:** `22.x` LTS (`.nvmrc` pinned to `22`; select `22.x` explicitly in Vercel Project Settings since Root Directory is `packages/frontend`)
- **Install Command:** `cd ../.. && npm ci` (configured in `packages/frontend/vercel.json` so root `package-lock.json` and root `overrides` — especially `qr@0.5.5` — are honored)
- **Build Command:** `npm run build`
- **Required Vercel Env Vars:**
  - `NEXT_PUBLIC_CHAIN_ENV=sepolia`
  - `NEXT_PUBLIC_SEPOLIA_RPC_URL=https://eth-sepolia.g.alchemy.com/v2/<NEW_RESTRICTED_KEY>`
  - `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=<REOWN_PROJECT_ID>`

---

## 10. Known Limitations & Post-Hackathon Priorities

1. Complete live Node.js 22 LTS (`>=22.18`) and Vercel Preview browser validation, then promote `Content-Security-Policy-Report-Only` -> enforcing `Content-Security-Policy` -> per-request nonce `middleware.ts`.
2. Add Playwright/React-component E2E coverage in CI alongside the existing Node production-orchestration suites.
3. Add a server-side `/api/rpc` proxy if private RPC credentials should be hidden completely from browser network traffic.
4. Upgrade `wagmi` / `@rainbow-me/rainbowkit` / `@reown/appkit` once upstream WalletConnect packages adopt `zod@4.6.6+` and `ws@8.23.0+`.
5. Upgrade `packages/contracts` toolchain (`hardhat` v3, `mocha` v12, remove `hardhat-deploy@0.14.1`) once `@fhevm/hardhat-plugin` supports Hardhat v3.
