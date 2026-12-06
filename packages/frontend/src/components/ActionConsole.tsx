"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Flame,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Zap,
} from "lucide-react";
import type { Hash } from "viem";
import { sepolia } from "wagmi/chains";
import type { HeistExecutionPhase } from "@/hooks/useVaultHeist";

export interface ActionConsoleProps {
  selectedVault: 1 | 2 | 3;
  onSelectVault: (vault: 1 | 2 | 3) => void;
  bidAmount: number;
  onBidChange: (bid: number) => void;
  maxEnergy: number;
  useSmokeBomb: boolean;
  onToggleSmokeBomb: (enabled: boolean) => void;
  smokeBombAlreadyUsed: boolean | null;
  publicVaults?: [number, number] | null;
  scannedMysteryLoot: number | null;
  scannedCurrentTurn: boolean;
  currentTurn: number;
  isBusy: boolean;
  isPlayerInMatch: boolean;
  hasPlayerSubmitted: boolean;
  executionPhase: HeistExecutionPhase;
  actionError: string | null;
  lastTxHash: Hash | null;
  chainId: number;
  usingSessionKey: boolean;
  onLockMove: () => Promise<void> | void;
}

const TELEMETRY_STEPS: ReadonlyArray<{
  id: 1 | 2 | 3;
  label: string;
}> = [
  { id: 1, label: "1. Generating Zero-Knowledge Input Proof" },
  { id: 2, label: "2. Executing FHE.gt & FHE.select on Sepolia" },
  { id: 3, label: "3. Revealing Vault Winners" },
];

