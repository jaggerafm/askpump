"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import {
  base64ToBytes,
  byteLength,
  errorMessage,
  formatUnits,
  getPhantom,
  readJson,
  rememberCoin,
  shorten,
  toDecimal,
  waitForConfirmation,
  type WalletState,
} from "./wallet";

const MAX_NAME_BYTES = 32;
const MAX_SYMBOL_BYTES = 10;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const BUY_PRESETS: Record<PairChoice, string[]> = {
  sol: ["0.1", "0.5", "1"],
  usdc: ["10", "50", "100"],
  custom: [],
};

type Stage = "idle" | "uploading" | "building" | "signing" | "sending" | "confirming";
const STAGE_LABEL: Record<Stage, string> = {
  idle: "Create coin",
  uploading: "Uploading image and metadata…",
  building: "Preparing transaction…",
  signing: "Approve in Phantom…",
  sending: "Sending…",
  confirming: "Confirming on Solana…",
};

type PairChoice = "sol" | "usdc" | "custom";
/** A resolved liquidity pair token, as /api/pair returns it. */
type PairInfo = {
  mint: string;
  isSol: boolean;
  source: "sol" | "global" | "quoteControl" | "pumpCoin";
  symbol: string;
  name: string;
  decimals: number;
  /** What the connected wallet holds, in base units. */
  balance: string | null;
};
type PairOptions = {
  tokens: { mint: string; symbol: string; name: string; source: string }[];
  mayhemEnabled: boolean;
  holderRewardsEnabled: boolean;
};
const SOL_PAIR: PairInfo = {
  mint: "So11111111111111111111111111111111111111112",
  isSol: true,
  source: "sol",
  symbol: "SOL",
  name: "Solana",
  decimals: 9,
  balance: null,
};

type Quote = { tokens: string; totalSupply: string; cost: string };
/** Dev buy entered as what to spend ("pay") or as how many coins to get ("receive"). */
type BuyMode = "pay" | "receive";
const TOKEN_PRESETS = [
  ["10M", "10000000"],
  ["20M", "20000000"],
  ["50M", "50000000"],
] as const;
type Launched = { mint: string; signature: string; name: string; symbol: string };

/** SOL the launch needs besides the buy: rent for the coin's accounts plus fees, rounded up. */
function launchOverhead(pair: PairInfo, mayhem: boolean) {
  return 0.01 + (pair.isSol ? 0 : 0.003) + (mayhem ? 0.004 : 0);
}

