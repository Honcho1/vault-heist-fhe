"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Check,
  Copy,
  ExternalLink,
  EyeOff,
  Lock,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type { Hex } from "viem";
import { sepolia } from "wagmi/chains";
import type { EvmAddress } from "@/lib/contracts";
import { isZeroHandle } from "@/hooks/useFheRelayer";
import {
  SHADOW_BOT_ADDRESS,
  type PlayerEncryptedState,
  type RawFinalScoreHandles,
  type RawResolvedTurnHandles,
  type TurnMoveHandles,
  type TurnVaultSnapshot,
} from "@/hooks/useVaultHeist";

export interface CipherInspectorProps {
  isOpen: boolean;
  onClose: () => void;
  chainId: number;
  matchId: bigint;
  currentTurn: number;
  vaultHeistAddress: EvmAddress;
  heistLootTokenAddress: EvmAddress;
  players: readonly EvmAddress[];
  currentTurnVaults: TurnVaultSnapshot | null;
  playerStatesByAddress: Record<string, PlayerEncryptedState>;
  currentTurnMovesByAddress: Record<string, TurnMoveHandles>;
  resolvedTurnsRaw: RawResolvedTurnHandles[];
  finalScoreHandles: RawFinalScoreHandles | null;
  cLootBalanceHandle: Hex | null;
}

