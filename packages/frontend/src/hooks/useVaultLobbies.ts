"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useChainId, usePublicClient } from "wagmi";
import { VAULT_HEIST_ABI, type EvmAddress } from "@/lib/contracts";
import {
  getChainById,
  getVaultHeistAddress,
  isContractDeployed,
} from "@/lib/wagmi";

export type MatchStatusCode = 0 | 1 | 2;

export interface VaultMatch {
  id: bigint;
  creator: EvmAddress;
  currentTurn: number;
  status: MatchStatusCode;
  vsShadowBot: boolean;
  turnDeadline: bigint;
  players: readonly EvmAddress[];
}

const MAX_RECENT_MATCHES = 20n;

export function useVaultLobbies() {
  const chainId = useChainId();
  const activeChain = useMemo(() => getChainById(chainId), [chainId]);
  const publicClient = usePublicClient({ chainId: activeChain.id });

  const vaultHeistAddress = useMemo(
    () => getVaultHeistAddress(activeChain.id),
    [activeChain.id]
  );
  const isDeployed = isContractDeployed(vaultHeistAddress);

  const query = useQuery({
    queryKey: ["vault-lobbies", activeChain.id, vaultHeistAddress],
    enabled: Boolean(publicClient) && isDeployed,
    refetchInterval: 8000,
    queryFn: async (): Promise<{ nextMatchId: bigint; matches: VaultMatch[] }> => {
      if (!publicClient || !isDeployed) {
        return { nextMatchId: 1n, matches: [] };
      }

      const nextMatchId = await publicClient.readContract({
        address: vaultHeistAddress,
        abi: VAULT_HEIST_ABI,
        functionName: "nextMatchId",
      });

      if (nextMatchId <= 1n) {
        return { nextMatchId, matches: [] };
      }

      const latestId = nextMatchId - 1n;
      const earliestId =
        latestId > MAX_RECENT_MATCHES ? latestId - MAX_RECENT_MATCHES + 1n : 1n;

      const matchIds: bigint[] = [];
      for (let id = latestId; id >= earliestId; id--) {
        matchIds.push(id);
      }

      const rawMatches = await Promise.all(
        matchIds.map((id) =>
          publicClient.readContract({
            address: vaultHeistAddress,
            abi: VAULT_HEIST_ABI,
            functionName: "getMatch",
            args: [id],
          })
        )
      );

      const matches: VaultMatch[] = rawMatches.map((m) => ({
        id: m[0],
        creator: m[1],
        currentTurn: Number(m[2]),
        status: Number(m[3]) as MatchStatusCode,
        vsShadowBot: m[4],
        turnDeadline: m[5],
        players: m[6],
      }));

      return { nextMatchId, matches };
    },
  });

  const matches = useMemo(() => query.data?.matches ?? [], [query.data]);

  const openMultiplayerMatches = useMemo(
    () => matches.filter((m) => m.status === 0 && !m.vsShadowBot),
    [matches]
  );

  const activeMatches = useMemo(
    () => matches.filter((m) => m.status === 1),
    [matches]
  );

  return {
    matches,
    openMultiplayerMatches,
    activeMatches,
    nextMatchId: query.data?.nextMatchId ?? 1n,
    isDeployed,
    vaultHeistAddress,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}
