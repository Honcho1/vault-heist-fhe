"use client";

import { use, useMemo } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Bot, Lock, Shield, Users } from "lucide-react";
import { useChainId, usePublicClient } from "wagmi";
import { HeistHeader } from "@/components/HeistHeader";
import { useSessionSigner } from "@/hooks/useSessionSigner";
import { VAULT_HEIST_ABI } from "@/lib/contracts";
import { getChainById, getVaultHeistAddress, isContractDeployed } from "@/lib/wagmi";

export default function MatchBriefingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const chainId = useChainId();
  const activeChain = getChainById(chainId);
  const publicClient = usePublicClient({ chainId: activeChain.id });
  const vaultHeistAddress = getVaultHeistAddress(activeChain.id);
  const isDeployed = isContractDeployed(vaultHeistAddress);
  const session = useSessionSigner();

  const matchId = useMemo(() => {
    try {
      const parsed = BigInt(id);
      return parsed > 0n ? parsed : null;
    } catch {
      return null;
    }
  }, [id]);

  const matchQuery = useQuery({
    queryKey: ["vault-match-briefing", activeChain.id, vaultHeistAddress, id],
    enabled: Boolean(publicClient && isDeployed && matchId !== null),
    queryFn: async () => {
      if (!publicClient || matchId === null) return null;
      const m = await publicClient.readContract({
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "getMatch",
        args: [matchId],
      });
      return {
        id: m[0],
        creator: m[1],
        currentTurn: Number(m[2]),
        status: Number(m[3]),
        vsShadowBot: m[4],
        turnDeadline: m[5],
        players: m[6],
      };
    },
  });

  const vaultsQuery = useQuery({
    queryKey: [
      "vault-match-vaults",
      activeChain.id,
      vaultHeistAddress,
      id,
      matchQuery.data?.currentTurn,
    ],
    enabled: Boolean(
      publicClient &&
        isDeployed &&
        matchId !== null &&
        matchQuery.data &&
        matchQuery.data.currentTurn >= 1
    ),
    queryFn: async () => {
      if (!publicClient || matchId === null || !matchQuery.data) return null;
      const v = await publicClient.readContract({
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "getTurnVaults",
        args: [matchId, matchQuery.data.currentTurn],
      });
      return {
        publicVaults: v[0],
        mysteryVaultHandle: v[1],
      };
    },
  });

  const match = matchQuery.data;

  return (
    <div className="heist-grid-bg min-h-screen">
      <HeistHeader
        useSessionKey={session.useSessionKey}
        isSessionFunded={session.isSessionFunded}
        isSessionAuthorizedOnChain={session.isSessionAuthorizedOnChain}
      />

      <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <Link
          href="/"
          className="inline-flex items-center gap-2 rounded-xl border border-slate-800 bg-obsidian-900/90 px-3.5 py-2 font-mono text-xs text-slate-300 transition hover:border-slate-700 hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to Command Lobby</span>
        </Link>

        <section className="mt-6 rounded-3xl border border-slate-800/90 bg-obsidian-900/90 p-6 shadow-2xl backdrop-blur sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-5">
            <div>
              <div className="font-mono text-xs uppercase tracking-widest text-vault-400">
                Heist Briefing Room
              </div>
              <h1 className="mt-1 font-display text-2xl font-bold text-slate-50">
                Vault Heist #{id}
              </h1>
            </div>

            <div className="flex items-center gap-2 font-mono text-xs">
              <span className="rounded-lg border border-cipher-500/40 bg-cipher-500/10 px-3 py-1.5 text-cipher-400">
                {session.useSessionKey && session.isSessionAuthorizedOnChain
                  ? "SESSION KEY ARMED"
                  : "WALLET SIGNER"}
              </span>
            </div>
          </div>

          {!isDeployed || matchId === null ? (
            <p className="mt-6 font-mono text-sm text-slate-400">
              {matchId === null
                ? "Invalid match ID."
                : "VaultHeist contract is not deployed on this network yet."}
            </p>
          ) : matchQuery.isLoading ? (
            <div className="mt-6 h-32 animate-pulse rounded-2xl border border-slate-800 bg-obsidian-950/70" />
          ) : !match ? (
            <p className="mt-6 font-mono text-sm text-slate-400">
              Match #{id} was not found on-chain.
            </p>
          ) : (
            <div className="mt-6 space-y-6">
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="rounded-2xl border border-slate-800 bg-obsidian-950/85 p-4 font-mono">
                  <div className="text-[11px] text-slate-400">MODE</div>
                  <div className="mt-1.5 flex items-center gap-2 text-sm font-semibold text-slate-100">
                    {match.vsShadowBot ? (
                      <>
                        <Bot className="h-4 w-4 text-vault-400" />
                        <span>Solo vs Shadow Bot</span>
                      </>
                    ) : (
                      <>
                        <Users className="h-4 w-4 text-cipher-400" />
                        <span>Multiplayer</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="rounded-2xl border border-slate-800 bg-obsidian-950/85 p-4 font-mono">
                  <div className="text-[11px] text-slate-400">TURN PROGRESS</div>
                  <div className="mt-1.5 text-sm font-semibold text-cipher-400">
                    Turn {match.currentTurn} / 5
                  </div>
                </div>

                <div className="rounded-2xl border border-slate-800 bg-obsidian-950/85 p-4 font-mono">
                  <div className="text-[11px] text-slate-400">CREW COUNT</div>
                  <div className="mt-1.5 text-sm font-semibold text-slate-100">
                    {match.players.length} Operatives
                  </div>
                </div>
              </div>

              {vaultsQuery.data && (
                <div className="grid gap-4 sm:grid-cols-3">
                  <div className="rounded-2xl border border-slate-800 bg-obsidian-950/85 p-5">
                    <div className="font-mono text-xs text-slate-400">VAULT 01</div>
                    <div className="mt-2 font-display text-2xl font-bold text-vault-400">
                      {vaultsQuery.data.publicVaults[0]} Gold
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-slate-400">
                      Public Target
                    </p>
                  </div>

                  <div className="rounded-2xl border border-slate-800 bg-obsidian-950/85 p-5">
                    <div className="font-mono text-xs text-slate-400">VAULT 02</div>
                    <div className="mt-2 font-display text-2xl font-bold text-vault-400">
                      {vaultsQuery.data.publicVaults[1]} Gold
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-slate-400">
                      Public Target
                    </p>
                  </div>

                  <div className="rounded-2xl border border-cipher-500/40 bg-cipher-500/10 p-5">
                    <div className="flex items-center justify-between font-mono text-xs text-cipher-400">
                      <span>VAULT 03 // MYSTERY</span>
                      <Lock className="h-3.5 w-3.5" />
                    </div>
                    <div className="mt-2 font-display text-2xl font-bold text-cipher-300">
                      [ENCRYPTED]
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px] text-cipher-400/80">
                      Handle: {vaultsQuery.data.mysteryVaultHandle}
                    </p>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-3 rounded-2xl border border-slate-800 bg-obsidian-950/80 p-4 font-mono text-xs text-slate-300">
                <Shield className="h-4 w-4 shrink-0 text-cipher-400" />
                <span>
                  Turn bidding board, Scanner FHE decryption, and Shadow Bot round
                  resolution connect here using <code className="text-cipher-400">useSessionSigner</code>.
                </span>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
