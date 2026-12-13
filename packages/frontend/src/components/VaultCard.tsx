"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import {
  CheckCircle2,
  Coins,
  Eye,
  Flame,
  Lock,
  Radar,
  RefreshCw,
  Shield,
  Sparkles,
} from "lucide-react";
import type { Hex } from "viem";
import type { ScannerRecoveryStatus } from "@/hooks/useVaultHeist";
import type { ScannerRecoveryResult } from "@/lib/scannerRecovery";

export interface VaultCardProps {
  vaultId: 1 | 2 | 3;
  goldValue?: number | null;
  mysteryHandle?: Hex | null;
  selected: boolean;
  disabled?: boolean;
  onSelect: (vaultId: 1 | 2 | 3) => void;
  currentTurn: number;
  matchActive: boolean;
  isPlayerInMatch: boolean;
  hasPlayerSubmitted: boolean;
  scannerUsed: boolean;
  scannedTurn: number | null;
  scannedMysteryLoot: number | null;
  revealedMysteryLoot?: number | null;
  isScanning?: boolean;
  isBusy?: boolean;
  scannerRecoveryStatus?: ScannerRecoveryStatus;
  scannerRecoveryError?: string | null;
  canResumeScannerRecovery?: boolean;
  scannerChunksScanned?: number;
  onDeployScanner?: () => Promise<void> | void;
  onUnlockHud?: () => Promise<void> | void;
  onResumeScannerRecovery?: () => Promise<unknown> | void;
  onRecoverScannerByTxHash?: (
    txHash: string
  ) => Promise<ScannerRecoveryResult | null | void> | void;
}

function truncateHandle(handle?: Hex | null): string {
  if (!handle) return "0x0000...0000";
  return `${handle.slice(0, 10)}...${handle.slice(-6)}`;
}

