"use client";

import { motion } from "framer-motion";
import {
  Bot,
  CheckCircle2,
  Clock,
  Coins,
  EyeOff,
  Flame,
  Lock,
  Radar,
  Unlock,
  User,
  Zap,
} from "lucide-react";
import type { Hex } from "viem";
import type { EvmAddress } from "@/lib/contracts";
import {
  SHADOW_BOT_ADDRESS,
  STARTING_HEIST_ENERGY,
  type DecryptedPlayerHud,
  type PlayerEncryptedState,
} from "@/hooks/useVaultHeist";
import { isZeroHandle } from "@/hooks/useFheRelayer";
import type { MatchStatusCode } from "@/hooks/useVaultLobbies";

export interface EnergyMeterProps {
  currentUser?: EvmAddress;
  players: readonly EvmAddress[];
  matchStatus: MatchStatusCode;
  isPlayerInMatch: boolean;
  playerState: PlayerEncryptedState | null;
  playerStatesByAddress: Record<string, PlayerEncryptedState>;
  submittedByPlayer: Record<string, boolean>;
  privateHud: DecryptedPlayerHud;
  hasCachedDecryptSession: boolean;
  isDecrypting: boolean;
  onUnlockPrivateHud: () => Promise<void> | void;
  onLockPrivateHud?: () => void;
}