function PairIcon({ choice }: { choice: PairChoice }) {
  if (choice === "sol") {
    return (
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="12" fill="#15151c" />
        <path d="M8 8h9l-1.5 1.8h-9L8 8Zm-1.5 3.1h9l1.5 1.8h-9l-1.5-1.8ZM8 16h9l-1.5-1.8h-9L8 16Z" fill="#9b8cff" />
      </svg>
    );
  }
  if (choice === "usdc") {
    return (
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="12" fill="#2f6fd6" />
        <path
          d="M12 6v1.4m0 9.2V18m2.6-8.2c0-1.3-1.2-2.1-2.6-2.1s-2.6.8-2.6 2.1c0 2.9 5.2 1.4 5.2 4.3 0 1.3-1.2 2.1-2.6 2.1s-2.6-.8-2.6-2.1"
          fill="none"
          stroke="#fff"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <circle cx="12" cy="12" r="12" fill="#1c2a22" />
      <path d="M9 7v10m0-10-2 2.2M9 7l2 2.2M15 17V7m0 10-2-2.2m2 2.2 2-2.2" fill="none" stroke="#7be3a3" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function Launcher({
  storageReady,
  wallet: walletState,
}: {
  storageReady: boolean;
  wallet: WalletState;
}) {
  const { address: wallet, balance, hasPhantom, connection, connect, refreshBalance } = walletState;

  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [showLinks, setShowLinks] = useState(false);
  const [website, setWebsite] = useState("");
  const [twitter, setTwitter] = useState("");
  const [telegram, setTelegram] = useState("");
  const [image, setImage] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [pairChoice, setPairChoice] = useState<PairChoice>("sol");
  const [customMint, setCustomMint] = useState("");
  const [tokenPair, setTokenPair] = useState<PairInfo | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairOptions, setPairOptions] = useState<PairOptions | null>(null);
  const [rewardsTo, setRewardsTo] = useState<"creator" | "holders">("creator");
  const [mayhem, setMayhem] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [buyMode, setBuyMode] = useState<BuyMode>("pay");
  const [buyInputText, setBuyInputText] = useState("");
  const [fetchedQuote, setFetchedQuote] = useState<(Quote & { key: string }) | null>(null);
  const [quoteError, setQuoteError] = useState<{ key: string; message: string } | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launched, setLaunched] = useState<Launched | null>(null);
  const [copied, setCopied] = useState(false);

  const fileInput = useRef<HTMLInputElement>(null);
  // Uploaded metadata is reused when a launch is retried with the same inputs.
  const uploadCache = useRef<{ key: string; uri: string } | null>(null);

  const imageUrl = useMemo(() => (image ? URL.createObjectURL(image) : null), [image]);
  useEffect(() => () => void (imageUrl && URL.revokeObjectURL(imageUrl)), [imageUrl]);

  // ---- liquidity pair ---------------------------------------------------

  useEffect(() => {
    fetch("/api/pairs")
      .then((response) => readJson<PairOptions>(response))
      .then(setPairOptions)
      .catch(() => {});
  }, []);

  /** What /api/pair and friends are asked for: empty means SOL. */
  const quoteParam = pairChoice === "sol" ? "" : pairChoice === "usdc" ? "USDC" : customMint.trim();

  // Look the token up (and the wallet's balance of it) whenever the choice,
  // the wallet or the buy step changes.
  const lastQuoteParam = useRef("");
  useEffect(() => {
    // A different token: forget the old one. A wallet change or reopening the
    // buy step only refreshes the balance, without blanking what is shown.
    if (lastQuoteParam.current !== quoteParam) {
      lastQuoteParam.current = quoteParam;
      setTokenPair(null);
      setPairError(null);
      setFormError(null);
    }
    if (!quoteParam) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ quote: quoteParam });
      if (wallet) query.set("wallet", wallet);
      fetch(`/api/pair?${query}`, { signal: controller.signal })
        .then((response) => readJson<PairInfo>(response))
        .then((info) => {
          setTokenPair(info);
          setPairError(null);
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setTokenPair(null);
          setPairError(errorMessage(error));
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [quoteParam, wallet, modalOpen]);

  const pair = pairChoice === "sol" ? SOL_PAIR : tokenPair;
  // The program only allows mayhem mode on SOL and USDC coins.
  const mayhemAllowed = pairChoice !== "custom" && pairOptions?.mayhemEnabled !== false;
  const holdersAllowed = pairOptions?.holderRewardsEnabled !== false;
  useEffect(() => {
    if (!mayhemAllowed) setMayhem(false);
  }, [mayhemAllowed]);
  useEffect(() => {
    if (!holdersAllowed) setRewardsTo("creator");
  }, [holdersAllowed]);

  // ---- form ------------------------------------------------------------

  const chooseImage = useCallback((file: File | undefined | null) => {
    if (!file) return;
    if (!IMAGE_TYPES.includes(file.type)) {
      return setFormError("Image must be a .png, .jpg, .gif or .webp file.");
    }
    if (file.size > MAX_IMAGE_BYTES) return setFormError("Image must be 15 MB or smaller.");
    setFormError(null);
    setImage(file);
  }, []);

  const openBuyStep = useCallback(async () => {
    if (!name.trim()) return setFormError("Give your coin a name.");
    if (!symbol.trim()) return setFormError("Give your coin a ticker.");
    if (!image) return setFormError("Add an image for your coin.");
    if (pairChoice === "custom" && !customMint.trim()) {
      return setFormError("Choose the token to pair your coin with, or pick SOL.");
    }
    if (pairChoice !== "sol" && pairError) return setFormError(pairError);
    if (!storageReady) return setFormError("Creating coins is not switched on yet (see the notice above).");
    setFormError(null);
    if (!wallet && !(await connect())) return;
    setLaunchError(null);
    setLaunched(null);
    setModalOpen(true);
  }, [name, symbol, image, pairChoice, customMint, pairError, storageReady, wallet, connect]);

  // ---- dev buy quote ---------------------------------------------------

  const holders = rewardsTo === "holders";
  const wantsBuy = Number(buyInputText || "0") > 0;
  // A quote only counts for the exact input it was fetched for, so a stale
  // price can never be launched with.
  const quoteKey = [buyMode, buyInputText, quoteParam, mayhem, holders].join("|");
  const quote = fetchedQuote?.key === quoteKey ? fetchedQuote : null;
  const quoteFailure = quoteError?.key === quoteKey ? quoteError.message : null;
  const hasPair = pair !== null;
  useEffect(() => {
    if (!modalOpen || !wantsBuy || !hasPair) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ quote: quoteParam });
      query.set(buyMode === "pay" ? "amount" : "tokens", buyInputText);
      if (mayhem) query.set("mayhem", "1");
      if (holders) query.set("holders", "1");
      fetch(`/api/quote?${query}`, { signal: controller.signal })
        .then((response) => readJson<Quote>(response))
        .then((result) => setFetchedQuote({ ...result, key: quoteKey }))
        .catch((error) => {
          if (!controller.signal.aborted) setQuoteError({ key: quoteKey, message: errorMessage(error) });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [modalOpen, wantsBuy, hasPair, buyMode, buyInputText, quoteParam, mayhem, holders, quoteKey]);

  // What the launch spends, in the pair's units. Typed directly, or worked
  // out from the coins asked for.
  const budgetText = !wantsBuy
    ? ""
    : buyMode === "pay"
      ? buyInputText
      : quote && pair
        ? toDecimal(quote.cost, pair.decimals)
        : "";
  const buyAmount = Number(budgetText || "0");
  const awaitingQuote = wantsBuy && buyMode === "receive" && !quote;

  const overhead = pair ? launchOverhead(pair, mayhem) : 0.01;
  const tokenBalance =
    pair && !pair.isSol && pair.balance !== null ? Number(pair.balance) / 10 ** pair.decimals : null;
  // SOL always pays the rent and fees; the buy itself is paid in the pair token.
  const shortOfSol = balance !== null && (pair?.isSol ? buyAmount : 0) + overhead > balance;
  const shortOfToken = tokenBalance !== null && buyAmount > tokenBalance;
  const insufficient = shortOfSol || shortOfToken;

  // ---- launch ----------------------------------------------------------

  const uploadMetadata = useCallback(async () => {
    if (!image) throw new Error("Add an image for your coin.");
    const fields = { name: name.trim(), symbol: symbol.trim(), description, website, twitter, telegram };
    const key = JSON.stringify([fields, image.name, image.size, image.lastModified]);
    if (uploadCache.current?.key === key) return uploadCache.current.uri;

    const form = new FormData();
    form.append("file", image);
    for (const [field, value] of Object.entries(fields)) form.append(field, value);
    const { uri } = await readJson<{ uri: string }>(
      await fetch("/api/metadata", { method: "POST", body: form }),
    );
    uploadCache.current = { key, uri };
    return uri;
  }, [image, name, symbol, description, website, twitter, telegram]);

  const launch = useCallback(async () => {
    const provider = getPhantom();
    if (!provider || !wallet || !connection) return setLaunchError("Connect Phantom first.");
    if (!pair) return setLaunchError(pairError ?? "Still looking up the pair token. Try again in a moment.");
    setLaunchError(null);
    try {
      setStage("uploading");
      const uri = await uploadMetadata();

      setStage("building");
      // The coin's address. The keypair only ever exists in this tab; it signs
      // the creation once and is never needed again.
      const mint = Keypair.generate();
      const built = await readJson<{ transaction: string; lastValidBlockHeight: number }>(
        await fetch("/api/create-tx", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user: wallet,
            mint: mint.publicKey.toBase58(),
            name: name.trim(),
            symbol: symbol.trim(),
            uri,
            amount: budgetText || "0",
            quote: quoteParam,
            mayhem,
            holders,
          }),
        }),
      );

      setStage("signing");
      // Phantom signs first, then the mint: that is the order Phantom asks for
      // when a transaction has more than one signer.
      const walletSigned = await provider.signTransaction(
        VersionedTransaction.deserialize(base64ToBytes(built.transaction)),
      );
      const transaction = VersionedTransaction.deserialize(walletSigned.serialize());
      transaction.sign([mint]);

      setStage("sending");
      const signature = await connection.sendRawTransaction(transaction.serialize(), {
        maxRetries: 5,
      });

      setStage("confirming");
      await waitForConfirmation(connection, signature, built.lastValidBlockHeight);

      const coin = { mint: mint.publicKey.toBase58(), name: name.trim(), symbol: symbol.trim() };
      rememberCoin(wallet, { ...coin, at: Date.now() });
      setLaunched({ ...coin, signature });
      void refreshBalance();
    } catch (error) {
      setLaunchError(errorMessage(error));
    } finally {
      setStage("idle");
    }
  }, [wallet, connection, pair, pairError, uploadMetadata, name, symbol, budgetText, quoteParam, mayhem, holders, refreshBalance]);

  const busy = stage !== "idle";

  const closeModal = useCallback(() => {
    if (busy) return;
    setModalOpen(false);
    if (launched) {
      // Start the next coin from a clean form.
      setName("");
      setSymbol("");
      setDescription("");
      setWebsite("");
      setTwitter("");
      setTelegram("");
      setImage(null);
      setBuyInputText("");
      setBuyMode("pay");
      setPairChoice("sol");
      setCustomMint("");
      setRewardsTo("creator");
      setMayhem(false);
      setLaunched(null);
    }
  }, [busy, launched]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && closeModal();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, closeModal]);

  const ticker = symbol.trim() || "coins";
  const unit = pair?.symbol ?? "…";
  const amountPattern = new RegExp(`^\\d*\\.?\\d{0,${buyMode === "pay" ? (pair?.decimals ?? 9) : 6}}$`);
  const canBuy = !!pair && pair.source !== "pumpCoin";
  const switchBuyMode = () => {
    // Carry the current buy over to the other unit when its quote is known.
    const next: BuyMode = buyMode === "pay" ? "receive" : "pay";
    const carried = !quote || !pair
      ? ""
      : next === "receive"
        ? String(Math.floor(Number(quote.tokens) / 1e6) || "")
        : toDecimal(quote.cost, pair.decimals);
    setBuyMode(next);
    setBuyInputText(carried);
  };
  const quotedTokens = quote ? Number(quote.tokens) / 1e6 : null;
  const quotedShare = quote ? (Number(quote.tokens) / Number(quote.totalSupply)) * 100 : null;

  return (
    <>
      <main className="layout">
        <section className="form">
          <h1>Create new coin</h1>

          {!storageReady && (
            <div className="notice warn">
              Creating coins is not switched on yet: this site has no image storage set up. Creator
              rewards and rent reclaim work as normal.
            </div>
          )}

          <h2>Coin details</h2>
          <p className="hint">Choose carefully. These can&apos;t be changed once the coin is created.</p>

          <div className="row">
            <label className="field">
              <span className="label">
                Coin name
                <span className="count">
                  {byteLength(name)}/{MAX_NAME_BYTES}
                </span>
              </span>
              <input
                value={name}
                placeholder="Name your coin"
                onChange={(event) =>
                  byteLength(event.target.value) <= MAX_NAME_BYTES && setName(event.target.value)
                }
              />
            </label>
            <label className="field">
              <span className="label">
                Ticker
                <span className="count">
                  {byteLength(symbol)}/{MAX_SYMBOL_BYTES}
                </span>
              </span>
              <input
                value={symbol}
                placeholder="Add a coin ticker (e.g. DOGE)"
                onChange={(event) =>
                  byteLength(event.target.value) <= MAX_SYMBOL_BYTES && setSymbol(event.target.value)
                }
              />
            </label>
          </div>

          <label className="field">
            <span className="label">
              <span>
                Description <span className="optional">(optional)</span>
              </span>
            </span>
            <textarea
              value={description}
              rows={4}
              maxLength={1000}
              placeholder="Write a short description"
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <div
            className={dragging ? "dropzone dragging" : "dropzone"}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              chooseImage(event.dataTransfer.files[0]);
            }}
          >
            {imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="thumb" src={imageUrl} alt="" />
            ) : (
              <svg viewBox="0 0 24 24" width="34" height="34" aria-hidden="true">
                <path
                  d="M12 16V5m0 0-4 4m4-4 4 4M5 15v3a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
            <div className="dropzone-title">{image ? image.name : "Select an image to upload"}</div>
            <div className="muted">{image ? "Drop another file to replace it" : "or drag and drop it here"}</div>
            <button type="button" className="secondary" onClick={() => fileInput.current?.click()}>
              {image ? "Change file" : "Select file"}
            </button>
            <input
              ref={fileInput}
              type="file"
              hidden
              accept={IMAGE_TYPES.join(",")}
              onChange={(event) => {
                chooseImage(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </div>

          <div className="specs">
            <div>
              <strong>File size and type</strong>
              <span>Image, max 15 MB. .jpg, .png, .gif or .webp.</span>
            </div>
            <div>
              <strong>Resolution and aspect ratio</strong>
              <span>At least 1000×1000 px, 1:1 square recommended.</span>
            </div>
          </div>

          <button
            type="button"
            className="disclosure"
            aria-expanded={showLinks}
            onClick={() => setShowLinks((open) => !open)}
          >
            <span className={showLinks ? "chevron open" : "chevron"}>›</span>
            Add social links <span className="optional">(optional)</span>
          </button>
          {showLinks && (
            <div className="links">
              <label className="field">
                <span className="label">Website</span>
                <input value={website} placeholder="https://" onChange={(event) => setWebsite(event.target.value)} />
              </label>
              <label className="field">
                <span className="label">X</span>
                <input value={twitter} placeholder="https://x.com/" onChange={(event) => setTwitter(event.target.value)} />
              </label>
              <label className="field">
                <span className="label">Telegram</span>
                <input value={telegram} placeholder="https://t.me/" onChange={(event) => setTelegram(event.target.value)} />
              </label>
            </div>
          )}

          <div className="options">
            <div className="option-row">
              <span className="option-label">Pool liquidity pair</span>
              <div className="choices" role="radiogroup" aria-label="Pool liquidity pair">
                {(
                  [
                    ["sol", "SOL"],
                    ["usdc", "USDC"],
                    ["custom", "Custom"],
                  ] as const
                ).map(([choice, label]) => (
                  <button
                    key={choice}
                    type="button"
                    role="radio"
                    aria-checked={pairChoice === choice}
                    className={pairChoice === choice ? "choice active" : "choice"}
                    onClick={() => setPairChoice(choice)}
                  >
                    <PairIcon choice={choice} />
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {pairChoice === "usdc" && (
              <p className="option-note">Dev buy is paid in USDC. Rent and fees are still paid in SOL.</p>
            )}
            {pairChoice === "custom" && (
              <div className="custom-pair">
                <div className="custom-inputs">
                  {pairOptions && pairOptions.tokens.some((token) => token.source === "quoteControl") && (
                    <select
                      value={pairOptions.tokens.some((token) => token.mint === customMint) ? customMint : ""}
                      onChange={(event) => setCustomMint(event.target.value)}
                      aria-label="Listed tokens"
                    >
                      <option value="">Listed token…</option>
                      {pairOptions.tokens
                        .filter((token) => token.source === "quoteControl")
                        .map((token) => (
                          <option key={token.mint} value={token.mint}>
                            {token.symbol} · {token.name}
                          </option>
                        ))}
                    </select>
                  )}
                  <input
                    value={customMint}
                    placeholder="or paste a token or pump coin address"
                    aria-label="Token address"
                    spellCheck={false}
                    onChange={(event) => setCustomMint(event.target.value.trim())}
                  />
                </div>
                {customMint &&
                  (pairError ? (
                    <div className="error">{pairError}</div>
                  ) : tokenPair ? (
                    <p className="hint small">
                      Pairing with <strong>{tokenPair.symbol}</strong> ({tokenPair.name},{" "}
                      {tokenPair.source === "pumpCoin" ? "pump coin" : "listed token"}).
                      {tokenPair.balance !== null &&
                        ` Your wallet holds ${formatUnits(tokenPair.balance, tokenPair.decimals)} ${tokenPair.symbol}.`}
                      {tokenPair.source === "pumpCoin" &&
                        " A coin paired with a pump coin can only be created without a dev buy."}
                    </p>
                  ) : (
                    <p className="hint small">Looking up token…</p>
                  ))}
              </div>
            )}

            <div className="option-row">
              <span className="option-label">Send creator rewards to</span>
              <div className="segmented" role="radiogroup" aria-label="Send creator rewards to">
                <button
                  type="button"
                  role="radio"
                  aria-checked={rewardsTo === "creator"}
                  className={rewardsTo === "creator" ? "segment active" : "segment"}
                  onClick={() => setRewardsTo("creator")}
                >
                  Creator
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={rewardsTo === "holders"}
                  className={rewardsTo === "holders" ? "segment active" : "segment"}
                  disabled={!holdersAllowed}
                  title={holdersAllowed ? undefined : "Holder rewards are switched off on Pump right now"}
                  onClick={() => setRewardsTo("holders")}
                >
                  Holders
                </button>
              </div>
            </div>
            {holders && (
              <p className="option-note caution">
                All creator fees go to the coin&apos;s holders. You receive none, and it can never be changed.
              </p>
            )}

            <label className={mayhemAllowed ? "option-row toggle-row" : "option-row toggle-row disabled"}>
              <span className="option-label">
                Mayhem mode
                <span className="option-sub">
                  {mayhemAllowed
                    ? "Increased price volume."
                    : pairChoice === "custom"
                      ? "SOL and USDC pairs only."
                      : "Switched off on Pump right now."}
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={mayhem}
                disabled={!mayhemAllowed}
                onChange={(event) => setMayhem(event.target.checked)}
              />
              <span className="switch" aria-hidden="true" />
            </label>
            {mayhem && (
              <p className="option-note caution">
                An AI agent trades the coin for its first 24 hours and the supply doubles to 2 billion. Only
                set at creation.
              </p>
            )}
          </div>

          <div className="notice">
            Coin data (name, ticker, image, social links) and the options above can only be set now and
            can&apos;t be edited after creation.
          </div>

          {formError && <div className="error">{formError}</div>}

          <button className="primary" onClick={openBuyStep}>
            {wallet ? "Create coin" : hasPhantom ? "Connect Phantom to create" : "Install Phantom to create"}
          </button>

          <p className="footnote">
            askpump is an unofficial tool, not affiliated with pump.fun. The coin is created directly on the Pump program
            with the open-source Pump SDK; the transaction is signed in your own wallet and nothing here
            holds your keys.
          </p>
        </section>

        <aside className="preview">
          <h2>Preview</h2>
          <div className="card">
            <div className="card-image">
              {imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={imageUrl} alt="" />
              ) : (
                <span className="muted">Image</span>
              )}
            </div>
            <div className="card-body">
              <div className="card-title">
                {name.trim() || "Coin name"} <span className="muted">{symbol.trim() || "TICKER"}</span>
              </div>
              <div className="card-meta">
                {wallet ? `Created by ${shorten(wallet)}` : "Created by you"} · just now
              </div>
              <p className="card-description">
                {description.trim() || "A preview of how your coin will look."}
              </p>
              <div className="tags">
                <span className="tag">
                  {pairChoice === "sol" ? "SOL" : pairChoice === "usdc" ? "USDC" : (pair?.symbol ?? "Custom")} pair
                </span>
                {holders && <span className="tag">Rewards to holders</span>}
                {mayhem && <span className="tag hot">Mayhem mode</span>}
              </div>
            </div>
          </div>
        </aside>
      </main>

      {modalOpen && (
        <div className="backdrop" onMouseDown={(event) => event.target === event.currentTarget && closeModal()}>
          <div className="modal" role="dialog" aria-modal="true">
            {launched ? (
              <>
                <h3>{launched.name} is live</h3>
                <p className="hint">Your coin was created and confirmed on Solana.</p>
                <div className="address">
                  <code>{launched.mint}</code>
                  <button
                    type="button"
                    className="secondary small"
                    onClick={() => {
                      void navigator.clipboard.writeText(launched.mint);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <a className="primary" href={`https://pump.fun/coin/${launched.mint}`} target="_blank" rel="noopener noreferrer">
                  View {launched.symbol} on pump.fun
                </a>
                <a className="secondary block" href={`https://solscan.io/tx/${launched.signature}`} target="_blank" rel="noopener noreferrer">
                  View transaction
                </a>
                <button type="button" className="link" onClick={closeModal}>
                  Create another coin
                </button>
              </>
            ) : (
              <>
                <button type="button" className="close" aria-label="Close" onClick={closeModal} disabled={busy}>
                  ×
                </button>
                <h3>
                  Choose how many {ticker} you want to buy <span className="optional">(optional)</span>
                </h3>
                <p className="hint">
                  Tip: it&apos;s optional, but buying a small amount in the same transaction helps protect
                  your coin from snipers.
                </p>

                <div className="amount-head">
                  <span>{buyMode === "pay" ? `Amount to spend (${unit})` : `Amount to buy (${ticker})`}</span>
                  <button type="button" className="link" disabled={busy || !canBuy} onClick={switchBuyMode}>
                    Switch to {buyMode === "pay" ? ticker : unit}
                  </button>
                </div>
                <div className="amount">
                  <input
                    value={buyInputText}
                    inputMode="decimal"
                    placeholder="0.0"
                    aria-label={buyMode === "pay" ? `Amount to spend in ${unit}` : `Amount of ${ticker} to buy`}
                    disabled={busy || !canBuy}
                    autoFocus
                    onChange={(event) => amountPattern.test(event.target.value) && setBuyInputText(event.target.value)}
                  />
                  <span className="unit">{buyMode === "pay" ? unit : ticker}</span>
                </div>
                <div className="presets">
                  <button type="button" disabled={busy} onClick={() => setBuyInputText("")}>
                    Reset
                  </button>
                  {buyMode === "pay"
                    ? BUY_PRESETS[pairChoice].map((preset) => (
                        <button type="button" key={preset} disabled={busy || !canBuy} onClick={() => setBuyInputText(preset)}>
                          {preset} {unit}
                        </button>
                      ))
                    : TOKEN_PRESETS.map(([label, value]) => (
                        <button type="button" key={value} disabled={busy || !canBuy} onClick={() => setBuyInputText(value)}>
                          {label}
                        </button>
                      ))}
                  {pair?.isSol
                    ? balance !== null && <span className="muted">Balance: {balance.toFixed(3)} SOL</span>
                    : pair?.balance != null && (
                        <span className="muted">
                          Balance: {formatUnits(pair.balance, pair.decimals)} {pair.symbol}
                        </span>
                      )}
                </div>

                <div className="receive">
                  {!pair ? (
                    <span className="muted">{pairError ?? "Looking up the pair token…"}</span>
                  ) : wantsBuy ? (
                    quote && quotedTokens !== null && quotedShare !== null ? (
                      <>
                        You pay{" "}
                        <strong>
                          {formatUnits(quote.cost, pair.decimals, pair.isSol ? 6 : 4)} {unit}
                        </strong>{" "}
                        and receive{" "}
                        <strong>
                          {quotedTokens.toLocaleString(undefined, { maximumFractionDigits: 0 })} {ticker}
                        </strong>{" "}
                        <span className="muted">
                          ({quotedShare >= 0.01 ? quotedShare.toFixed(2) : quotedShare.toPrecision(2)}% of supply)
                        </span>
                      </>
                    ) : quoteFailure ? (
                      <span className="warn-text">{quoteFailure}</span>
                    ) : (
                      <span className="muted">Calculating…</span>
                    )
                  ) : (
                    <span className="muted">No dev buy: the coin is created without buying any.</span>
                  )}
                </div>

                <dl className="summary">
                  <div>
                    <dt>Liquidity pair</dt>
                    <dd>{unit}</dd>
                  </div>
                  <div>
                    <dt>Creator rewards go to</dt>
                    <dd>{holders ? "Holders (permanent)" : "Your wallet"}</dd>
                  </div>
                  <div>
                    <dt>Mayhem mode</dt>
                    <dd>{mayhem ? "On" : "Off"}</dd>
                  </div>
                </dl>
                <p className="hint small">
                  Creating the coin costs about {overhead.toFixed(3)} SOL in network rent and fees
                  {pair?.isSol ? ", on top of the buy amount." : ". The buy itself is paid in " + unit + "."}
                </p>

                {insufficient && !busy && (
                  <div className="error">
                    {shortOfToken
                      ? `Not enough ${unit}: the wallet holds ${tokenBalance?.toLocaleString(undefined, { maximumFractionDigits: 4 })}.`
                      : `Not enough SOL: this needs about ${((pair?.isSol ? buyAmount : 0) + overhead).toFixed(3)} SOL and the wallet holds ${balance?.toFixed(3)}.`}
                  </div>
                )}
                {launchError && <div className="error">{launchError}</div>}

                <button className="primary" onClick={launch} disabled={busy || insufficient || !pair || awaitingQuote}>
                  {busy && <span className="spinner" />}
                  {STAGE_LABEL[stage]}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
