# Vault Heist — Strict 2026 Zama FHEVM Architectural Rules

These rules are non-negotiable for all smart contracts, tests, deployment scripts, and frontend integration in this repository.

## 1. Forbidden Legacy APIs
- **NEVER** import or use legacy `fhevm/lib/TFHE.sol` or `TFHE.*`.
- **NEVER** import or use legacy `fhevmjs` in tests, scripts, or frontend code.
- **NEVER** use deprecated gateway/oracle callback patterns (`Gateway.requestDecryption`, `Oracle`, etc.) when FHEVM self-relaying / `makePubliclyDecryptable` + `@zama-fhe/relayer-sdk` applies.

## 2. Solidity & Compiler Configuration
- **ALWAYS** use Solidity `^0.8.27` (or `^0.8.24` minimum compatible with `@fhevm/solidity`).
- **ALWAYS** compile with `evmVersion: "cancun"` and optimizer enabled in `hardhat.config.ts`.

## 3. Mandatory FHEVM Imports & Network Config
- **ALWAYS** import FHE primitives and types from `@fhevm/solidity`:
  ```solidity
  import {
      FHE,
      ebool,
      euint8,
      euint16,
      euint32,
      euint64,
      externalEuint8,
      externalEuint16,
      externalEuint64
  } from "@fhevm/solidity/lib/FHE.sol";
  import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
  ```
- **ALWAYS** inherit `ZamaEthereumConfig` on FHE-enabled contracts (so local mock FHEVM and Sepolia coprocessor addresses are configured automatically).

## 4. Client Encrypted Inputs
- **ALWAYS** accept client inputs using `externalEuint*` handles paired with `bytes calldata inputProof`.
- **ALWAYS** convert external encrypted inputs inside the contract via:
  ```solidity
  FHE.fromExternal(externalHandle, inputProof)
  ```

## 5. ACL & Ciphertext Permissions Discipline
- After creating or mutating **ANY** encrypted state variable, **ALWAYS** call:
  - `FHE.allowThis(cipher)` so the contract retains permission to compute on and read the ciphertext in future transactions.
  - `FHE.allow(cipher, userAddr)` whenever a specific player needs private user decryption access.
- Never assume permissions carry over to newly produced ciphertexts from FHE operations (`FHE.add`, `FHE.sub`, `FHE.select`, etc.)—every new ciphertext handle has a fresh ACL.

## 6. Public Reveals
- For public reveals (e.g., end-of-round bluff resolution, revealed cards, public outcomes), **ALWAYS** mark the ciphertext on-chain via:
  ```solidity
  FHE.makePubliclyDecryptable(cipher);
  ```
- Decrypt publicly revealed ciphertexts off-chain using `@zama-fhe/relayer-sdk` (`publicDecrypt`).

## 7. Confidential Tokens
- For confidential tokens, chips, or balances, **ALWAYS** use `@openzeppelin/confidential-contracts` (`ERC7984`):
  ```solidity
  import { ERC7984 } from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
  import { IERC7984 } from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
  ```

## 8. Gas Optimization & Control-Flow Hygiene
- Keep FHE bit-widths minimal (`euint8`, `euint16`, `euint32`) to minimize FHE gas and latency; reserve `euint64` for token balances/transfers (`ERC7984`).
- **NEVER** branch (`if`, `require`, `ternary` on `ebool`) directly on encrypted booleans. **ALWAYS** use `FHE.select(condition, ifTrue, ifFalse)` multiplexers to evaluate both branches obliviously.

## 9. Tooling & Security
- Use `@fhevm/hardhat-plugin` local mock FHEVM for fast unit tests and Sepolia for live testnet verification.
- **NEVER** commit `.env`, mnemonics, or private keys.