export function VaultCard({
  vaultId,
  goldValue,
  mysteryHandle,
  selected,
  disabled = false,
  onSelect,
  currentTurn,
  matchActive,
  isPlayerInMatch,
  hasPlayerSubmitted,
  scannerUsed,
  scannedTurn,
  scannedMysteryLoot,
  revealedMysteryLoot,
  isScanning = false,
  isBusy = false,
  scannerRecoveryStatus = "idle",
  scannerRecoveryError = null,
  canResumeScannerRecovery = false,
  scannerChunksScanned = 0,
  onDeployScanner,
  onUnlockHud,
  onResumeScannerRecovery,
  onRecoverScannerByTxHash,
}: VaultCardProps) {
  const [showTxRecovery, setShowTxRecovery] = useState(false);
  const [txHashInput, setTxHashInput] = useState("");
  const [txRecoveryBusy, setTxRecoveryBusy] = useState(false);
  const [txRecoveryLocalError, setTxRecoveryLocalError] = useState<string | null>(
    null
  );

  const isMystery = vaultId === 3;
  const hasPrivateIntel =
    isMystery &&
    scannedTurn === currentTurn &&
    scannedMysteryLoot !== null &&
    scannedMysteryLoot !== undefined;
  const hasPublicReveal =
    isMystery &&
    revealedMysteryLoot !== null &&
    revealedMysteryLoot !== undefined;

  const canDeployScanner =
    isMystery &&
    matchActive &&
    isPlayerInMatch &&
    !scannerUsed &&
    !hasPlayerSubmitted &&
    !isBusy;

  const needsPrivateUnlock =
    isMystery &&
    scannerUsed &&
    scannedTurn === currentTurn &&
    scannedMysteryLoot === null &&
    !hasPublicReveal;

  const isRecoveringScanner =
    isMystery &&
    scannerUsed &&
    scannedTurn === null &&
    !hasPublicReveal &&
    scannerRecoveryStatus === "recovering";

  const needsManualScannerRecovery =
    isMystery &&
    scannerUsed &&
    scannedTurn === null &&
    !hasPublicReveal &&
    (scannerRecoveryStatus === "unavailable" ||
      scannerRecoveryStatus === "error");

  const handleTxRecoverySubmit = async () => {
    const trimmed = txHashInput.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
      setTxRecoveryLocalError("Enter a valid 32-byte tx hash (0x...).");
      return;
    }
    if (!onRecoverScannerByTxHash) {
      return;
    }
    setTxRecoveryLocalError(null);
    setTxRecoveryBusy(true);
    try {
      const result = await onRecoverScannerByTxHash(trimmed);
      if (result && result.status === "recovered") {
        setShowTxRecovery(false);
        setTxHashInput("");
      } else if (result && "message" in result) {
        setTxRecoveryLocalError(result.message);
      }
    } catch (err) {
      setTxRecoveryLocalError(
        err instanceof Error ? err.message : "Failed to recover from tx hash."
      );
    } finally {
      setTxRecoveryBusy(false);
    }
  };

  const borderStyle = selected
    ? isMystery
      ? "border-cipher-400 ring-2 ring-cipher-400/35 bg-gradient-to-b from-cipher-500/15 via-obsidian-900/95 to-obsidian-950 shadow-cipher-glow"
      : "border-vault-400 ring-2 ring-vault-400/35 bg-gradient-to-b from-vault-500/15 via-obsidian-900/95 to-obsidian-950 shadow-vault-glow"
    : isMystery
      ? "border-cipher-500/40 bg-gradient-to-b from-cipher-500/10 via-obsidian-950/95 to-obsidian-950 hover:border-cipher-400/70"
      : "border-slate-800/90 bg-obsidian-950/90 hover:border-vault-500/50";

  return (
    <motion.div
      layout
      whileHover={disabled ? undefined : { y: -2 }}
      transition={{ duration: 0.18 }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-pressed={selected}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) {
          onSelect(vaultId);
        }
      }}
      onKeyDown={(e) => {
        if (!disabled && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect(vaultId);
        }
      }}
      className={`group relative flex flex-col justify-between rounded-2xl border p-5 text-left transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-vault-400 ${borderStyle} ${
        disabled ? "cursor-default opacity-90" : "cursor-pointer"
      }`}
    >
      <div>
        {/* Top Tag Row */}
        <div className="flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider ${
              vaultId === 1
                ? "border-slate-700 bg-slate-800/70 text-slate-300"
                : vaultId === 2
                  ? "border-vault-500/40 bg-vault-500/15 text-vault-300"
                  : "border-cipher-500/45 bg-cipher-500/15 text-cipher-400"
            }`}
          >
            {vaultId === 1 && <Shield className="h-3 w-3 text-slate-300" />}
            {vaultId === 2 && <Flame className="h-3 w-3 text-vault-400" />}
            {vaultId === 3 && <Lock className="h-3 w-3 text-cipher-400" />}
            <span>
              {vaultId === 1
                ? "LOW RISK · PUBLIC"
                : vaultId === 2
                  ? "HIGH CONTENTION · PUBLIC"
                  : "MYSTERY · FHE RANDOM"}
            </span>
          </span>

          {selected && (
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${
                isMystery
                  ? "bg-cipher-500 text-obsidian-950"
                  : "bg-vault-500 text-obsidian-950"
              }`}
            >
              <CheckCircle2 className="h-3 w-3" />
              TARGET
            </span>
          )}
        </div>

        {/* Vault Heading */}
        <div className="mt-4 flex items-center justify-between">
          <div>
            <div className="font-mono text-xs text-slate-400">
              VAULT 0{vaultId}
            </div>
            <h3 className="font-display text-lg font-bold text-slate-50">
              {vaultId === 1
                ? "Side Safe"
                : vaultId === 2
                  ? "Central Treasury"
                  : "Cipher Vault"}
            </h3>
          </div>

          <div
            className={`flex h-10 w-10 items-center justify-center rounded-xl border ${
              isMystery
                ? "border-cipher-500/40 bg-cipher-500/15 text-cipher-400"
                : "border-vault-500/35 bg-vault-500/10 text-vault-400"
            }`}
          >
            {isMystery ? (
              <Lock
                className={`h-5 w-5 ${
                  !hasPrivateIntel && !hasPublicReveal ? "animate-pulse" : ""
                }`}
              />
            ) : (
              <Coins className="h-5 w-5" />
            )}
          </div>
        </div>

        {/* Payout Readout */}
        {!isMystery ? (
          <div className="mt-4 rounded-xl border border-slate-800/80 bg-obsidian-900/80 px-4 py-3">
            <div className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
              Plaintext Bounty
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="font-display text-3xl font-bold text-vault-400">
                {goldValue ?? "--"}
              </span>
              <span className="font-mono text-xs font-semibold text-vault-300/90">
                GOLD
              </span>
            </div>
            <p className="mt-1 font-mono text-[11px] text-slate-400">
              {vaultId === 1
                ? "Range 30–49 Gold · Safe Schelling target"
                : "Range 50–75 Gold · Attracts heavy bids"}
            </p>
          </div>
        ) : (
          <div className="mt-4 rounded-xl border border-cipher-500/35 bg-obsidian-900/90 px-4 py-3">
            {hasPrivateIntel ? (
              <div>
                <div className="inline-flex items-center gap-1.5 rounded-md border border-cipher-400/60 bg-cipher-500/20 px-2.5 py-1 font-mono text-xs font-bold text-cipher-300 shadow-cipher-glow">
                  <Sparkles className="h-3.5 w-3.5 text-cipher-400" />
                  <span>PRIVATE INTEL: {scannedMysteryLoot} GOLD</span>
                </div>
                <p className="mt-2 font-mono text-[11px] text-cipher-300/90">
                  Decrypted privately via <code className="text-cipher-400">FHE.allow</code> — visible ONLY to you.
                </p>
              </div>
            ) : hasPublicReveal ? (
              <div>
                <div className="inline-flex items-center gap-1.5 rounded-md border border-vault-500/50 bg-vault-500/15 px-2.5 py-1 font-mono text-xs font-bold text-vault-300">
                  <Eye className="h-3.5 w-3.5 text-vault-400" />
                  <span>REVEALED: {revealedMysteryLoot} GOLD</span>
                </div>
                <p className="mt-2 font-mono text-[11px] text-slate-400">
                  Publicly unlocked via <code className="text-cipher-400">publicDecrypt</code> after turn settlement.
                </p>
              </div>
            ) : (
              <div>
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cipher-400 opacity-75" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-cipher-400" />
                  </span>
                  <span className="font-mono text-sm font-bold tracking-wide text-cipher-300">
                    [ENCRYPTED euint16]
                  </span>
                </div>
                <p className="mt-1.5 font-mono text-[11px] text-slate-400">
                  Range 20–109 Gold · On-chain <code className="text-cipher-400">FHE.randEuint8()</code>
                </p>
                <p className="mt-1 truncate font-mono text-[10px] text-cipher-400/75">
                  Handle: {truncateHandle(mysteryHandle)}
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer / Scanner Action for Vault 3 */}
      <div className="mt-4 pt-2">
        {isMystery ? (
          canDeployScanner ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void onDeployScanner?.();
              }}
              disabled={isScanning || isBusy}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cipher-400/60 bg-cipher-500/20 px-3.5 py-2.5 font-mono text-xs font-semibold text-cipher-300 shadow-cipher-glow transition hover:bg-cipher-500/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Radar className={`h-4 w-4 ${isScanning ? "animate-spin" : ""}`} />
              <span>
                {isScanning
                  ? "Scanning & Re-Encrypting..."
                  : "Deploy Scanner (1x Match)"}
              </span>
            </button>
          ) : needsPrivateUnlock ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void onUnlockHud?.();
              }}
              disabled={isBusy}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cipher-500/50 bg-cipher-500/15 px-3.5 py-2.5 font-mono text-xs font-semibold text-cipher-300 transition hover:bg-cipher-500/25 disabled:opacity-50"
            >
              <Eye className="h-4 w-4" />
              <span>Decrypt Scanned Intel</span>
            </button>
          ) : hasPrivateIntel ? (
            <div className="rounded-xl border border-cipher-500/35 bg-cipher-500/10 px-3 py-2 text-center font-mono text-[11px] text-cipher-300">
              Scanner Active on Turn {currentTurn} · Rivals see only scan event
            </div>
          ) : isRecoveringScanner ? (
            <div className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-cipher-500/35 bg-cipher-500/10 px-3 py-2 font-mono text-[11px] text-cipher-300">
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              <span>
                Recovering Scanner Intel
                {scannerChunksScanned > 0
                  ? ` (${scannerChunksScanned} chunks)`
                  : "..."}
              </span>
            </div>
          ) : needsManualScannerRecovery ? (
            <div
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 font-mono text-[11px] text-amber-200"
            >
              <p className="leading-relaxed">
                {scannerRecoveryError ||
                  "Scanner activation turn could not be recovered within the initial RPC budget."}
              </p>

              <div className="flex flex-wrap gap-2">
                {canResumeScannerRecovery && onResumeScannerRecovery && (
                  <button
                    type="button"
                    disabled={isBusy || txRecoveryBusy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onResumeScannerRecovery();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/50 bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-amber-100 transition hover:bg-amber-500/30 disabled:opacity-50"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Search Earlier Blocks</span>
                  </button>
                )}

                {onRecoverScannerByTxHash && (
                  <button
                    type="button"
                    disabled={isBusy || txRecoveryBusy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowTxRecovery((prev) => !prev);
                      setTxRecoveryLocalError(null);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-obsidian-950 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:border-slate-600 disabled:opacity-50"
                  >
                    <span>
                      {showTxRecovery ? "Hide Tx Input" : "Recover by Tx Hash"}
                    </span>
                  </button>
                )}
              </div>

              {showTxRecovery && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={txHashInput}
                      onChange={(e) => setTxHashInput(e.target.value)}
                      placeholder="0x... scanner tx hash"
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-obsidian-950 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cipher-400 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={txRecoveryBusy || !txHashInput.trim()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleTxRecoverySubmit();
                      }}
                      className="rounded-lg bg-cipher-500 px-2.5 py-1.5 text-[11px] font-bold text-obsidian-950 transition hover:bg-cipher-400 disabled:opacity-50"
                    >
                      {txRecoveryBusy ? "..." : "Verify"}
                    </button>
                  </div>
                  {txRecoveryLocalError && (
                    <p className="text-[10px] text-rose-300">
                      {txRecoveryLocalError}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : scannerUsed ? (
            <div className="rounded-xl border border-slate-800 bg-obsidian-900/80 px-3 py-2 text-center font-mono text-[11px] text-slate-400">
              Scanner Expended {scannedTurn ? `(Turn ${scannedTurn})` : ""}
            </div>
          ) : (
            <div className="rounded-xl border border-slate-800 bg-obsidian-900/80 px-3 py-2 text-center font-mono text-[11px] text-slate-400">
              Blind Raid · Or Scan Once Per Match
            </div>
          )
        ) : (
          <div className="flex items-center justify-between font-mono text-[11px] text-slate-400">
            <span>
              {selected ? "Selected for Turn " + currentTurn : "Click to Target"}
            </span>
            <span className="text-vault-400/90">Highest Bid Wins</span>
          </div>
        )}
      </div>
    </motion.div>
  );
}
