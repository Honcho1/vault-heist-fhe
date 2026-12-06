"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Bot,
  Clock,
  Lock,
  Play,
  RefreshCw,
  Users,
} from "lucide-react";
import { useAccount } from "wagmi";
import type { VaultMatch } from "@/hooks/useVaultLobbies";

type LobbyTab = "open" | "active" | "all";

interface LobbyListProps {
  matches: VaultMatch[];
  openMultiplayerMatches: VaultMatch[];
  activeMatches: VaultMatch[];
  isDeployed: boolean;
  isLoading: boolean;
  isFetching: boolean;
  pendingMatchId: bigint | null;
  onRefresh: () => void;
  onJoinMatch: (matchId: bigint) => Promise<void>;
  onStartMatch: (matchId: bigint) => Promise<void>;
}

function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function StatusBadge({ status }: { status: 0 | 1 | 2 }) {
  if (status === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-vault-500/40 bg-vault-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-vault-400">
        <Clock className="h-3 w-3" />
        WAITING
      </span>
    );
  }
  if (status === 1) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-cipher-500/40 bg-cipher-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-cipher-400">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cipher-400" />
        ACTIVE
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-800/70 px-2.5 py-0.5 font-mono text-[11px] font-medium text-slate-400">
      <Lock className="h-3 w-3" />
      FINISHED
    </span>
  );
}

export function LobbyList({
  matches,
  openMultiplayerMatches,
  activeMatches,
  isDeployed,
  isLoading,
  isFetching,
  pendingMatchId,
  onRefresh,
  onJoinMatch,
  onStartMatch,
}: LobbyListProps) {
  const { address, isConnected } = useAccount();
  const [activeTab, setActiveTab] = useState<LobbyTab>("open");

  const visibleMatches = useMemo(() => {
    if (activeTab === "open") return openMultiplayerMatches;
    if (activeTab === "active") return activeMatches;
    return matches;
  }, [activeTab, openMultiplayerMatches, activeMatches, matches]);

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-obsidian-900/90 p-5 shadow-xl backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Join Open Lobby
          </h2>
          <p className="font-mono text-xs text-slate-400">
            Live lobbies &amp; active heists read from VaultHeist
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-xl border border-slate-800 bg-obsidian-950 p-1 font-mono text-xs">
            <button
              type="button"
              onClick={() => setActiveTab("open")}
              className={`rounded-lg px-2.5 py-1 transition ${
                activeTab === "open"
                  ? "bg-vault-500/20 text-vault-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Open ({openMultiplayerMatches.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("active")}
              className={`rounded-lg px-2.5 py-1 transition ${
                activeTab === "active"
                  ? "bg-cipher-500/20 text-cipher-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Active ({activeMatches.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("all")}
              className={`rounded-lg px-2.5 py-1 transition ${
                activeTab === "all"
                  ? "bg-slate-800 text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              All ({matches.length})
            </button>
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={!isDeployed || isFetching}
            title="Refresh lobbies"
            className="rounded-xl border border-slate-800 bg-obsidian-950 p-2 text-slate-400 transition hover:border-slate-700 hover:text-slate-200 disabled:opacity-40"
          >
            <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {!isDeployed ? (
        <div className="mt-5 rounded-xl border border-dashed border-slate-800 bg-obsidian-950/70 p-8 text-center">
          <p className="font-display text-sm font-medium text-slate-200">
            No VaultHeist contract configured for this network yet
          </p>
          <p className="mt-1.5 font-mono text-xs text-slate-400">
            Deploy contracts with{" "}
            <code className="text-vault-400">npm run deploy:sepolia</code> or{" "}
            <code className="text-vault-400">npm run deploy:localhost</code>, or set{" "}
            <code className="text-cipher-400">NEXT_PUBLIC_VAULT_HEIST_ADDRESS</code>.
          </p>
        </div>
      ) : isLoading ? (
        <div className="mt-4 space-y-3">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-20 animate-pulse rounded-xl border border-slate-800/80 bg-obsidian-950/70"
            />
          ))}
        </div>
      ) : visibleMatches.length === 0 ? (
        <div className="mt-5 rounded-xl border border-dashed border-slate-800 bg-obsidian-950/70 p-8 text-center">
          <p className="font-display text-sm font-medium text-slate-200">
            {activeTab === "open"
              ? "No open multiplayer lobbies right now"
              : activeTab === "active"
                ? "No active heists in progress"
                : "No matches created yet"}
          </p>
          <p className="mt-1 font-mono text-xs text-slate-400">
            Launch an Instant Solo Heist vs. Shadow Bot or open a 2–4 player lobby above.
          </p>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {visibleMatches.map((match) => {
            const lowerUser = address?.toLowerCase();
            const isCreator =
              Boolean(lowerUser) && match.creator.toLowerCase() === lowerUser;
            const isJoined =
              Boolean(lowerUser) &&
              match.players.some((p) => p.toLowerCase() === lowerUser);
            const isFull = match.players.length >= 4;
            const isBusy = pendingMatchId === match.id;
            const canJoin =
              match.status === 0 && !match.vsShadowBot && !isJoined && !isFull;
            const canStart =
              match.status === 0 &&
              !match.vsShadowBot &&
              isCreator &&
              match.players.length >= 2;

            return (
              <div
                key={match.id.toString()}
                className="flex flex-col justify-between gap-4 rounded-xl border border-slate-800/90 bg-obsidian-950/85 p-4 transition hover:border-slate-700 sm:flex-row sm:items-center"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-bold text-slate-100">
                      HEIST #{match.id.toString().padStart(3, "0")}
                    </span>
                    <StatusBadge status={match.status} />
                    <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-obsidian-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                      {match.vsShadowBot ? (
                        <>
                          <Bot className="h-3 w-3 text-vault-400" />
                          <span>VS SHADOW BOT</span>
                        </>
                      ) : (
                        <>
                          <Users className="h-3 w-3 text-cipher-400" />
                          <span>MULTIPLAYER</span>
                        </>
                      )}
                    </span>
                    {isJoined && (
                      <span className="rounded border border-cipher-500/35 bg-cipher-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-cipher-400">
                        JOINED
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-slate-400">
                    <span>
                      Host:{" "}
                      <span className="text-slate-200">{shortAddr(match.creator)}</span>
                    </span>
                    <span>
                      Crew:{" "}
                      <span className="text-slate-200">
                        {match.players.length}/{match.vsShadowBot ? 2 : 4}
                      </span>
                    </span>
                    {match.status === 1 && (
                      <span>
                        Turn:{" "}
                        <span className="text-cipher-400">{match.currentTurn}/5</span>
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {canJoin && (
                    <button
                      type="button"
                      disabled={!isConnected || isBusy}
                      onClick={() => void onJoinMatch(match.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-cipher-500 px-4 py-2 font-mono text-xs font-semibold text-obsidian-950 transition hover:bg-cipher-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span>{isBusy ? "Joining..." : "Join Lobby"}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {canStart && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onStartMatch(match.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-vault-500/50 bg-vault-500/15 px-3.5 py-2 font-mono text-xs font-semibold text-vault-300 transition hover:bg-vault-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{isBusy ? "Starting..." : "Start Heist"}</span>
                    </button>
                  )}

                  {match.status !== 0 && (
                    <Link
                      href={`/match/${match.id.toString()}`}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-obsidian-900 px-3.5 py-2 font-mono text-xs font-medium text-slate-200 transition hover:border-vault-500/50 hover:text-vault-300"
                    >
                      <span>{match.status === 1 ? "Enter Vault" : "View Result"}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
