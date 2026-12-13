"use client";

import Link from "next/link";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { AlertTriangle, KeyRound, ShieldCheck, Vault } from "lucide-react";
import { useAccount, useSwitchChain } from "wagmi";
import {
  ACTIVE_CHAIN,
  CHAIN_CONFIG_ERROR,
  WALLETCONNECT_CONFIG,
} from "@/lib/wagmi";

interface HeistHeaderProps {
  useSessionKey: boolean;
  isSessionFunded: boolean;
  isSessionAuthorizedOnChain: boolean;
}

export function HeistHeader({
  useSessionKey,
  isSessionFunded,
  isSessionAuthorizedOnChain,
}: HeistHeaderProps) {
  const { isConnected, chainId: walletChainId } = useAccount();
  const { switchChain, isPending: isSwitchingChain } = useSwitchChain();
  const activeChain = ACTIVE_CHAIN;

  const isWrongNetwork =
    isConnected && !CHAIN_CONFIG_ERROR && walletChainId !== activeChain.id;

  const sessionReady =
    isConnected &&
    !isWrongNetwork &&
    useSessionKey &&
    isSessionFunded &&
    isSessionAuthorizedOnChain;

  const connectedNetworkLabel =
    walletChainId === 1
      ? "Ethereum Mainnet (#1)"
      : walletChainId !== undefined
        ? `Chain #${walletChainId}`
        : "Unknown Network";

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-obsidian-950/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6 lg:px-8">
          <Link href="/" className="group flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-vault-500/40 bg-vault-500/10 text-vault-400 shadow-vault-glow transition group-hover:border-vault-400/70">
              <Vault className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-display text-lg font-bold tracking-tight text-slate-50">
                  VAULT HEIST
                </span>
                <span className="rounded border border-cipher-500/35 bg-cipher-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-cipher-400">
                  FHEVM
                </span>
              </div>
              <p className="font-mono text-[11px] uppercase tracking-widest text-slate-400">
                Confidential Tactical Bidding
              </p>
            </div>
          </Link>

          <div className="flex items-center gap-3">
            <div
              className={`hidden items-center gap-2 rounded-lg border px-3 py-1.5 font-mono text-xs md:flex ${
                isWrongNetwork
                  ? "border-rose-500/50 bg-rose-500/15 text-rose-300"
                  : "border-slate-800 bg-obsidian-900/90 text-slate-300"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  isWrongNetwork ? "bg-rose-400" : "bg-vault-400"
                }`}
              />
              {isWrongNetwork ? (
                <span>Wrong Network ({connectedNetworkLabel})</span>
              ) : (
                <>
                  <span>{activeChain.name}</span>
                  <span className="text-slate-500">#{activeChain.id}</span>
                </>
              )}
            </div>

            <div
              className={`hidden items-center gap-2 rounded-lg border px-3 py-1.5 font-mono text-xs sm:flex ${
                sessionReady
                  ? "border-cipher-500/40 bg-cipher-500/10 text-cipher-400"
                  : useSessionKey && isConnected
                    ? "border-vault-500/40 bg-vault-500/10 text-vault-400"
                    : "border-slate-800 bg-obsidian-900/90 text-slate-400"
              }`}
            >
              {useSessionKey ? (
                <KeyRound className="h-3.5 w-3.5" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              <span>
                {!isConnected
                  ? "SIGNER IDLE"
                  : isWrongNetwork
                    ? "TX BLOCKED"
                    : sessionReady
                      ? "ZERO-POPUP ARMED"
                      : useSessionKey
                        ? "SESSION STANDBY"
                        : "WALLET SIGNING"}
              </span>
            </div>

            <ConnectButton showBalance={false} chainStatus="icon" />
          </div>
        </div>
      </header>

      {CHAIN_CONFIG_ERROR && (
        <div className="border-b border-rose-500/40 bg-rose-950/70 px-4 py-3 text-xs text-rose-200">
          <div className="mx-auto flex max-w-7xl items-center gap-2.5 font-mono">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{CHAIN_CONFIG_ERROR}</span>
          </div>
        </div>
      )}

      {isWrongNetwork && (
        <div
          role="alert"
          className="border-b border-rose-500/50 bg-rose-950/80 px-4 py-3 text-xs text-rose-100"
        >
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 font-mono">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>
                Connected to <strong>{connectedNetworkLabel}</strong>. All transactions,
                session funding, and FHE decryptions are blocked to protect your funds.
                Switch to <strong>{activeChain.name} (#{activeChain.id})</strong>.
              </span>
            </div>
            <button
              type="button"
              disabled={isSwitchingChain}
              onClick={() => switchChain({ chainId: activeChain.id })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500 px-3.5 py-1.5 font-mono text-xs font-bold text-white transition hover:bg-rose-400 disabled:opacity-60"
            >
              <span>
                {isSwitchingChain
                  ? "Switching..."
                  : `Switch to ${activeChain.name}`}
              </span>
            </button>
          </div>
        </div>
      )}

      {!WALLETCONNECT_CONFIG.enabled && WALLETCONNECT_CONFIG.warning && (
        <div className="border-b border-amber-500/35 bg-amber-950/60 px-4 py-2 text-[11px] text-amber-200">
          <div className="mx-auto flex max-w-7xl items-center gap-2 font-mono">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>{WALLETCONNECT_CONFIG.warning}</span>
          </div>
        </div>
      )}
    </>
  );
}
