"use client";

import Link from "next/link";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { KeyRound, ShieldCheck, Vault } from "lucide-react";
import { useAccount, useChainId } from "wagmi";
import { getChainById } from "@/lib/wagmi";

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
  const { isConnected } = useAccount();
  const chainId = useChainId();
  const activeChain = getChainById(chainId);

  const sessionReady =
    isConnected && useSessionKey && isSessionFunded && isSessionAuthorizedOnChain;

  return (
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
          <div className="hidden items-center gap-2 rounded-lg border border-slate-800 bg-obsidian-900/90 px-3 py-1.5 font-mono text-xs text-slate-300 md:flex">
            <span className="h-2 w-2 rounded-full bg-vault-400" />
            <span>{activeChain.name}</span>
            <span className="text-slate-500">#{activeChain.id}</span>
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
  );
}
