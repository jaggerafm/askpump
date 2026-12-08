"use client";

import { useCallback, useEffect, useState } from "react";
import {
  errorMessage,
  formatUnits,
  getPhantom,
  readJson,
  signAndSend,
  type SendStage,
  type WalletState,
} from "./wallet";

type RentSummary = { accounts: number; lamports: number };
type ClosePlan = {
  transactions: string[];
  lastValidBlockHeight: number;
  accounts: number;
  lamports: number;
  remaining: number;
};

type Stage = "idle" | "building" | SendStage;
const STAGE_LABEL: Record<Exclude<Stage, "idle">, string> = {
  building: "Preparing transactions…",
  signing: "Approve in Phantom…",
  sending: "Sending…",
  confirming: "Confirming on Solana…",
};

const sol = (lamports: number) => formatUnits(String(Math.round(lamports)), 9, 5);

export default function Rent({ wallet }: { wallet: WalletState }) {
  const { address, connection, connect, hasPhantom, refreshBalance } = wallet;
  const [summary, setSummary] = useState<RentSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [done, setDone] = useState<{ accounts: number; lamports: number; remaining: number; signatures: string[] } | null>(null);

  const load = useCallback(async () => {
    if (!address) return setSummary(null);
    setLoading(true);
    setError(null);
    try {
      setSummary(await readJson<RentSummary>(await fetch(`/api/rent?wallet=${address}`)));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    setSummary(null);
    setDone(null);
    void load();
  }, [load]);

  const close = useCallback(async () => {
    const provider = getPhantom();
    if (!provider || !address || !connection) return;
    setError(null);
    setDone(null);
    try {
      setStage("building");
      const plan = await readJson<ClosePlan>(
        await fetch("/api/close-tx", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ wallet: address }),
        }),
      );
      const signatures = await signAndSend(
        provider,
        connection,
        plan.transactions,
        plan.lastValidBlockHeight,
        setStage,
      );
      setDone({ accounts: plan.accounts, lamports: plan.lamports, remaining: plan.remaining, signatures });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setStage("idle");
      void load();
      void refreshBalance();
    }
  }, [address, connection, load, refreshBalance]);

  const busy = stage !== "idle";
  const nothing = summary !== null && summary.accounts === 0;

  return (
    <main className="panel-page">
      <h1>Reclaim rent</h1>
      <p className="hint">
        Every coin you have ever held left a token account in your wallet, and each one keeps about 0.002
        SOL locked as rent. Closing the empty ones returns that SOL to you.
      </p>

      {!address ? (
        <div className="panel center">
          <p>Connect a wallet to see how much SOL is locked in its empty token accounts.</p>
          <button className="primary" onClick={() => void connect()}>
            {hasPhantom ? "Connect Phantom" : "Install Phantom"}
          </button>
        </div>
      ) : (
        <div className="panel">
          <div className="stat-label">Reclaimable rent</div>
          <div className="stat">
            {summary ? sol(summary.lamports) : loading ? "…" : "–"} <span className="stat-unit">SOL</span>
          </div>
          {summary && (
            <div className="muted">
              {summary.accounts === 0
                ? "No empty token accounts in this wallet."
                : `In ${summary.accounts.toLocaleString("en-US")} empty token account${summary.accounts === 1 ? "" : "s"}.`}
            </div>
          )}

          {error && <div className="error">{error}</div>}
          {done && (
            <div className="notice good">
              Closed {done.accounts} account{done.accounts === 1 ? "" : "s"} and returned {sol(done.lamports)}{" "}
              SOL.{" "}
              {done.signatures.map((signature, index) => (
                <a key={signature} href={`https://solscan.io/tx/${signature}`} target="_blank" rel="noopener noreferrer">
                  {done.signatures.length === 1 ? "View transaction" : `Transaction ${index + 1}`}
                </a>
              ))}
              {done.remaining > 0 && ` ${done.remaining} more are left: run it again.`}
            </div>
          )}

          <div className="actions">
            <button className="primary" onClick={close} disabled={busy || loading || !summary || nothing}>
              {busy && <span className="spinner" />}
              {busy
                ? STAGE_LABEL[stage as Exclude<Stage, "idle">]
                : nothing
                  ? "Nothing to reclaim"
                  : summary
                    ? `Close ${summary.accounts} account${summary.accounts === 1 ? "" : "s"} and reclaim ${sol(summary.lamports)} SOL`
                    : "Close empty accounts"}
            </button>
            <button className="secondary" onClick={() => void load()} disabled={busy || loading}>
              {loading ? "Checking…" : "Refresh"}
            </button>
          </div>
          <p className="hint small">
            Only accounts with a zero balance are closed; coins you still hold are never touched. A closed
            account is recreated automatically the next time you buy that coin. Large wallets are done in
            rounds of about 200 accounts.
          </p>
        </div>
      )}
    </main>
  );
}
