"use client";

import { useState } from "react";
import {
  Check,
  Copy,
  Fuel,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { formatEther } from "viem";
import { useAccount } from "wagmi";
import {
  DEFAULT_SESSION_TOP_UP,
  type FundSessionResult,
} from "@/hooks/useSessionSigner";
import type { EvmAddress } from "@/lib/contracts";

interface SessionKeyPanelProps {
  sessionAddress: EvmAddress | null;
  useSessionKey: boolean;
  setUseSessionKey: (enabled: boolean) => void;
  sessionBalance: bigint | null;
  formattedSessionBalance: string;
  isSessionFunded: boolean;
  isSessionAuthorizedOnChain: boolean;
  isFunding: boolean;
  isDeployed: boolean;
  onFundSession: () => Promise<FundSessionResult>;
  onRotateKey: () => void;
  onRefreshStatus: () => Promise<void>;
}

function truncateAddress(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function SessionKeyPanel({
  sessionAddress,
  useSessionKey,
  setUseSessionKey,
  sessionBalance,
  formattedSessionBalance,
  isSessionFunded,
  isSessionAuthorizedOnChain,
  isFunding,
  isDeployed,
  onFundSession,
  onRotateKey,
  onRefreshStatus,
}: SessionKeyPanelProps) {
  const { isConnected } = useAccount();
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);

  const handleCopy = async () => {
    if (!sessionAddress) return;
    try {
      await navigator.clipboard.writeText(sessionAddress);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in non-HTTPS contexts
    }
  };

  const handleManualFund = async () => {
    setPanelNotice(null);
    try {
      const res = await onFundSession();
      if (res.funded) {
        setPanelNotice("Session key topped up with ~0.005 ETH.");
      }
    } catch (err) {
      setPanelNotice(
        err instanceof Error ? err.message : "Top-up cancelled or failed."
      );
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshStatus();
    } finally {
      setRefreshing(false);
    }
  };

  const targetWei = Number(DEFAULT_SESSION_TOP_UP);
  const currentWei = Number(sessionBalance ?? 0n);
  const fillPercent = Math.min(100, Math.round((currentWei / targetWei) * 100));

  return (
    <aside className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-cipher-400" />
            <h2 className="font-display text-base font-semibold text-slate-100">
              Ephemeral Session Key
            </h2>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">
            Signs <span className="font-mono text-slate-200">activateScanner</span> &amp;{" "}
            <span className="font-mono text-slate-200">submitMove</span> directly with
            zero wallet popups.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={!isConnected || refreshing}
          title="Refresh session balance & on-chain delegation"
          className="rounded-lg border border-slate-800 bg-obsidian-950 p-2 text-slate-400 transition hover:border-slate-700 hover:text-slate-200 disabled:opacity-40"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* Mode toggle */}
      <div className="mt-4 flex items-center justify-between rounded-xl border border-slate-800 bg-obsidian-950/90 p-3">
        <div>
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
            <Zap className="h-3.5 w-3.5 text-vault-400" />
            <span>Zero-Popup Mode</span>
          </div>
          <p className="font-mono text-[11px] text-slate-400">
            {useSessionKey
              ? "Auto-falls back to wallet if unfunded"
              : "Standard MetaMask signing active"}
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={useSessionKey}
          onClick={() => setUseSessionKey(!useSessionKey)}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors ${
            useSessionKey
              ? "border-cipher-500/60 bg-cipher-500/25"
              : "border-slate-700 bg-slate-800"
          }`}
        >
          <span
            className={`pointer-events-none inline-block h-4 w-4 translate-y-0.5 rounded-full transition-transform ${
              useSessionKey
                ? "translate-x-5 bg-cipher-400"
                : "translate-x-1 bg-slate-400"
            }`}
          />
        </button>
      </div>

      {!isConnected ? (
        <div className="mt-4 rounded-xl border border-dashed border-slate-800 bg-obsidian-950/60 p-4 text-center">
          <p className="font-mono text-xs text-slate-400">
            Connect wallet to generate a browser-local ephemeral keypair.
          </p>
        </div>
      ) : (
        <div className="mt-4 space-y-3.5">
          {/* Ephemeral address */}
          <div className="rounded-xl border border-slate-800/80 bg-obsidian-950/80 p-3">
            <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-slate-400">
              <span>Session Address</span>
              <span className="text-cipher-400">localStorage</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-slate-100">
                {sessionAddress ? truncateAddress(sessionAddress) : "Generating..."}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy()}
                disabled={!sessionAddress}
                className="inline-flex items-center gap-1 rounded border border-slate-800 bg-obsidian-900 px-2 py-1 font-mono text-[11px] text-slate-300 transition hover:border-slate-700 hover:text-white"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-cipher-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Gas balance telemetry */}
          <div className="rounded-xl border border-slate-800/80 bg-obsidian-950/80 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
                Gas Tank
              </span>
              <span className="font-mono font-semibold text-slate-100">
                {formattedSessionBalance} ETH
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-all duration-500 ${
                  isSessionFunded ? "bg-cipher-400" : "bg-vault-400"
                }`}
                style={{ width: `${fillPercent}%` }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-slate-400">
              <span>
                Target: {formatEther(DEFAULT_SESSION_TOP_UP)} ETH
              </span>
              <span className={isSessionFunded ? "text-cipher-400" : "text-vault-400"}>
                {isSessionFunded ? "FUNDED" : "AUTO-FUNDS ON JOIN/CREATE"}
              </span>
            </div>
          </div>

          {/* On-chain delegation badge */}
          <div
            className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 font-mono text-xs ${
              isSessionAuthorizedOnChain
                ? "border-cipher-500/35 bg-cipher-500/10 text-cipher-400"
                : "border-slate-800 bg-obsidian-950/80 text-slate-400"
            }`}
          >
            {isSessionAuthorizedOnChain ? (
              <>
                <ShieldCheck className="h-4 w-4 shrink-0 text-cipher-400" />
                <span>Delegated on VaultHeist contract</span>
              </>
            ) : (
              <>
                <ShieldAlert className="h-4 w-4 shrink-0 text-vault-400" />
                <span>
                  {isDeployed
                    ? "Registers automatically on create/join"
                    : "Awaiting VaultHeist deployment"}
                </span>
              </>
            )}
          </div>

          {/* Actions */}
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void handleManualFund()}
              disabled={isFunding || !sessionAddress}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-vault-500/40 bg-vault-500/10 px-3 py-2 font-mono text-xs font-medium text-vault-300 transition hover:border-vault-400/70 hover:bg-vault-500/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Fuel className="h-3.5 w-3.5" />
              <span>{isFunding ? "Topping Up..." : "Top Up 0.005"}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onRotateKey();
                setPanelNotice("Rotated ephemeral keypair.");
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-obsidian-950 px-3 py-2 font-mono text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Rotate Key</span>
            </button>
          </div>

          {panelNotice && (
            <p className="rounded-lg border border-slate-800 bg-obsidian-950 px-3 py-2 font-mono text-[11px] text-slate-300">
              {panelNotice}
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