function shortAddress(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatCipherBadge(handle?: Hex | null): string {
  if (!handle || isZeroHandle(handle)) {
    return "0x0000...INIT";
  }
  return `${handle.slice(0, 6)}...`;
}

export function EnergyMeter({
  currentUser,
  players,
  matchStatus,
  isPlayerInMatch,
  playerState,
  playerStatesByAddress,
  submittedByPlayer,
  privateHud,
  hasCachedDecryptSession,
  isDecrypting,
  onUnlockPrivateHud,
  onLockPrivateHud,
}: EnergyMeterProps) {
  const energyValue = privateHud.energy;
  const lootValue = privateHud.loot;
  const energyPct =
    energyValue !== null
      ? Math.max(0, Math.min(100, Math.round((energyValue / STARTING_HEIST_ENERGY) * 100)))
      : 0;

  const rivals = players.filter(
    (p) => !currentUser || p.toLowerCase() !== currentUser.toLowerCase()
  );

  return (
    <div className="space-y-4">
      {/* Private Operative HUD */}
      <section className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-cipher-400">
              <EyeOff className="h-3.5 w-3.5" />
              <span>Private Operative HUD</span>
            </div>
            <h2 className="mt-1 font-display text-base font-bold text-slate-50">
              Your Encrypted State
            </h2>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                energyValue !== null
                  ? "border-cipher-500/40 bg-cipher-500/10 text-cipher-400"
                  : "border-vault-500/40 bg-vault-500/10 text-vault-300"
              }`}
            >
              {energyValue !== null ? "DECRYPTED LOCALLY" : "ACL LOCKED"}
            </span>
            {(energyValue !== null || hasCachedDecryptSession) &&
              onLockPrivateHud && (
                <button
                  type="button"
                  onClick={onLockPrivateHud}
                  title="Clear cached EIP-712 decryption key and lock Private HUD"
                  className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-obsidian-950 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-slate-300 transition hover:border-rose-500/50 hover:text-rose-300"
                >
                  <Lock className="h-2.5 w-2.5" />
                  <span>
                    {energyValue !== null ? "Lock HUD" : "Clear Session"}
                  </span>
                </button>
              )}
          </div>
        </div>

        {!isPlayerInMatch ? (
          <div className="mt-4 rounded-xl border border-dashed border-slate-800 bg-obsidian-950/75 p-4 font-mono text-xs text-slate-400">
            Spectator View: Only joined players hold{" "}
            <code className="text-cipher-400">FHE.allow</code> permissions to decrypt
            personal Energy and Loot.
          </div>
        ) : matchStatus === 0 ? (
          <div className="mt-4 rounded-xl border border-slate-800 bg-obsidian-950/75 p-4 font-mono text-xs text-slate-300">
            Waiting for match start. Once active, you receive{" "}
            <span className="text-cipher-400">100 Encrypted Energy</span> and{" "}
            <span className="text-vault-400">0 Gold</span>.
          </div>
        ) : energyValue === null ? (
          <div className="mt-4 space-y-3 rounded-xl border border-cipher-500/35 bg-obsidian-950/90 p-4">
            <div className="flex items-center justify-between font-mono text-xs">
              <span className="text-slate-400">Encrypted Energy</span>
              <span className="rounded border border-cipher-500/30 bg-cipher-500/10 px-2 py-0.5 text-cipher-300">
                [ENCRYPTED ⚡ {formatCipherBadge(playerState?.encryptedEnergyHandle)}]
              </span>
            </div>
            <div className="flex items-center justify-between font-mono text-xs">
              <span className="text-slate-400">Encrypted Loot</span>
              <span className="rounded border border-vault-500/30 bg-vault-500/10 px-2 py-0.5 text-vault-300">
                [ENCRYPTED GOLD {formatCipherBadge(playerState?.encryptedLootHandle)}]
              </span>
            </div>

            <button
              type="button"
              onClick={() => void onUnlockPrivateHud()}
              disabled={isDecrypting}
              className="mt-2 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-cipher-500 px-4 py-2.5 font-mono text-xs font-bold text-obsidian-950 shadow-cipher-glow transition hover:bg-cipher-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Unlock className="h-4 w-4" />
              <span>
                {isDecrypting
                  ? "Signing / Decrypting..."
                  : hasCachedDecryptSession
                    ? "Refresh Private HUD"
                    : "Unlock Private HUD"}
              </span>
            </button>
            <p className="text-center font-mono text-[10px] text-slate-400">
              Signs 1 EIP-712 session key in browser sessionStorage (zero gas).
            </p>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {/* Energy Meter Bar */}
            <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-mono text-xs text-slate-400">
                  <Zap className="h-3.5 w-3.5 text-cipher-400" />
                  <span>Energy Reserve</span>
                </span>
                <span className="font-mono text-sm font-bold text-cipher-300">
                  {energyValue} / {STARTING_HEIST_ENERGY} ⚡
                </span>
              </div>

              <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                <motion.div
                  initial={{ width: 0 }}
                  animate={{ width: `${energyPct}%` }}
                  transition={{ duration: 0.45, ease: "easeOut" }}
                  className={`h-full rounded-full ${
                    energyPct > 45
                      ? "bg-gradient-to-r from-cipher-600 to-cipher-400"
                      : energyPct > 20
                        ? "bg-gradient-to-r from-vault-600 to-vault-400"
                        : "bg-rose-500"
                  }`}
                />
              </div>
            </div>

            {/* Accumulated Gold + Gadgets */}
            <div className="grid grid-cols-3 gap-2.5 font-mono">
              <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3">
                <div className="flex items-center gap-1 text-[10px] text-slate-400">
                  <Coins className="h-3 w-3 text-vault-400" />
                  <span>LOOT</span>
                </div>
                <div className="mt-1 text-sm font-bold text-vault-400">
                  {lootValue ?? 0} Gold
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3">
                <div className="flex items-center gap-1 text-[10px] text-slate-400">
                  <Flame className="h-3 w-3 text-amber-400" />
                  <span>SMOKE</span>
                </div>
                <div
                  className={`mt-1 text-xs font-bold ${
                    privateHud.smokeBombUsed ? "text-slate-500" : "text-cipher-400"
                  }`}
                >
                  {privateHud.smokeBombUsed === null
                    ? "ENCRYPTED"
                    : privateHud.smokeBombUsed
                      ? "EXPENDED"
                      : "ARMED (1x)"}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3">
                <div className="flex items-center gap-1 text-[10px] text-slate-400">
                  <Radar className="h-3 w-3 text-cipher-400" />
                  <span>SCANNER</span>
                </div>
                <div
                  className={`mt-1 text-xs font-bold ${
                    playerState?.scannerUsed ? "text-slate-500" : "text-cipher-400"
                  }`}
                >
                  {playerState?.scannerUsed ? "USED" : "READY (1x)"}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Rival Roster */}
      <section className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur">
        <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
          <div>
            <h3 className="font-display text-sm font-bold text-slate-100">
              Rival Roster
            </h3>
            <p className="font-mono text-[11px] text-slate-400">
              Persistent hidden stamina across all 5 turns
            </p>
          </div>
          <Lock className="h-4 w-4 text-cipher-400" />
        </div>

        <div className="mt-3 space-y-2.5">
          {rivals.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-obsidian-950/70 p-3 font-mono text-xs text-slate-400">
              Waiting for rivals to join...
            </div>
          ) : (
            rivals.map((rivalAddr) => {
              const lower = rivalAddr.toLowerCase();
              const isBot = lower === SHADOW_BOT_ADDRESS.toLowerCase();
              const rivalState = playerStatesByAddress[lower];
              const hasLockedTurn = Boolean(submittedByPlayer[lower]);

              return (
                <div
                  key={rivalAddr}
                  className="rounded-xl border border-slate-800 bg-obsidian-950/85 p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <div
                        className={`flex h-7 w-7 items-center justify-center rounded-lg border ${
                          isBot
                            ? "border-vault-500/40 bg-vault-500/15 text-vault-400"
                            : "border-slate-700 bg-obsidian-900 text-slate-300"
                        }`}
                      >
                        {isBot ? (
                          <Bot className="h-4 w-4" />
                        ) : (
                          <User className="h-3.5 w-3.5" />
                        )}
                      </div>
                      <div>
                        <div className="font-mono text-xs font-semibold text-slate-100">
                          {isBot ? "Shadow Bot (FHE AI)" : shortAddress(rivalAddr)}
                        </div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {isBot ? "On-chain FHE.randEuint8" : "Human Rival"}
                        </div>
                      </div>
                    </div>

                    {matchStatus === 1 && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                          hasLockedTurn
                            ? "border-cipher-500/40 bg-cipher-500/10 text-cipher-400"
                            : "border-slate-700 bg-slate-800/70 text-slate-400"
                        }`}
                      >
                        {hasLockedTurn ? (
                          <>
                            <CheckCircle2 className="h-3 w-3" />
                            <span>LOCKED</span>
                          </>
                        ) : (
                          <>
                            <Clock className="h-3 w-3" />
                            <span>PLANNING</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>

                  {/* Encrypted Cipher Badges */}
                  <div className="mt-2.5 flex flex-wrap gap-1.5 font-mono text-[10px]">
                    <span className="inline-flex items-center gap-1 rounded border border-cipher-500/35 bg-cipher-500/10 px-2 py-0.5 text-cipher-300">
                      [ENCRYPTED ⚡ {formatCipherBadge(rivalState?.encryptedEnergyHandle)}]
                    </span>
                    <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-obsidian-900 px-2 py-0.5 text-slate-300">
                      [GOLD {formatCipherBadge(rivalState?.encryptedLootHandle)}]
                    </span>
                    {rivalState?.scannerUsed && (
                      <span className="inline-flex items-center gap-1 rounded border border-vault-500/40 bg-vault-500/10 px-2 py-0.5 text-vault-300">
                        <Radar className="h-2.5 w-2.5" />
                        SCANNED VAULT 3
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
