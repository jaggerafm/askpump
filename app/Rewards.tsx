"use client";

import { useCallback, useEffect, useState } from "react";
import {
  errorMessage,
  formatUnits,
  getPhantom,
  loadCoins,
  readJson,
  signAndSend,
  type LaunchedCoin,
  type SendStage,
  type WalletState,
} from "./wallet";

type RewardBalance = {
  mint: string;
  symbol: string;
  decimals: number;
  vault: string;
  unswept: string;
  total: string;
};
type RewardsInfo = {
  balances: RewardBalance[];
  coins: number;
  complete: boolean;
  unidentified: number;
};
type ClaimPlan = { transactions: string[]; lastValidBlockHeight: number; followUp: boolean };

type Stage = "idle" | "building" | SendStage;
const STAGE_LABEL: Record<Stage, string> = {
  idle: "Claim rewards",
  building: "Preparing transaction…",
  signing: "Approve in Phantom…",
  sending: "Sending…",
  confirming: "Confirming on Solana…",
};
/** A claim is at most a sweep round followed by a collect round; one spare. */
const MAX_ROUNDS = 3;

const isZero = (amount: string) => /^0*$/.test(amount);

export default function Rewards({ wallet }: { wallet: WalletState }) {
  const { address, connection, connect, hasPhantom, refreshBalance } = wallet;
  const [rewards, setRewards] = useState<RewardsInfo | null>(null);
  const [coins, setCoins] = useState<LaunchedCoin[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [claimed, setClaimed] = useState<string[] | null>(null);

  const load = useCallback(async () => {
    if (!address) return setRewards(null);
    const known = loadCoins(address);
    setCoins(known);
    setLoading(true);
    setError(null);
    try {
      const query = new URLSearchParams({ wallet: address });
      if (known.length) query.set("mints", known.map((coin) => coin.mint).join(","));
      setRewards(await readJson<RewardsInfo>(await fetch(`/api/rewards?${query}`)));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    setRewards(null);
    setClaimed(null);
    void load();
  }, [load]);

  const claim = useCallback(async () => {
    const provider = getPhantom();
    if (!provider || !address || !connection) return;
    setError(null);
    setClaimed(null);
    const signatures: string[] = [];
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        setStage("building");
        const plan = await readJson<ClaimPlan>(
          await fetch("/api/claim-tx", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ wallet: address, mints: loadCoins(address).map((coin) => coin.mint) }),
          }),
        );
        signatures.push(
          ...(await signAndSend(provider, connection, plan.transactions, plan.lastValidBlockHeight, setStage)),
        );
        if (!plan.followUp) break;
      }
      setClaimed(signatures);
    } catch (failure) {
      setError(errorMessage(failure));
      // Whatever did go through still counts.
      if (signatures.length) setClaimed(signatures);
    } finally {
      setStage("idle");
      void load();
      void refreshBalance();
    }
  }, [address, connection, load, refreshBalance]);

  const busy = stage !== "idle";
  const sol = rewards?.balances.find((balance) => balance.symbol === "SOL" && balance.decimals === 9);
  const others = rewards?.balances.filter((balance) => balance !== sol && !isZero(balance.total)) ?? [];
  const nothing = rewards !== null && rewards.balances.every((balance) => isZero(balance.total));

  return (
    <main className="panel-page">
      <h1>Creator rewards</h1>
      <p className="hint">
        Every trade of a coin you created pays a creator fee to your wallet. They collect on Pump until
        you claim them.
      </p>

      {!address ? (
        <div className="panel center">
          <p>Connect the wallet you created your coins with to see what it has earned.</p>
          <button className="primary" onClick={() => void connect()}>
            {hasPhantom ? "Connect Phantom" : "Install Phantom"}
          </button>
        </div>
      ) : (
        <div className="panel">
          <div className="stat-label">Unclaimed creator rewards</div>
          <div className="stat">
            {sol ? formatUnits(sol.total, 9, 6) : loading ? "…" : "–"} <span className="stat-unit">SOL</span>
          </div>
          {sol && !isZero(sol.total) && (
            <div className="muted">
              {formatUnits(sol.vault, 9, 6)} SOL ready to collect
              {!isZero(sol.unswept) && ` · ${formatUnits(sol.unswept, 9, 6)} SOL still on your coins (collected in the same claim)`}
            </div>
          )}
          {others.map((balance) => (
            <div className="stat-row" key={balance.mint}>
              <span>+ {formatUnits(balance.total, balance.decimals, 6)}</span> {balance.symbol}
            </div>
          ))}
          {rewards && (
            <div className="muted stat-foot">
              {rewards.coins > 0
                ? `From ${rewards.coins.toLocaleString("en-US")} coin${rewards.coins === 1 ? "" : "s"} this wallet created.`
                : "This wallet has not created any coins that were found."}
            </div>
          )}

          {rewards && !rewards.complete && (
            <div className="notice warn">
              Your RPC would not search for this wallet&apos;s coins, so fees still sitting on coins are only
              counted for coins launched from this browser. Fees already in your creator vault are always
              counted. A Helius or QuickNode <code>RPC_URL</code> fixes this.
            </div>
          )}
          {rewards && rewards.unidentified > 0 && (
            <div className="notice">
              {rewards.unidentified} coin{rewards.unidentified === 1 ? " has" : "s have"} fees that could
              not be matched to a coin address, so this claim leaves them in place.
            </div>
          )}
          {error && <div className="error">{error}</div>}
          {claimed && claimed.length > 0 && (
            <div className="notice good">
              Claimed.{" "}
              {claimed.map((signature, index) => (
                <a key={signature} href={`https://solscan.io/tx/${signature}`} target="_blank" rel="noopener noreferrer">
                  {claimed.length === 1 ? "View transaction" : `Transaction ${index + 1}`}
                </a>
              ))}
            </div>
          )}

          <div className="actions">
            <button className="primary" onClick={claim} disabled={busy || loading || !rewards || nothing}>
              {busy && <span className="spinner" />}
              {nothing && !busy ? "Nothing to claim yet" : STAGE_LABEL[stage]}
            </button>
            <button className="secondary" onClick={() => void load()} disabled={busy || loading}>
              {loading ? "Checking…" : "Refresh"}
            </button>
          </div>
          <p className="hint small">
            Rewards from coins set to pay holders, or shared with other wallets, are not paid to this wallet
            and are not shown here.
          </p>
        </div>
      )}

      {address && coins.length > 0 && (
        <>
          <h2 className="section-title">Coins launched from this browser</h2>
          <ul className="coin-list">
            {coins.map((coin) => (
              <li key={coin.mint}>
                <span>
                  <strong>{coin.name}</strong> <span className="muted">{coin.symbol}</span>
                </span>
                <a href={`https://pump.fun/coin/${coin.mint}`} target="_blank" rel="noopener noreferrer">
                  View on pump.fun
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
