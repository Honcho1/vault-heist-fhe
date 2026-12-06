"use client";

import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  Bot,
  Coins,
  Eye,
  Flame,
  Lock,
  Scale,
  Shield,
  Sparkles,
  Trophy,
  Unlock,
  User,
  X,
} from "lucide-react";
import type { Hex } from "viem";
import type { EvmAddress } from "@/lib/contracts";
import { isZeroHandle } from "@/hooks/useFheRelayer";
import {
  MAX_HEIST_TURNS,
  type DecryptedFinalScore,
  type DecryptedTurnSummary,
  type VaultOutcome,
} from "@/hooks/useVaultHeist";

export interface TurnRecapModalProps {
  summary: DecryptedTurnSummary | null;
  onClose: () => void;
}

export interface EndgamePodiumProps {
  matchId: bigint;
  finalScores: DecryptedFinalScore[] | null;
  cLootBalance: number | null;
  cLootBalanceHandle: Hex | null;
  heistLootTokenAddress: EvmAddress;
  isPlayerInMatch: boolean;
  isDecrypting: boolean;
  onUnlockPrivateHud: () => Promise<void> | void;
  onOpenCipherInspector: () => void;
}

function shortAddress(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatWinnerLabel(outcome: VaultOutcome): string {
  if (outcome.winnerIsCurrentUser) return "YOU (INFILTRATED)";
  if (outcome.winnerIsShadowBot) return "SHADOW BOT (FHE AI)";
  if (outcome.winnerAddress) return shortAddress(outcome.winnerAddress);
  return "UNKNOWN";
}

export function TurnRecapModal({ summary, onClose }: TurnRecapModalProps) {
  return (
    <AnimatePresence>
      {summary && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 14 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ duration: 0.22 }}
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-2xl overflow-hidden rounded-3xl border border-slate-700/80 bg-obsidian-900 p-6 shadow-2xl sm:p-7"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                <div className="inline-flex items-center gap-1.5 rounded-full border border-cipher-500/40 bg-cipher-500/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-cipher-400">
                  <Eye className="h-3 w-3" />
                  <span>Selective Public Reveal · FHE.makePubliclyDecryptable</span>
                </div>
                <h2 className="mt-2 font-display text-2xl font-bold text-slate-50">
                  Turn {summary.turn} / {MAX_HEIST_TURNS} Settled
                </h2>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close turn recap"
                className="rounded-xl border border-slate-800 bg-obsidian-950 p-2 text-slate-400 transition hover:border-slate-700 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Mystery Vault Reveal Banner */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cipher-500/40 bg-cipher-500/10 px-4 py-3">
              <div className="flex items-center gap-2.5">
                <Sparkles className="h-4 w-4 shrink-0 text-cipher-400" />
                <span className="font-mono text-xs text-cipher-200">
                  Mystery Vault 03 Actually Held:
                </span>
              </div>
              <span className="font-display text-lg font-bold text-cipher-300">
                {summary.revealedMysteryLoot} GOLD
              </span>
            </div>

            {/* Vault Outcomes */}
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {summary.vaultOutcomes.map((outcome, idx) => (
                <motion.div
                  key={outcome.vaultId}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.08 * idx, duration: 0.22 }}
                  className={`flex flex-col justify-between rounded-2xl border p-4 ${
                    outcome.status === "won"
                      ? outcome.winnerIsCurrentUser
                        ? "border-cipher-400/60 bg-cipher-500/10"
                        : "border-vault-500/40 bg-vault-500/10"
                      : outcome.status === "smoke_cancelled"
                        ? "border-amber-500/45 bg-amber-500/10"
                        : "border-slate-800 bg-obsidian-950/90"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-slate-400">
                      <span>VAULT 0{outcome.vaultId}</span>
                      <span className="font-semibold text-vault-300">
                        {outcome.lootValue} GOLD
                      </span>
                    </div>

                    <div className="mt-3">
                      {outcome.status === "won" ? (
                        <div className="space-y-1.5">
                          <span
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-bold ${
                              outcome.winnerIsCurrentUser
                                ? "bg-cipher-500 text-obsidian-950"
                                : "bg-vault-500/20 text-vault-300"
                            }`}
                          >
                            {outcome.winnerIsShadowBot ? (
                              <Bot className="h-3 w-3" />
                            ) : (
                              <User className="h-3 w-3" />
                            )}
                            <span>{formatWinnerLabel(outcome)}</span>
                          </span>
                          <p className="font-mono text-xs font-semibold text-slate-100">
                            +{outcome.lootValue} Gold Captured
                          </p>
                        </div>
                      ) : outcome.status === "smoke_cancelled" ? (
                        <div className="space-y-1.5">
                          <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/45 bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-300">
                            <Flame className="h-3 w-3" />
                            <span>SMOKE CANCELLED (99)</span>
                          </span>
                          <p className="font-mono text-[11px] text-amber-200/85">
                            Contested heist aborted! 0 Gold won, 0 Energy lost.
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/80 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-300">
                            <Scale className="h-3 w-3" />
                            <span>TIE OR EMPTY (0)</span>
                          </span>
                          <p className="font-mono text-[11px] text-slate-400">
                            Either unvisited or a top-bid tie blocked payout.
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                </motion.div>
              ))}
            </div>

            {/* Confidentiality Guarantee Reminder */}
            <div className="mt-5 flex items-start gap-3 rounded-2xl border border-slate-800 bg-obsidian-950/90 p-4">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-cipher-400" />
              <p className="font-mono text-xs leading-relaxed text-slate-300">
                <strong className="text-cipher-300">Zero-Leakage Guarantee:</strong>{" "}
                Only vault winner codes and Mystery Vault 03&apos;s value were decrypted.
                <strong>
                  {" "}
                  All bids, losing targets, Smoke Bomb identities, and remaining stamina stay encrypted
                </strong>{" "}
                on-chain.
              </p>
            </div>

            {/* Continue CTA */}
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-2 rounded-xl bg-vault-500 px-5 py-2.5 font-display text-sm font-bold text-obsidian-950 transition hover:bg-vault-400"
              >
                <span>
                  {summary.turn < MAX_HEIST_TURNS
                    ? `Continue to Turn ${summary.turn + 1}`
                    : "View Final Endgame Podium"}
                </span>
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function EndgamePodium({
  matchId,
  finalScores,
  cLootBalance,
  cLootBalanceHandle,
  heistLootTokenAddress,
  isPlayerInMatch,
  isDecrypting,
  onUnlockPrivateHud,
  onOpenCipherInspector,
}: EndgamePodiumProps) {
  const hasNonZeroClootHandle =
    Boolean(cLootBalanceHandle) && !isZeroHandle(cLootBalanceHandle);

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="rounded-3xl border border-vault-500/45 bg-gradient-to-b from-vault-500/10 via-obsidian-900/95 to-obsidian-950 p-6 shadow-2xl sm:p-8"
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-vault-500/40 bg-vault-500/15 px-3 py-1 font-mono text-[11px] font-semibold text-vault-300">
            <Trophy className="h-3.5 w-3.5" />
            <span>HEIST #{matchId.toString()} COMPLETE · TURN 5 SETTLED</span>
          </div>
          <h2 className="mt-2.5 font-display text-2xl font-bold text-slate-50 sm:text-3xl">
            Endgame Podium &amp; Confidential Payouts
          </h2>
          <p className="mt-1 font-mono text-xs text-slate-400">
            Final Score = Accumulated Gold + Remaining Encrypted Energy, decrypted via{" "}
            <code className="text-cipher-400">publicDecrypt</code>.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onOpenCipherInspector}
            className="inline-flex items-center gap-1.5 rounded-xl border border-cipher-500/45 bg-cipher-500/15 px-3.5 py-2 font-mono text-xs font-semibold text-cipher-300 transition hover:bg-cipher-500/25"
          >
            <Shield className="h-3.5 w-3.5" />
            <span>Inspect Ciphertexts</span>
          </button>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-obsidian-950 px-3.5 py-2 font-mono text-xs font-medium text-slate-200 transition hover:border-slate-600 hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>New Heist</span>
          </Link>
        </div>
      </div>

      {/* Leaderboard */}
      <div className="mt-6 space-y-3">
        <div className="font-mono text-xs uppercase tracking-wider text-slate-400">
          Publicly Verified Leaderboard
        </div>

        {!finalScores ? (
          <div className="space-y-2.5">
            {[1, 2].map((row) => (
              <div
                key={row}
                className="h-16 animate-pulse rounded-2xl border border-slate-800 bg-obsidian-950/80"
              />
            ))}
            <p className="font-mono text-xs text-cipher-400">
              Decrypting final scores via Zama Relayer publicDecrypt...
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {finalScores.map((entry, idx) => (
              <motion.div
                key={entry.player}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.07 * idx }}
                className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border p-4 ${
                  entry.rank === 1
                    ? "border-vault-400/70 bg-vault-500/15 shadow-vault-glow"
                    : "border-slate-800 bg-obsidian-950/90"
                }`}
              >
                <div className="flex items-center gap-3">
                  <div
                    className={`flex h-9 w-9 items-center justify-center rounded-xl font-display text-sm font-bold ${
                      entry.rank === 1
                        ? "bg-vault-500 text-obsidian-950"
                        : "border border-slate-700 bg-obsidian-900 text-slate-300"
                    }`}
                  >
                    #{entry.rank}
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-sm font-bold text-slate-100">
                      <span>
                        {entry.isShadowBot
                          ? "Shadow Bot (FHE AI)"
                          : shortAddress(entry.player)}
                      </span>
                      {entry.isCurrentUser && (
                        <span className="rounded bg-cipher-500/20 px-2 py-0.5 text-[10px] font-semibold text-cipher-300">
                          YOU
                        </span>
                      )}
                      {entry.rank === 1 && (
                        <span className="rounded bg-vault-500/20 px-2 py-0.5 text-[10px] font-semibold text-vault-300">
                          HEIST CHAMPION
                        </span>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">
                      {entry.player}
                    </div>
                  </div>
                </div>

                <div className="text-right font-mono">
                  <div className="text-[10px] uppercase text-slate-400">
                    Final Score
                  </div>
                  <div className="font-display text-2xl font-bold text-vault-400">
                    {entry.score} PTS
                  </div>
                </div>
              </motion.div>
            ))}
          </div>
        )}
      </div>

      {/* ERC-7984 cLOOT Confidential Token Balance Card */}
      <div className="mt-6 rounded-2xl border border-cipher-500/40 bg-obsidian-950/90 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold uppercase tracking-wider text-cipher-400">
              <Coins className="h-4 w-4" />
              <span>ERC-7984 Confidential Reward (cLOOT)</span>
            </div>
            <p className="font-mono text-xs text-slate-400">
              Minted privately via <code className="text-cipher-400">FHE.allowTransient</code>{" "}
              &amp; <code className="text-cipher-400">mintEncryptedReward</code> on{" "}
              <code className="text-slate-300">{shortAddress(heistLootTokenAddress)}</code>.
            </p>
          </div>

          <div className="text-right">
            {!isPlayerInMatch ? (
              <span className="font-mono text-xs text-slate-400">
                Participant reward only
              </span>
            ) : cLootBalance !== null ? (
              <div>
                <div className="font-display text-2xl font-bold text-cipher-300">
                  {cLootBalance} cLOOT
                </div>
                <div className="font-mono text-[10px] text-cipher-400/80">
                  Private ERC-7984 balance (userDecrypt)
                </div>
              </div>
            ) : hasNonZeroClootHandle ? (
              <button
                type="button"
                disabled={isDecrypting}
                onClick={() => void onUnlockPrivateHud()}
                className="inline-flex items-center gap-2 rounded-xl bg-cipher-500 px-4 py-2 font-mono text-xs font-bold text-obsidian-950 transition hover:bg-cipher-400 disabled:opacity-60"
              >
                <Unlock className="h-3.5 w-3.5" />
                <span>{isDecrypting ? "Decrypting..." : "Decrypt cLOOT Balance"}</span>
              </button>
            ) : (
              <span className="font-mono text-xs text-slate-400">
                Awaiting cLOOT handle sync...
              </span>
            )}
          </div>
        </div>

        {cLootBalanceHandle && (
          <div className="mt-3 truncate border-t border-slate-800/80 pt-2.5 font-mono text-[11px] text-slate-400">
            Encrypted <code className="text-cipher-400">euint64</code> Balance Handle:{" "}
            <span className="text-slate-300">{cLootBalanceHandle}</span>
          </div>
        )}
      </div>
    </motion.section>
  );
}
