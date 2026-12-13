"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  Copy,
  Fuel,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Zap,
} from "lucide-react";
import { formatEther } from "viem";
import { useAccount } from "wagmi";
import {
  DEFAULT_SESSION_TOP_UP,
  type FundSessionResult,
} from "@/hooks/useSessionSigner";
import type { EvmAddress } from "@/lib/contracts";
import {
  isBoundConfirmationValid,
  type BoundConfirmationContext,
  type DelegationStatus,
  type PendingSessionOperation,
  type RetiredSessionKeySummary,
  type RevocationResult,
  type SafeRotationResult,
  type SweepResult,
} from "@/lib/sessionLifecycle";

interface SessionKeyPanelProps {
  sessionAddress: EvmAddress | null;
  useSessionKey: boolean;
  setUseSessionKey: (enabled: boolean) => void;
  sessionBalance: bigint | null;
  formattedSessionBalance: string;
  isSessionFunded: boolean;
  isSessionAuthorizedOnChain: boolean;
  onChainSessionKey?: EvmAddress | null;
  delegationStatus?: DelegationStatus;
  expectedChainId?: number;
  storageError?: string | null;
  archiveError?: string | null;
  webLocksAvailable?: boolean;
  unresolvedOperations?: PendingSessionOperation[];
  retiredKeys?: RetiredSessionKeySummary[];
  isWrongNetwork?: boolean;
  isFunding: boolean;
  isRevoking?: boolean;
  isSweeping?: boolean;
  isRotating?: boolean;
  isOperationBusy?: boolean;
  isDeployed: boolean;
  onFundSession: () => Promise<FundSessionResult>;
  onRevokeKey?: () => Promise<RevocationResult>;
  onSweepFunds?: (userConfirmed: boolean) => Promise<SweepResult>;
  onSweepRetiredKey?: (
    retiredAddress: EvmAddress,
    userConfirmed: boolean
  ) => Promise<SweepResult>;
  onAcknowledgePendingOp?: (params: {
    operationId: string;
    sessionAddress: EvmAddress;
    userConfirmed: boolean;
  }) => Promise<void>;
  onRotateKey: (options?: {
    allowDustDiscard?: boolean;
  }) => Promise<SafeRotationResult>;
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
  onChainSessionKey = null,
  delegationStatus,
  expectedChainId,
  storageError = null,
  archiveError = null,
  webLocksAvailable = true,
  unresolvedOperations = [],
  retiredKeys = [],
  isWrongNetwork = false,
  isFunding,
  isRevoking = false,
  isSweeping = false,
  isRotating = false,
  isOperationBusy = false,
  isDeployed,
  onFundSession,
  onRevokeKey,
  onSweepFunds,
  onSweepRetiredKey,
  onAcknowledgePendingOp,
  onRotateKey,
  onRefreshStatus,
}: SessionKeyPanelProps) {
  const { address, isConnected, chainId: walletChainId } = useAccount();
  const activeChainId = expectedChainId ?? walletChainId ?? null;

  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [acknowledgingId, setAcknowledgingId] = useState<string | null>(null);
  const [confirmAckOp, setConfirmAckOp] = useState<{
    account: EvmAddress;
    chainId: number;
    sessionAddress: EvmAddress;
    operationId: string;
  } | null>(null);
  const [confirmSweepCtx, setConfirmSweepCtx] =
    useState<BoundConfirmationContext | null>(null);
  const [confirmDustCtx, setConfirmDustCtx] =
    useState<BoundConfirmationContext | null>(null);
  const [confirmRetiredSweep, setConfirmRetiredSweep] = useState<{
    account: EvmAddress;
    chainId: number;
    retiredAddress: EvmAddress;
  } | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  // Reset confirmation prompts and stale status immediately on account, chain, or session key switch
  useEffect(() => {
    setConfirmSweepCtx(null);
    setConfirmDustCtx(null);
    setConfirmRetiredSweep(null);
    setConfirmAckOp(null);
    setPanelNotice(null);
    setPanelError(null);
  }, [address, activeChainId, sessionAddress]);

  const sessionActionsDisabled = !webLocksAvailable || Boolean(storageError);

  const busy =
    isFunding || isRevoking || isSweeping || isRotating || isOperationBusy;
  const hasAnyBalance = sessionBalance !== null && sessionBalance > 0n;

  const effectiveDelegation: DelegationStatus =
    delegationStatus ??
    (isSessionAuthorizedOnChain
      ? "local_authorized"
      : onChainSessionKey &&
          onChainSessionKey !== "0x0000000000000000000000000000000000000000"
        ? "other_authorized"
        : "none");

  const canRevokeOnChain =
    effectiveDelegation === "local_authorized" ||
    effectiveDelegation === "other_authorized";

  const sweepConfirmedForCurrent = isBoundConfirmationValid(confirmSweepCtx, {
    account: address,
    chainId: activeChainId,
    sessionAddress,
  });

  const dustConfirmedForCurrent = isBoundConfirmationValid(confirmDustCtx, {
    account: address,
    chainId: activeChainId,
    sessionAddress,
  });

  const fundedRetiredKeys = retiredKeys.filter(
    (entry) => entry.balance !== null && entry.balance > 0n
  );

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
    setPanelError(null);
    try {
      const res = await onFundSession();
      if (res.funded) {
        setPanelNotice("Session key topped up with ~0.005 ETH.");
      }
    } catch (err) {
      setPanelError(
        err instanceof Error ? err.message : "Top-up cancelled or failed."
      );
    }
  };

  const handleRevoke = async () => {
    if (!onRevokeKey) return;
    setPanelNotice(null);
    setPanelError(null);
    try {
      const res = await onRevokeKey();
      setPanelNotice(
        res.alreadyRevoked
          ? "Session key is already revoked on-chain (0x0). Zero-popup mode disabled."
          : "On-chain delegation revoked & verified (sessionKeyOf = 0x0). Any remaining local key material preserved for fund recovery."
      );
    } catch (err) {
      setPanelError(
        err instanceof Error
          ? err.message
          : "On-chain revocation failed. Existing session key preserved."
      );
    }
  };

  const handleConfirmedSweep = async () => {
    if (!onSweepFunds || !sweepConfirmedForCurrent) return;
    setPanelNotice(null);
    setPanelError(null);
    try {
      const res = await onSweepFunds(true);
      setConfirmSweepCtx(null);
      setConfirmDustCtx(null);
      setPanelNotice(
        `Swept ${Number(formatEther(res.amountSwept)).toFixed(5)} ETH back to ${truncateAddress(res.recipient)}.`
      );
    } catch (err) {
      setPanelError(
        err instanceof Error
          ? err.message
          : "ETH sweep failed. Existing session key preserved."
      );
    }
  };

  const handleConfirmedRetiredSweep = async (retiredAddr: EvmAddress) => {
    if (
      !onSweepRetiredKey ||
      !address ||
      activeChainId === null ||
      !confirmRetiredSweep ||
      confirmRetiredSweep.account.toLowerCase() !== address.toLowerCase() ||
      confirmRetiredSweep.chainId !== activeChainId ||
      confirmRetiredSweep.retiredAddress.toLowerCase() !==
        retiredAddr.toLowerCase()
    ) {
      return;
    }

    setPanelNotice(null);
    setPanelError(null);
    try {
      const res = await onSweepRetiredKey(retiredAddr, true);
      setConfirmRetiredSweep(null);
      setPanelNotice(
        `Recovered ${Number(formatEther(res.amountSwept)).toFixed(5)} ETH from retired wallet ${truncateAddress(retiredAddr)} to ${truncateAddress(res.recipient)}.`
      );
    } catch (err) {
      setPanelError(
        err instanceof Error
          ? err.message
          : "Retired session wallet sweep failed. Key preserved."
      );
    }
  };

  const handleSafeRotate = async (allowDustDiscard = false) => {
    if (!address || activeChainId === null || !sessionAddress) return;
    setPanelNotice(null);
    setPanelError(null);
    try {
      const res = await onRotateKey({ allowDustDiscard });
      if (res.rotated) {
        setConfirmDustCtx(null);
        setConfirmSweepCtx(null);
        setPanelNotice(
          `Rotated safely to new ephemeral key ${truncateAddress(res.newAddress)}${
            res.revocationHash ? " (previous delegation revoked on-chain)" : ""
          }.`
        );
      } else if (res.reason === "funds_remaining_sweep_required") {
        setConfirmSweepCtx({
          account: address,
          chainId: activeChainId,
          sessionAddress,
        });
        setPanelError(res.message);
      } else if (res.reason === "dust_confirmation_required") {
        setConfirmDustCtx({
          account: address,
          chainId: activeChainId,
          sessionAddress,
        });
        setPanelNotice(res.message);
      }
    } catch (err) {
      setPanelError(
        err instanceof Error
          ? err.message
          : "Safe key rotation failed. Existing session key preserved."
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
            {!webLocksAvailable
              ? "Disabled (browser Web Locks / secure context required)"
              : storageError
                ? "Disabled (browser storage unavailable)"
                : useSessionKey
                  ? "Uses ephemeral session key when funded"
                  : "Standard MetaMask signing active"}
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={useSessionKey}
          disabled={busy || sessionActionsDisabled}
          onClick={() => setUseSessionKey(!useSessionKey)}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border transition-colors disabled:opacity-50 ${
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
          {storageError && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/45 bg-amber-950/35 px-3 py-2.5 font-mono text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="break-words">{storageError}</span>
            </div>
          )}

          {archiveError && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/45 bg-rose-950/35 px-3 py-2.5 font-mono text-[11px] text-rose-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span className="break-words">{archiveError}</span>
            </div>
          )}

          {/* Ephemeral address */}
          <div className="rounded-xl border border-slate-800/80 bg-obsidian-950/80 p-3">
            <div className="flex items-center justify-between text-[11px] font-mono uppercase tracking-wider text-slate-400">
              <span>Session Address</span>
              <span className="text-cipher-400">Chain-scoped localStorage</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-slate-100">
                {sessionAddress
                  ? truncateAddress(sessionAddress)
                  : storageError
                    ? "Disabled (storage unavailable)"
                    : "Generating..."}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy()}
                disabled={!sessionAddress}
                className="inline-flex items-center gap-1 rounded border border-slate-800 bg-obsidian-900 px-2 py-1 font-mono text-[11px] text-slate-300 transition hover:border-slate-700 hover:text-white disabled:opacity-40"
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
                Gas Tank (Sepolia ETH)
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
              effectiveDelegation === "local_authorized"
                ? "border-cipher-500/35 bg-cipher-500/10 text-cipher-400"
                : effectiveDelegation === "other_authorized"
                  ? "border-rose-500/45 bg-rose-500/10 text-rose-300"
                  : "border-slate-800 bg-obsidian-950/80 text-slate-400"
            }`}
          >
            {effectiveDelegation === "local_authorized" ? (
              <>
                <ShieldCheck className="h-4 w-4 shrink-0 text-cipher-400" />
                <span>Delegated on VaultHeist contract</span>
              </>
            ) : effectiveDelegation === "other_authorized" && onChainSessionKey ? (
              <>
                <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
                <span>
                  Different session key delegated on-chain (
                  {truncateAddress(onChainSessionKey)})
                </span>
              </>
            ) : effectiveDelegation === "unknown" ? (
              <>
                <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
                <span>On-chain delegation status unverified (click Refresh)</span>
              </>
            ) : (
              <>
                <ShieldAlert className="h-4 w-4 shrink-0 text-vault-400" />
                <span>
                  {isDeployed
                    ? "Not delegated on-chain (registers on create/join)"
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
              disabled={
                busy ||
                !webLocksAvailable ||
                !sessionAddress ||
                isWrongNetwork ||
                !isDeployed
              }
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-vault-500/40 bg-vault-500/10 px-3 py-2 font-mono text-xs font-medium text-vault-300 transition hover:border-vault-400/70 hover:bg-vault-500/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Fuel className="h-3.5 w-3.5" />
              <span>{isFunding ? "Topping Up..." : "Top Up 0.005"}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleSafeRotate(false)}
              disabled={
                busy ||
                !webLocksAvailable ||
                !sessionAddress ||
                Boolean(archiveError) ||
                isWrongNetwork ||
                !isDeployed
              }
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-obsidian-950 px-3 py-2 font-mono text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRotating ? "animate-spin" : ""}`} />
              <span>{isRotating ? "Rotating..." : "Safe Rotate"}</span>
            </button>

            {onRevokeKey && (
              <button
                type="button"
                onClick={() => void handleRevoke()}
                disabled={
                  busy ||
                  !canRevokeOnChain ||
                  isWrongNetwork ||
                  !isDeployed
                }
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-xs font-medium text-rose-300 transition hover:border-rose-400/70 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <ShieldOff className="h-3.5 w-3.5" />
                <span>{isRevoking ? "Revoking..." : "Revoke On-Chain"}</span>
              </button>
            )}

            {onSweepFunds && (
              <button
                type="button"
                onClick={() => {
                  if (!address || activeChainId === null || !sessionAddress) return;
                  setPanelError(null);
                  setConfirmSweepCtx((prev) =>
                    prev ? null : { account: address, chainId: activeChainId, sessionAddress }
                  );
                }}
                disabled={
                  busy ||
                  !webLocksAvailable ||
                  !sessionAddress ||
                  !hasAnyBalance ||
                  isWrongNetwork ||
                  !address
                }
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-cipher-500/40 bg-cipher-500/10 px-3 py-2 font-mono text-xs font-medium text-cipher-300 transition hover:border-cipher-400/70 hover:bg-cipher-500/20 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                <span>{isSweeping ? "Sweeping..." : "Sweep ETH"}</span>
              </button>
            )}
          </div>

          {/* Explicit confirmation for ETH sweep */}
          {sweepConfirmedForCurrent && hasAnyBalance && address && onSweepFunds && (
            <div className="space-y-2 rounded-xl border border-cipher-500/45 bg-cipher-950/35 p-3 font-mono text-[11px] text-slate-200">
              <p>
                Confirm sweeping remaining ETH (minus estimated gas fee) back to
                your connected wallet{" "}
                <span className="text-cipher-300">{truncateAddress(address)}</span>.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || isWrongNetwork}
                  onClick={() => void handleConfirmedSweep()}
                  className="rounded-lg bg-cipher-500 px-3 py-1.5 font-bold text-obsidian-950 transition hover:bg-cipher-400 disabled:opacity-50"
                >
                  {isSweeping ? "Sweeping..." : "Confirm Sweep to Main Wallet"}
                </button>
                <button
                  type="button"
                  disabled={isSweeping}
                  onClick={() => setConfirmSweepCtx(null)}
                  className="rounded-lg border border-slate-700 bg-obsidian-950 px-3 py-1.5 text-slate-300 hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Explicit confirmation when only un-sweepable dust remains */}
          {dustConfirmedForCurrent && (
            <div className="space-y-2 rounded-xl border border-amber-500/45 bg-amber-950/35 p-3 font-mono text-[11px] text-amber-200">
              <p>
                Balance ({formattedSessionBalance} ETH) is below estimated gas cost and
                cannot be swept. Confirm discarding dust and revoking on-chain before
                generating a new key (old key archived locally for late recovery).
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || isWrongNetwork}
                  onClick={() => void handleSafeRotate(true)}
                  className="rounded-lg bg-amber-500 px-3 py-1.5 font-bold text-obsidian-950 transition hover:bg-amber-400 disabled:opacity-50"
                >
                  Revoke &amp; Rotate Anyway
                </button>
                <button
                  type="button"
                  disabled={isRotating}
                  onClick={() => setConfirmDustCtx(null)}
                  className="rounded-lg border border-slate-700 bg-obsidian-950 px-3 py-1.5 text-slate-300 hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Unresolved pending operation journal notices */}
          {unresolvedOperations.length > 0 && (
            <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-950/25 p-3 font-mono text-[11px] text-amber-200">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-amber-300">
                  Unresolved Session Operation ({unresolvedOperations.length})
                </span>
                <button
                  type="button"
                  disabled={!isConnected || refreshing}
                  onClick={() => void handleRefresh()}
                  className="rounded border border-amber-500/40 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/15 disabled:opacity-40"
                >
                  Re-check On-Chain Status
                </button>
              </div>
              <p className="text-[10px] text-amber-200/80">
                Missing receipt, RPC timeout, or an unrecorded hash does NOT prove cancellation. Check your wallet activity before proceeding; key material and rotation locks remain protected until resolved.
              </p>
              {unresolvedOperations.map((op) => {
                const isConfirmingAck = Boolean(
                  confirmAckOp &&
                    address &&
                    activeChainId !== null &&
                    confirmAckOp.account.toLowerCase() === address.toLowerCase() &&
                    confirmAckOp.chainId === activeChainId &&
                    confirmAckOp.sessionAddress.toLowerCase() ===
                      op.sessionAddress.toLowerCase() &&
                    confirmAckOp.operationId === op.operationId
                );

                return (
                  <div
                    key={op.operationId}
                    className="space-y-1.5 border-t border-amber-500/20 pt-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span>
                        {op.kind.toUpperCase()} ({op.status}) —{" "}
                        {truncateAddress(op.sessionAddress)}
                      </span>
                      {op.acknowledgedAt && (
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] text-amber-200">
                          ACKNOWLEDGED
                        </span>
                      )}
                    </div>
                    {op.lastError && (
                      <div className="break-words text-[10px] text-amber-300/85">
                        {op.lastError}
                      </div>
                    )}
                    {onAcknowledgePendingOp &&
                      address &&
                      activeChainId !== null &&
                      webLocksAvailable &&
                      !op.acknowledgedAt && (
                        isConfirmingAck ? (
                          <div className="space-y-1.5 rounded border border-amber-500/35 bg-obsidian-950/70 p-2 text-[10px]">
                            <p>
                              Confirm you inspected your wallet activity for{" "}
                              {truncateAddress(address)}. Acknowledging refreshes
                              on-chain status and keeps standard wallet signing
                              active without assuming this transaction failed.
                            </p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={
                                  busy ||
                                  isWrongNetwork ||
                                  acknowledgingId === op.operationId
                                }
                                onClick={async () => {
                                  setAcknowledgingId(op.operationId);
                                  setPanelError(null);
                                  try {
                                    await onAcknowledgePendingOp({
                                      operationId: op.operationId,
                                      sessionAddress: op.sessionAddress,
                                      userConfirmed: true,
                                    });
                                    setConfirmAckOp(null);
                                    setPanelNotice(
                                      "Acknowledged uncertain session operation. On-chain status refreshed and existing keys preserved."
                                    );
                                  } catch (err) {
                                    setPanelError(
                                      err instanceof Error
                                        ? err.message
                                        : "Failed to acknowledge pending operation."
                                    );
                                  } finally {
                                    setAcknowledgingId(null);
                                  }
                                }}
                                className="rounded bg-amber-500 px-2 py-1 font-bold text-obsidian-950 hover:bg-amber-400 disabled:opacity-50"
                              >
                                {acknowledgingId === op.operationId
                                  ? "Verifying..."
                                  : "Confirm Acknowledgment"}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmAckOp(null)}
                                className="rounded border border-slate-700 px-2 py-1 text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busy || isWrongNetwork}
                            onClick={() =>
                              setConfirmAckOp({
                                account: address,
                                chainId: activeChainId,
                                sessionAddress: op.sessionAddress,
                                operationId: op.operationId,
                              })
                            }
                            className="rounded border border-amber-500/40 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/15 disabled:opacity-45"
                          >
                            Acknowledge Uncertain Outcome
                          </button>
                        )
                      )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Retired keys with recoverable balance */}
          {fundedRetiredKeys.length > 0 && onSweepRetiredKey && address && activeChainId !== null && (
            <div className="space-y-2 rounded-xl border border-cipher-500/40 bg-cipher-950/25 p-3 font-mono text-[11px] text-slate-200">
              <div className="font-semibold text-cipher-300">
                Retired Session Wallets With Recoverable ETH
              </div>
              {fundedRetiredKeys.map((entry) => {
                const isConfirmingThis =
                  confirmRetiredSweep &&
                  confirmRetiredSweep.account.toLowerCase() === address.toLowerCase() &&
                  confirmRetiredSweep.chainId === activeChainId &&
                  confirmRetiredSweep.retiredAddress.toLowerCase() ===
                    entry.address.toLowerCase();

                return (
                  <div
                    key={entry.address}
                    className="flex flex-col gap-1.5 border-t border-slate-800 pt-2"
                  >
                    <div className="flex items-center justify-between">
                      <span>{truncateAddress(entry.address)}</span>
                      <span className="text-cipher-300">
                        {Number(formatEther(entry.balance ?? 0n)).toFixed(5)} ETH
                      </span>
                    </div>
                    {isConfirmingThis ? (
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy || isWrongNetwork}
                          onClick={() => void handleConfirmedRetiredSweep(entry.address)}
                          className="rounded bg-cipher-500 px-2.5 py-1 text-[10px] font-bold text-obsidian-950 hover:bg-cipher-400 disabled:opacity-50"
                        >
                          Confirm Recover to {truncateAddress(address)}
                        </button>
                        <button
                          type="button"
                          disabled={isSweeping}
                          onClick={() => setConfirmRetiredSweep(null)}
                          className="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={busy || !webLocksAvailable || isWrongNetwork}
                        onClick={() =>
                          setConfirmRetiredSweep({
                            account: address,
                            chainId: activeChainId,
                            retiredAddress: entry.address,
                          })
                        }
                        className="w-fit rounded border border-cipher-500/40 bg-cipher-500/10 px-2.5 py-1 text-[10px] text-cipher-300 hover:bg-cipher-500/20 disabled:opacity-50"
                      >
                        Sweep Retired ETH
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {panelNotice && (
            <p className="rounded-lg border border-cipher-500/35 bg-cipher-500/10 px-3 py-2 font-mono text-[11px] text-cipher-200">
              {panelNotice}
            </p>
          )}

          {panelError && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span className="break-words">{panelError}</span>
            </div>
          )}
        </div>
      )}

      {/* Mandatory User Security Disclosures */}
      <div className="mt-4 rounded-xl border border-slate-800/80 bg-obsidian-950/70 p-3 font-mono text-[10px] leading-relaxed text-slate-400">
        <div className="mb-1 font-semibold uppercase tracking-wider text-slate-300">
          Session Wallet Security Notice
        </div>
        <ul className="list-disc space-y-1 pl-4">
          <li>
            Intended solely as a <strong>low-balance Sepolia gas wallet</strong>.
          </li>
          <li>
            Private key is stored locally in browser <code className="text-slate-300">localStorage</code>,
            which is <strong>not protected</strong> against XSS or malicious browser extensions.
          </li>
          <li>
            On-chain delegation remains active across all matches with{" "}
            <strong>no on-chain expiration</strong> until explicitly revoked or replaced.
          </li>
          <li>
            Disconnecting your main wallet does <strong>not</strong> revoke on-chain
            delegation.
          </li>
          <li>
            Clearing browser storage before sweeping funds will make the session wallet
            inaccessible.
          </li>
        </ul>
      </div>
    </aside>
  );
}
