"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, PublicKey } from "@solana/web3.js";
import Launcher from "./Launcher";
import Rewards from "./Rewards";
import Rent from "./Rent";
import { LAMPORTS_PER_SOL, getPhantom, shorten, type WalletState } from "./wallet";

const TABS = [
  { id: "create", label: "Create coin" },
  { id: "rewards", label: "Creator rewards" },
  { id: "rent", label: "Reclaim rent" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const tabFromHash = (): Tab => {
  const hash = window.location.hash.slice(1);
  return TABS.some((tab) => tab.id === hash) ? (hash as Tab) : "create";
};

export default function App({ storageReady }: { storageReady: boolean }) {
  const [tab, setTab] = useState<Tab>("create");
  const [hasPhantom, setHasPhantom] = useState(true);
  const [address, setAddress] = useState<string | null>(null);
  const [balance, setBalance] = useState<number | null>(null);

  const connection = useMemo(
    () => (typeof window === "undefined" ? null : new Connection(`${window.location.origin}/api/rpc`, "confirmed")),
    [],
  );

  useEffect(() => {
    setTab(tabFromHash());
    const onHashChange = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const openTab = useCallback((next: Tab) => {
    setTab(next);
    window.history.replaceState(null, "", next === "create" ? window.location.pathname : `#${next}`);
  }, []);

  useEffect(() => {
    const provider = getPhantom();
    setHasPhantom(Boolean(provider));
    if (!provider) return;

    const onAccountChanged = (publicKey: unknown) => setAddress(publicKey ? String(publicKey) : null);
    const onDisconnect = () => setAddress(null);
    provider.on("accountChanged", onAccountChanged);
    provider.on("disconnect", onDisconnect);
    // Reconnect silently if this site was approved before.
    provider
      .connect({ onlyIfTrusted: true })
      .then(({ publicKey }) => setAddress(publicKey.toString()))
      .catch(() => {});
    return () => {
      provider.removeListener?.("accountChanged", onAccountChanged);
      provider.removeListener?.("disconnect", onDisconnect);
    };
  }, []);

  const refreshBalance = useCallback(async () => {
    if (!address || !connection) return setBalance(null);
    try {
      setBalance((await connection.getBalance(new PublicKey(address))) / LAMPORTS_PER_SOL);
    } catch {
      setBalance(null);
    }
  }, [address, connection]);

  useEffect(() => {
    void refreshBalance();
  }, [refreshBalance]);

  const connect = useCallback(async () => {
    const provider = getPhantom();
    if (!provider) {
      window.open("https://phantom.app/download", "_blank", "noopener");
      return null;
    }
    try {
      const { publicKey } = await provider.connect();
      setAddress(publicKey.toString());
      return publicKey.toString();
    } catch {
      return null;
    }
  }, []);

  const disconnect = useCallback(async () => {
    await getPhantom()?.disconnect().catch(() => {});
    setAddress(null);
  }, []);

  const wallet: WalletState = useMemo(
    () => ({ address, balance, hasPhantom, connection, connect, refreshBalance }),
    [address, balance, hasPhantom, connection, connect, refreshBalance],
  );

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
            <g transform="rotate(-45 12 12)">
              <rect x="2.25" y="7.5" width="19.5" height="9" rx="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
              <path d="M12 7.5H6.750a4.500 4.500 0 0 0 0 9H12Z" fill="currentColor" />
            </g>
          </svg>
          askpump
        </div>
        <nav className="tabs" aria-label="Sections">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={tab === id ? "tab active" : "tab"}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => openTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>
        {address ? (
          <button className="wallet" onClick={disconnect} title="Disconnect">
            <span className="dot" />
            {shorten(address)}
            {balance !== null && <span className="muted">{balance.toFixed(3)} SOL</span>}
          </button>
        ) : (
          <button className="wallet connect" onClick={connect}>
            {hasPhantom ? "Connect Phantom" : "Install Phantom"}
          </button>
        )}
      </header>

      {/* The create form stays mounted so switching tabs never loses what was typed. */}
      <div hidden={tab !== "create"}>
        <Launcher storageReady={storageReady} wallet={wallet} />
      </div>
      {tab === "rewards" && <Rewards wallet={wallet} />}
      {tab === "rent" && <Rent wallet={wallet} />}
    </div>
  );
}