export function ActionConsole({
  selectedVault,
  onSelectVault,
  bidAmount,
  onBidChange,
  maxEnergy,
  useSmokeBomb,
  onToggleSmokeBomb,
  smokeBombAlreadyUsed,
  publicVaults,
  scannedMysteryLoot,
  scannedCurrentTurn,
  currentTurn,
  isBusy,
  isPlayerInMatch,
  hasPlayerSubmitted,
  executionPhase,
  actionError,
  lastTxHash,
  chainId,
  usingSessionKey,
  onLockMove,
}: ActionConsoleProps) {
  const safeMax = Math.max(0, maxEnergy);
  const clampedBid = Math.min(safeMax, Math.max(0, bidAmount));
  const smokeDisabled = Boolean(smokeBombAlreadyUsed) || isBusy || hasPlayerSubmitted;

  const activeTelemetryStep =
    executionPhase === "encrypting"
      ? 1
      : executionPhase === "executing"
        ? 2
        : executionPhase === "decrypting"
          ? 3
          : 0;

  const setPresetBid = (pct: number) => {
    onBidChange(Math.round((safeMax * pct) / 100));
  };

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
        <div>
          <div className="font-mono text-[11px] uppercase tracking-wider text-vault-400">
            Tactical Action Console · Turn {currentTurn} / 5
          </div>
          <h2 className="mt-0.5 font-display text-lg font-bold text-slate-50">
            Configure Encrypted Heist Plan
          </h2>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] ${
            usingSessionKey
              ? "border-cipher-500/40 bg-cipher-500/10 text-cipher-400"
              : "border-slate-700 bg-obsidian-950 text-slate-300"
          }`}
        >
          <KeyRound className="h-3.5 w-3.5" />
          <span>{usingSessionKey ? "Zero-Popup Session Key" : "Wallet Signature"}</span>
        </span>
      </div>

      {/* Step 1: Vault Selector */}
      <div className="mt-5">
        <div className="flex items-center justify-between font-mono text-xs">
          <span className="uppercase tracking-wider text-slate-400">
            Target Vault
          </span>
          <span className="text-slate-300">
            Encrypted as <code className="text-cipher-400">euint8</code>
          </span>
        </div>

        <div className="mt-2.5 grid grid-cols-3 gap-2.5">
          {([1, 2, 3] as const).map((v) => {
            const isSelected = selectedVault === v;
            const label =
              v === 1
                ? `${publicVaults?.[0] ?? "--"} Gold`
                : v === 2
                  ? `${publicVaults?.[1] ?? "--"} Gold`
                  : scannedCurrentTurn && scannedMysteryLoot !== null
                    ? `${scannedMysteryLoot} Gold`
                    : "??? (FHE)";

            return (
              <button
                key={v}
                type="button"
                disabled={isBusy || hasPlayerSubmitted}
                onClick={() => onSelectVault(v)}
                className={`rounded-xl border px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
                  isSelected
                    ? v === 3
                      ? "border-cipher-400 bg-cipher-500/15 text-cipher-300 shadow-cipher-glow"
                      : "border-vault-400 bg-vault-500/15 text-vault-300 shadow-vault-glow"
                    : "border-slate-800 bg-obsidian-950/90 text-slate-300 hover:border-slate-700"
                }`}
              >
                <div className="font-mono text-[10px] uppercase text-slate-400">
                  Vault 0{v}
                </div>
                <div className="mt-0.5 font-display text-sm font-bold">
                  {label}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Step 2: Energy Bid Slider */}
      <div className="mt-5 rounded-xl border border-slate-800/90 bg-obsidian-950/85 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor="energy-bid-slider"
            className="inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-wider text-slate-300"
          >
            <Zap className="h-3.5 w-3.5 text-cipher-400" />
            <span>Energy Bid</span>
          </label>
          <div className="flex items-baseline gap-1.5 font-mono">
            <span className="text-2xl font-bold text-cipher-300">
              {clampedBid}
            </span>
            <span className="text-xs text-slate-400">/ {safeMax} ⚡</span>
          </div>
        </div>

        <input
          id="energy-bid-slider"
          type="range"
          min={0}
          max={safeMax}
          step={1}
          value={clampedBid}
          disabled={isBusy || hasPlayerSubmitted || safeMax === 0}
          onChange={(e) => onBidChange(Number(e.target.value))}
          className="mt-3 h-2 w-full cursor-pointer appearance-none rounded-lg bg-slate-800 accent-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
        />

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
            <button
              type="button"
              disabled={isBusy || hasPlayerSubmitted}
              onClick={() => onBidChange(0)}
              className="rounded-lg border border-slate-800 bg-obsidian-900 px-2.5 py-1 text-slate-300 transition hover:border-slate-700 hover:text-white disabled:opacity-50"
            >
              0 (Sneak)
            </button>
            <button
              type="button"
              disabled={isBusy || hasPlayerSubmitted}
              onClick={() => setPresetBid(25)}
              className="rounded-lg border border-slate-800 bg-obsidian-900 px-2.5 py-1 text-slate-300 transition hover:border-slate-700 hover:text-white disabled:opacity-50"
            >
              25%
            </button>
            <button
              type="button"
              disabled={isBusy || hasPlayerSubmitted}
              onClick={() => setPresetBid(50)}
              className="rounded-lg border border-slate-800 bg-obsidian-900 px-2.5 py-1 text-slate-300 transition hover:border-slate-700 hover:text-white disabled:opacity-50"
            >
              50%
            </button>
            <button
              type="button"
              disabled={isBusy || hasPlayerSubmitted}
              onClick={() => setPresetBid(100)}
              className="rounded-lg border border-slate-800 bg-obsidian-900 px-2.5 py-1 text-vault-300 transition hover:border-vault-500/40 disabled:opacity-50"
            >
              MAX ({safeMax})
            </button>
          </div>

          <span className="font-mono text-[10px] text-slate-400">
            Clamped on-chain via <code className="text-cipher-400">FHE.min</code>
          </span>
        </div>

        <p className="mt-2.5 font-mono text-[11px] leading-relaxed text-slate-400">
          Uncontested: pay full bid (0 steals free) · Contested win: pay full ·
          Contested loss/tie: pay half (<code className="text-slate-300">bid &gt;&gt; 1</code>).
        </p>
      </div>

      {/* Step 3: Smoke Bomb Toggle */}
      <div className="mt-4 flex items-center justify-between gap-4 rounded-xl border border-slate-800/90 bg-obsidian-950/85 p-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Flame
              className={`h-4 w-4 ${
                useSmokeBomb ? "text-vault-400" : "text-slate-400"
              }`}
            />
            <span className="font-display text-sm font-semibold text-slate-100">
              Arm Smoke Bomb (1x Match)
            </span>
            {smokeBombAlreadyUsed && (
              <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                EXPENDED
              </span>
            )}
          </div>
          <p className="font-mono text-[11px] text-slate-400">
            If your vault is contested, cancels the heist (Code 99): 0 Gold, 0 Energy lost.
            Tracked privately via <code className="text-cipher-400">ebool</code>.
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={useSmokeBomb && !smokeBombAlreadyUsed}
          disabled={smokeDisabled}
          onClick={() => onToggleSmokeBomb(!useSmokeBomb)}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
            useSmokeBomb && !smokeBombAlreadyUsed
              ? "border-vault-400/70 bg-vault-500/30"
              : "border-slate-700 bg-slate-800"
          }`}
        >
          <span
            className={`pointer-events-none inline-block h-4 w-4 translate-y-0.5 rounded-full transition-transform ${
              useSmokeBomb && !smokeBombAlreadyUsed
                ? "translate-x-5 bg-vault-400"
                : "translate-x-1 bg-slate-400"
            }`}
          />
        </button>
      </div>

      {/* Submit CTA */}
      <div className="mt-5">
        <button
          type="button"
          disabled={!isPlayerInMatch || hasPlayerSubmitted || isBusy}
          onClick={() => void onLockMove()}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-vault-500 px-5 py-3.5 font-display text-sm font-bold text-obsidian-950 shadow-vault-glow transition hover:bg-vault-400 disabled:cursor-not-allowed disabled:opacity-55"
        >
          {isBusy ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Executing Confidential Heist...</span>
            </>
          ) : hasPlayerSubmitted ? (
            <>
              <ShieldCheck className="h-4 w-4" />
              <span>Move Locked — Waiting for Rivals</span>
            </>
          ) : (
            <>
              <Lock className="h-4 w-4" />
              <span>Lock Encrypted Heist Plan</span>
            </>
          )}
        </button>
      </div>

      {/* 3-Step Live FHE Telemetry */}
      <div className="mt-4 rounded-xl border border-slate-800 bg-obsidian-950/90 p-3.5">
        <div className="mb-2 flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <Cpu className="h-3.5 w-3.5 text-cipher-400" />
            <span>Live FHE Execution Telemetry</span>
          </span>
          {lastTxHash && chainId === sepolia.id && (
            <a
              href={`https://sepolia.etherscan.io/tx/${lastTxHash}`}
              target="_blank"
              rel="noreferrer"
              className="text-cipher-400 underline-offset-2 hover:underline"
            >
              Tx {lastTxHash.slice(0, 8)}...
            </a>
          )}
        </div>

        <div className="space-y-1.5 font-mono text-[11px]">
          {TELEMETRY_STEPS.map((step) => {
            const isActive = activeTelemetryStep === step.id;
            const isCompleted = activeTelemetryStep > step.id;

            return (
              <div
                key={step.id}
                className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 transition ${
                  isActive
                    ? "border-cipher-400/60 bg-cipher-500/15 text-cipher-300"
                    : isCompleted
                      ? "border-cipher-500/30 bg-cipher-500/5 text-cipher-400/90"
                      : "border-slate-800/70 bg-obsidian-900/60 text-slate-500"
                }`}
              >
                <span>{step.label}</span>
                {isActive && <Loader2 className="h-3.5 w-3.5 animate-spin text-cipher-400" />}
                {isCompleted && <CheckCircle2 className="h-3.5 w-3.5 text-cipher-400" />}
              </div>
            );
          })}
        </div>

        {actionError && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span className="break-words">{actionError}</span>
          </div>
        )}
      </div>
    </section>
  );
}