function shortAddr(addr: string): string {
  if (addr.toLowerCase() === SHADOW_BOT_ADDRESS.toLowerCase()) {
    return "Shadow Bot";
  }
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function HandleRow({
  label,
  fheType,
  handle,
  aclScope,
}: {
  label: string;
  fheType: string;
  handle?: Hex | null;
  aclScope: string;
}) {
  const [copied, setCopied] = useState(false);
  const zero = !handle || isZeroHandle(handle);

  const handleCopy = async () => {
    if (!handle) return;
    try {
      await navigator.clipboard.writeText(handle);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div className="rounded-xl border border-slate-800 bg-obsidian-950/90 p-3 font-mono">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-slate-200">{label}</span>
          <span className="rounded border border-cipher-500/35 bg-cipher-500/10 px-1.5 py-0.5 text-[10px] text-cipher-400">
            {fheType}
          </span>
        </div>
        <span className="text-[10px] text-slate-400">{aclScope}</span>
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <code
          className={`truncate text-[11px] ${
            zero ? "text-slate-500" : "text-cipher-300"
          }`}
        >
          {handle ?? "0x0000000000000000000000000000000000000000000000000000000000000000"}
        </code>

        {!zero && handle && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-800 bg-obsidian-900 px-2 py-0.5 text-[10px] text-slate-300 hover:border-slate-700 hover:text-white"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-cipher-400" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>bytes32</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

export function CipherInspector({
  isOpen,
  onClose,
  chainId,
  matchId,
  currentTurn,
  vaultHeistAddress,
  heistLootTokenAddress,
  players,
  currentTurnVaults,
  playerStatesByAddress,
  currentTurnMovesByAddress,
  resolvedTurnsRaw,
  finalScoreHandles,
  cLootBalanceHandle,
}: CipherInspectorProps) {
  const isSepolia = chainId === sepolia.id;
  const latestResolvedRaw =
    resolvedTurnsRaw.length > 0
      ? resolvedTurnsRaw[resolvedTurnsRaw.length - 1]
      : null;

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm"
          />

          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 320, damping: 32 }}
            aria-label="Sepolia Explorer vs. Zama fhEVM Inspector"
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-slate-800 bg-obsidian-900 shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 bg-obsidian-950/90 px-6 py-5">
              <div>
                <div className="inline-flex items-center gap-1.5 rounded-full border border-vault-500/45 bg-vault-500/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-vault-300">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>Judge Mode · On-Chain Proof</span>
                </div>
                <h2 className="mt-2 font-display text-lg font-bold text-slate-50">
                  Sepolia Explorer vs. Zama fhEVM Inspector
                </h2>
                <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                  Heist #{matchId.toString()} · Turn {currentTurn} · Raw{" "}
                  <code className="text-cipher-400">bytes32</code> ciphertext handles
                </p>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close Cipher Inspector"
                className="rounded-xl border border-slate-800 bg-obsidian-900 p-2 text-slate-400 transition hover:border-slate-700 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
              {/* Contract Explorer Links */}
              <div className="grid gap-2.5 sm:grid-cols-2 font-mono text-xs">
                <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3">
                  <div className="text-[10px] uppercase text-slate-400">
                    VaultHeist Contract
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="truncate text-slate-200">
                      {shortAddr(vaultHeistAddress)}
                    </span>
                    {isSepolia && (
                      <a
                        href={`https://sepolia.etherscan.io/address/${vaultHeistAddress}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-cipher-400 hover:underline"
                      >
                        <span>Etherscan</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3">
                  <div className="text-[10px] uppercase text-slate-400">
                    HeistLootToken (ERC-7984)
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="truncate text-slate-200">
                      {shortAddr(heistLootTokenAddress)}
                    </span>
                    {isSepolia && (
                      <a
                        href={`https://sepolia.etherscan.io/address/${heistLootTokenAddress}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-cipher-400 hover:underline"
                      >
                        <span>Etherscan</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
              </div>

              {/* 3-Bullet Visual Proof: Why Commit-Reveal Cannot Replicate Vault Heist */}
              <section className="rounded-2xl border border-cipher-500/35 bg-gradient-to-br from-cipher-500/10 via-obsidian-950 to-obsidian-950 p-4">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-cipher-300">
                  <Sparkles className="h-4 w-4 text-cipher-400" />
                  <span>Why Commit-Reveal Cannot Replicate This</span>
                </div>

                <ul className="mt-3 space-y-3 text-xs leading-relaxed text-slate-300">
                  <li className="flex gap-2.5">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cipher-500/40 bg-cipher-500/15 font-mono text-[10px] font-bold text-cipher-300">
                      1
                    </span>
                    <span>
                      <strong className="text-slate-100">
                        Persistent Hidden Energy Clamping (<code>FHE.min</code> &amp;{" "}
                        <code>FHE.sub</code>):
                      </strong>{" "}
                      Commit-reveal must unseal every bid and remaining balance on-chain to verify
                      solvency, leaking stamina after Turn 1. fhEVM clamps overbids and updates
                      encrypted Energy across all 5 turns without ever revealing a number.
                    </span>
                  </li>

                  <li className="flex gap-2.5">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cipher-500/40 bg-cipher-500/15 font-mono text-[10px] font-bold text-cipher-300">
                      2
                    </span>
                    <span>
                      <strong className="text-slate-100">
                        Selective Private Scanner Re-Encryption (<code>FHE.allow</code>):
                      </strong>{" "}
                      Commit-reveal cannot let a single player inspect an on-chain{" "}
                      <code>FHE.randEuint8</code> Mystery Vault privately without trusting an
                      off-chain server. fhEVM grants per-address ACL re-encryption exclusively to
                      the Scanner caller.
                    </span>
                  </li>

                  <li className="flex gap-2.5">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-cipher-500/40 bg-cipher-500/15 font-mono text-[10px] font-bold text-cipher-300">
                      3
                    </span>
                    <span>
                      <strong className="text-slate-100">
                        Oblivious Contested Resolution &amp; Smoke Bombs (<code>FHE.select</code>):
                      </strong>{" "}
                      Commit-reveal exposes every losing bid, target, and Smoke Bomb bluff during
                      reveal. fhEVM resolves ties, half-energy penalties (<code>FHE.shr</code>), and{" "}
                      <code>Code 99</code> cancellations while revealing <em>only</em> the winner code.
                    </span>
                  </li>
                </ul>
              </section>

              {/* Live Raw Handles */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-2 font-display text-sm font-bold text-slate-100">
                    <EyeOff className="h-4 w-4 text-vault-400" />
                    <span>Live Contract Ciphertext Handles (What Observers See)</span>
                  </h3>
                  <span className="font-mono text-[10px] text-slate-400">
                    ACL Enforced
                  </span>
                </div>

                {currentTurnVaults && (
                  <HandleRow
                    label={`Turn ${currentTurnVaults.turn} Mystery Vault`}
                    fheType="euint16"
                    handle={currentTurnVaults.mysteryVaultHandle}
                    aclScope="Contract + Scanner only"
                  />
                )}

                {players.map((playerAddr) => {
                  const lower = playerAddr.toLowerCase();
                  const ps = playerStatesByAddress[lower];
                  const mv = currentTurnMovesByAddress[lower];
                  const label = shortAddr(playerAddr);

                  return (
                    <div
                      key={playerAddr}
                      className="space-y-2 rounded-2xl border border-slate-800/80 bg-obsidian-950/60 p-3.5"
                    >
                      <div className="flex items-center justify-between font-mono text-xs">
                        <span className="font-bold text-vault-300">{label}</span>
                        <span className="text-[10px] text-slate-500">
                          {playerAddr}
                        </span>
                      </div>

                      <HandleRow
                        label="encryptedEnergy"
                        fheType="euint16"
                        handle={ps?.encryptedEnergyHandle}
                        aclScope="ACL: Owner + Contract"
                      />
                      <HandleRow
                        label="encryptedLoot"
                        fheType="euint32"
                        handle={ps?.encryptedLootHandle}
                        aclScope="ACL: Owner + Contract"
                      />
                      <HandleRow
                        label="hasUsedSmoke"
                        fheType="ebool"
                        handle={ps?.hasUsedSmokeHandle}
                        aclScope="ACL: Owner + Contract"
                      />

                      {mv && !isZeroHandle(mv.targetVaultHandle) && (
                        <>
                          <HandleRow
                            label={`Turn ${currentTurn} move.targetVault`}
                            fheType="euint8"
                            handle={mv.targetVaultHandle}
                            aclScope="NEVER publicly revealed"
                          />
                          <HandleRow
                            label={`Turn ${currentTurn} move.validBid`}
                            fheType="euint16"
                            handle={mv.validBidHandle}
                            aclScope="NEVER publicly revealed"
                          />
                          <HandleRow
                            label={`Turn ${currentTurn} move.validSmoke`}
                            fheType="ebool"
                            handle={mv.validSmokeHandle}
                            aclScope="NEVER publicly revealed"
                          />
                        </>
                      )}
                    </div>
                  );
                })}

                {latestResolvedRaw && (
                  <div className="space-y-2 rounded-2xl border border-slate-800/80 bg-obsidian-950/60 p-3.5">
                    <div className="flex items-center gap-2 font-mono text-xs font-bold text-cipher-300">
                      <Lock className="h-3.5 w-3.5" />
                      <span>
                        Turn {latestResolvedRaw.turn} Selective Public Reveals
                      </span>
                    </div>
                    <HandleRow
                      label="turnVaultWinnerCode[1]"
                      fheType="euint8"
                      handle={latestResolvedRaw.vaultWinnerCodeHandles[0]}
                      aclScope="makePubliclyDecryptable"
                    />
                    <HandleRow
                      label="turnVaultWinnerCode[2]"
                      fheType="euint8"
                      handle={latestResolvedRaw.vaultWinnerCodeHandles[1]}
                      aclScope="makePubliclyDecryptable"
                    />
                    <HandleRow
                      label="turnVaultWinnerCode[3]"
                      fheType="euint8"
                      handle={latestResolvedRaw.vaultWinnerCodeHandles[2]}
                      aclScope="makePubliclyDecryptable"
                    />
                    <HandleRow
                      label="revealedMysteryLoot"
                      fheType="euint16"
                      handle={latestResolvedRaw.revealedMysteryLootHandle}
                      aclScope="makePubliclyDecryptable"
                    />
                  </div>
                )}

                {finalScoreHandles && (
                  <div className="space-y-2 rounded-2xl border border-vault-500/35 bg-obsidian-950/60 p-3.5">
                    <div className="font-mono text-xs font-bold text-vault-300">
                      Endgame Public Final Score Handles
                    </div>
                    {finalScoreHandles.players.map((p, idx) => (
                      <HandleRow
                        key={p}
                        label={`finalScore(${shortAddr(p)})`}
                        fheType="euint32"
                        handle={finalScoreHandles.scoreHandles[idx]}
                        aclScope="makePubliclyDecryptable"
                      />
                    ))}
                  </div>
                )}

                {cLootBalanceHandle && (
                  <HandleRow
                    label="Your ERC-7984 cLOOT Balance"
                    fheType="euint64"
                    handle={cLootBalanceHandle}
                    aclScope="ACL: Holder + HeistLootToken"
                  />
                )}
              </section>
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
