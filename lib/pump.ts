// Server-side only: builds the Pump "create coin (+ dev buy)" transaction with
// the official @pump-fun/pump-sdk. Nothing here ever holds a private key; the
// transaction is returned unsigned and signed in the browser.
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ExtensionType,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  getExtensionData,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import { unpack as unpackTokenMetadata } from "@solana/spl-token-metadata";
import BN from "bn.js";
import {
  CurveDepthExceededError,
  OnlinePumpSdk,
  PUMP_PROGRAM_ID,
  QuoteBondingCurveNotEligibleError,
  QuoteCurveAwaitingMigrationError,
  QuotePoolNotFoundError,
  QuoteReservesOutOfRangeError,
  PUMP_SDK,
  QUOTE_CONTROL_PDA,
  UnsupportedQuoteMintError,
  getBuyV3QuoteAmountFromTokenAmount,
  getBuyV3TokenAmountFromQuoteAmount,
  newBondingCurve,
  type BondingCurve,
  type FeeConfig,
  type Global,
  type PumpQuoteAccounts,
  type PumpQuoteCurve,
  type QuoteControl,
  type QuoteTransferFee,
} from "@pump-fun/pump-sdk";
import {
  DEFAULT_CU_PER_INSTRUCTION,
  InputError,
  MAX_TRANSACTION_BYTES,
  compile,
  getConnection,
  parseAmount,
  priceInstruction,
  priorityFeeLamports,
  simulate,
  sizeOf,
} from "./tx";

export { InputError, RPC_URL, getConnection } from "./tx";

export const TOKEN_DECIMALS = 6;
/** Limits are in UTF-8 bytes: that is what the transaction has to carry. */
export const MAX_NAME_BYTES = 32;
export const MAX_SYMBOL_BYTES = 10;

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

// Compute limits, with headroom over what `npm run simulate` measures. PDA
// bump searches make the real figure vary a little per mint.
const CU_LIMITS = {
  create: 160_000,
  createAndBuy: 300_000,
  // Token-quoted coins set up extra token accounts on both instructions.
  tokenCreate: 300_000,
  tokenCreateAndBuy: 500_000,
  // Mayhem mode also sets up the agent's accounts (about 60k more).
  mayhemExtra: 120_000,
};

/** The dev buy fails rather than receive fewer coins than quoted, less this. */
const SLIPPAGE_PERCENT = 1;
/**
 * A coin paired with another pump coin is seeded from that coin's live price,
 * which can move between building and landing, so its dev buy gets more room.
 */
const PUMP_COIN_SLIPPAGE_PERCENT = 5;

// ---- program state ----------------------------------------------------------

type PumpState = { global: Global; feeConfig: FeeConfig; quoteControl: QuoteControl | null };
let cached: { at: number; state: PumpState } | undefined;

/** Program-wide config, cached briefly: it changes rarely and every quote needs it. */
export async function fetchPumpState(): Promise<PumpState> {
  if (cached && Date.now() - cached.at < 30_000) return cached.state;
  const sdk = new OnlinePumpSdk(getConnection());
  const [global, feeConfig, quoteControl] = await Promise.all([
    sdk.fetchGlobal(),
    sdk.fetchFeeConfig(),
    sdk.fetchQuoteControl(),
  ]);
  cached = { at: Date.now(), state: { global, feeConfig, quoteControl } };
  return cached.state;
}

/** Parses a decimal SOL string ("0.25") into lamports without float rounding. */
export const solToLamports = (input: string) => parseAmount(input, 9, "SOL");

// ---- token names ------------------------------------------------------------

export type TokenLabel = { symbol: string; name: string };

const METAPLEX_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const KNOWN_LABELS: Record<string, TokenLabel> = {
  [NATIVE_MINT.toBase58()]: { symbol: "SOL", name: "Solana" },
  [USDC_MINT.toBase58()]: { symbol: "USDC", name: "USD Coin" },
};
const labelCache = new Map<string, TokenLabel>();

const shorten = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
const clean = (text: string) => text.replace(/\0/g, "").trim();

/** Name and symbol of a Metaplex metadata account (legacy SPL tokens). */
function parseMetaplex(data: Buffer): TokenLabel | null {
  try {
    let offset = 1 + 32 + 32;
    const nameLength = data.readUInt32LE(offset);
    offset += 4;
    const name = clean(data.subarray(offset, offset + nameLength).toString("utf8"));
    offset += nameLength;
    const symbolLength = data.readUInt32LE(offset);
    offset += 4;
    const symbol = clean(data.subarray(offset, offset + symbolLength).toString("utf8"));
    return symbol ? { symbol, name: name || symbol } : null;
  } catch {
    return null;
  }
}

/** Symbols and names for display, from on-chain metadata. Never throws. */
export async function fetchTokenLabels(mints: PublicKey[]): Promise<Map<string, TokenLabel>> {
  const labels = new Map<string, TokenLabel>();
  const unknown: PublicKey[] = [];
  for (const mint of mints) {
    const key = mint.toBase58();
    const known = KNOWN_LABELS[key] ?? labelCache.get(key);
    if (known) labels.set(key, known);
    else unknown.push(mint);
  }

  for (let start = 0; start < unknown.length; start += 50) {
    const chunk = unknown.slice(start, start + 50);
    const metadataAddresses = chunk.map(
      (mint) =>
        PublicKey.findProgramAddressSync(
          [Buffer.from("metadata"), METAPLEX_PROGRAM_ID.toBuffer(), mint.toBuffer()],
          METAPLEX_PROGRAM_ID,
        )[0],
    );
    const infos = await getConnection()
      .getMultipleAccountsInfo([...chunk, ...metadataAddresses])
      .catch(() => null);
    chunk.forEach((mint, index) => {
      const key = mint.toBase58();
      let label: TokenLabel | null = null;
      const mintInfo = infos?.[index];
      if (mintInfo?.owner.equals(TOKEN_2022_PROGRAM_ID)) {
        try {
          const { tlvData } = unpackMint(mint, mintInfo, TOKEN_2022_PROGRAM_ID);
          const raw = getExtensionData(ExtensionType.TokenMetadata, tlvData);
          if (raw) {
            const metadata = unpackTokenMetadata(raw);
            const symbol = clean(metadata.symbol);
            if (symbol) label = { symbol, name: clean(metadata.name) || symbol };
          }
        } catch {
          // No readable metadata on the mint; fall through to Metaplex.
        }
      }
      const metaplexInfo = infos?.[chunk.length + index];
      if (!label && metaplexInfo) label = parseMetaplex(metaplexInfo.data);
      if (label) labelCache.set(key, label);
      labels.set(key, label ?? { symbol: shorten(key), name: "Unknown token" });
    });
  }
  return labels;
}

// ---- liquidity pair ---------------------------------------------------------

export type PairSource = "sol" | "global" | "quoteControl" | "pumpCoin";

/** What a coin is priced and bought in: SOL, USDC, a listed token or a pump coin. */
export type Pair = {
  /** NATIVE_MINT for SOL. */
  mint: PublicKey;
  isSol: boolean;
  source: PairSource;
  quoteTokenProgram: PublicKey;
  decimals: number;
  symbol: string;
  name: string;
  /** Only for a pump coin: its curve (for quoting) and accounts (for creating). */
  pumpQuote?: { curve: PumpQuoteCurve; accounts: PumpQuoteAccounts };
  /** Token-2022 transfer fee the token charges, if any. */
  transferFee: QuoteTransferFee | null;
};

const SOL_PAIR: Pair = {
  mint: NATIVE_MINT,
  isSol: true,
  source: "sol",
  quoteTokenProgram: TOKEN_PROGRAM_ID,
  decimals: 9,
  symbol: "SOL",
  name: "Solana",
  transferFee: null,
};

const PUMP_COIN_REFUSALS = [
  CurveDepthExceededError,
  QuoteBondingCurveNotEligibleError,
  QuoteCurveAwaitingMigrationError,
  QuoteReservesOutOfRangeError,
  QuotePoolNotFoundError,
];

const pairCache = new Map<string, { at: number; pair: Pair }>();

/**
 * Resolves the token a new coin is paired with. Empty, "SOL" or the wrapped
 * SOL mint mean SOL. Anything else must be a token the Pump program accepts.
 */
export async function resolvePair(quote?: string | null): Promise<Pair> {
  const text = (quote ?? "").trim();
  if (!text || text.toUpperCase() === "SOL" || text === NATIVE_MINT.toBase58()) return SOL_PAIR;

  let mint: PublicKey;
  try {
    mint = text.toUpperCase() === "USDC" ? USDC_MINT : new PublicKey(text);
  } catch {
    throw new InputError("That is not a valid token address");
  }
  // The all-zero key is how the program itself writes "SOL".
  if (mint.equals(PublicKey.default)) return SOL_PAIR;
  const key = mint.toBase58();
  // A pump coin's price moves, so its entry is only kept for a few seconds.
  const hit = pairCache.get(key);
  if (hit && Date.now() - hit.at < (hit.pair.source === "pumpCoin" ? 8_000 : 60_000)) {
    return hit.pair;
  }

  const sdk = new OnlinePumpSdk(getConnection());
  let resolved;
  try {
    resolved = await sdk.resolveQuoteMint(mint);
  } catch (error) {
    if (error instanceof UnsupportedQuoteMintError) {
      throw new InputError(
        "Pump does not accept this token as a pair. It has to be a listed token or another pump coin.",
      );
    }
    // The SDK's other refusals of a pump coin explain themselves.
    if (PUMP_COIN_REFUSALS.some((refusal) => error instanceof refusal)) {
      throw new InputError((error as Error).message);
    }
    if (error instanceof Error && /Quote mint account not found/.test(error.message)) {
      throw new InputError("No token exists at that address");
    }
    throw error;
  }

  const [labels, transferFee] = await Promise.all([
    fetchTokenLabels([mint]),
    sdk.fetchQuoteTransferFee(mint),
  ]);
  const label = labels.get(key)!;
  const pair: Pair = {
    mint,
    isSol: false,
    source: resolved.source,
    quoteTokenProgram: resolved.quoteTokenProgram,
    decimals: resolved.decimals,
    symbol: label.symbol,
    name: label.name,
    pumpQuote: resolved.pumpQuote
      ? { curve: resolved.pumpQuote.curve, accounts: resolved.pumpQuote.accounts }
      : undefined,
    transferFee,
  };
  pairCache.set(key, { at: Date.now(), pair });
  return pair;
}

export type ListedToken = { mint: string; symbol: string; name: string; source: PairSource };

let listedCache: { at: number; tokens: ListedToken[] } | undefined;

/** Tokens the program lists as pairs besides SOL (pump coins are not enumerated). */
export async function listPairTokens(): Promise<ListedToken[]> {
  if (listedCache && Date.now() - listedCache.at < 10 * 60_000) return listedCache.tokens;
  const supported = (await new OnlinePumpSdk(getConnection()).fetchSupportedQuoteMints()).filter(
    (entry) => entry.source !== "sol",
  );
  const labels = await fetchTokenLabels(supported.map((entry) => entry.mint));
  const tokens = supported.map((entry) => ({
    mint: entry.mint.toBase58(),
    source: entry.source,
    ...labels.get(entry.mint.toBase58())!,
  }));
  listedCache = { at: Date.now(), tokens };
  return tokens;
}

/** How much of the pair token `wallet` holds, in base units. */
export async function pairBalance(pair: Pair, wallet: PublicKey): Promise<BN> {
  const connection = getConnection();
  if (pair.isSol) return new BN(await connection.getBalance(wallet));
  const address = getAssociatedTokenAddressSync(pair.mint, wallet, true, pair.quoteTokenProgram);
  const info = await connection.getAccountInfo(address);
  if (!info || !info.owner.equals(pair.quoteTokenProgram)) return new BN(0);
  return new BN(unpackAccount(address, info, pair.quoteTokenProgram).amount.toString());
}

// ---- dev buy quote ----------------------------------------------------------

export type LaunchOptions = {
  /** Mayhem mode: an AI agent trades the coin for its first 24 hours. */
  mayhemMode: boolean;
  /** Creator rewards go to the coin's holders instead of the creator. */
  holderReward: boolean;
};

/** The curve `create_v2` will set up, for quoting the first buy against. */
function curveToCreate(state: PumpState, pair: Pair, options: LaunchOptions): BondingCurve {
  return {
    ...newBondingCurve(
      state.global,
      pair.isSol ? PublicKey.default : pair.mint,
      state.quoteControl,
      undefined,
      options.holderReward,
      pair.pumpQuote?.curve,
    ),
    isMayhemMode: options.mayhemMode,
    // The template curve has no creator, which the quote reads as "no creator
    // fee". Ours will have one; which key it is does not matter.
    creator: PUMP_PROGRAM_ID,
  };
}

/** Supply minted at creation. Mayhem mode mints a second billion for its agent. */
const supplyAtCreation = (global: Global, options: LaunchOptions) =>
  options.mayhemMode ? global.tokenTotalSupply.muln(2) : global.tokenTotalSupply;

/** Coins a first buy of `amount` (fees included) receives on the brand-new curve. */
function tokensForBudget(state: PumpState, pair: Pair, options: LaunchOptions, amount: BN): BN {
  return getBuyV3TokenAmountFromQuoteAmount({
    global: state.global,
    feeConfig: state.feeConfig,
    mintSupply: supplyAtCreation(state.global, options),
    bondingCurve: curveToCreate(state, pair, options),
    amount,
    // A new curve holds the whole tradable supply.
    curveBaseTokenBalance: state.global.tokenTotalSupply,
    quoteTransferFee: pair.transferFee,
  });
}

export type Quote = {
  /** Raw coin amount (6 decimals) the dev buy receives. */
  tokens: string;
  /** Total supply, raw, for showing the share bought. */
  totalSupply: string;
  /** What the buy costs, fees included, in the pair's base units. This is the amount to launch with. */
  cost: string;
};

export async function quoteDevBuy(pair: Pair, amount: BN, options: LaunchOptions): Promise<Quote> {
  const state = await fetchPumpState();
  return {
    tokens: amount.isZero() ? "0" : tokensForBudget(state, pair, options, amount).toString(),
    totalSupply: supplyAtCreation(state.global, options).toString(),
    cost: amount.toString(),
  };
}

/**
 * The reverse quote: what a dev buy of `tokens` coins costs at launch. The
 * launch itself always spends an exact budget, so the answer is the smallest
 * budget that buys at least `tokens`, and `tokens` in the result is what that
 * budget really receives.
 */
export async function quoteDevBuyForTokens(pair: Pair, tokens: BN, options: LaunchOptions): Promise<Quote> {
  const state = await fetchPumpState();
  const totalSupply = supplyAtCreation(state.global, options);
  if (tokens.isZero()) return { tokens: "0", totalSupply: totalSupply.toString(), cost: "0" };
  // The curve only sells this many; anything past it would be bought from
  // the pool the coin migrates to, which is not a dev buy.
  const sold = state.global.initialRealTokenReserves;
  if (tokens.gt(sold)) {
    const most = sold.div(new BN(10).pow(new BN(TOKEN_DECIMALS))).toNumber().toLocaleString("en-US");
    throw new InputError(`The bonding curve sells ${most} coins at most. Enter a smaller amount.`);
  }
  let cost: BN;
  let received: BN;
  try {
    cost = getBuyV3QuoteAmountFromTokenAmount({
      global: state.global,
      feeConfig: state.feeConfig,
      mintSupply: totalSupply,
      bondingCurve: curveToCreate(state, pair, options),
      amount: tokens,
      curveBaseTokenBalance: state.global.tokenTotalSupply,
      quoteTransferFee: pair.transferFee,
    });
    received = tokensForBudget(state, pair, options, cost);
    // Rounding can leave the budget a unit or two short of the coins asked for.
    for (let step = 0; received.lt(tokens) && step < 8; step++) {
      cost = cost.addn(1);
      received = tokensForBudget(state, pair, options, cost);
    }
  } catch {
    throw new InputError("That is more coins than a dev buy can get. Try a smaller amount.");
  }
  return { tokens: received.toString(), totalSupply: totalSupply.toString(), cost: cost.toString() };
}

// ---- create transaction -----------------------------------------------------

export type CreateParams = LaunchOptions & {
  user: PublicKey;
  mint: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  pair: Pair;
  /** Dev buy budget in the pair's base units, fees included. Zero creates without buying. */
  amount: BN;
};

/** Rejects combinations the program refuses, before any RPC work. */
function checkOptions(state: PumpState, pair: Pair, options: LaunchOptions) {
  if (options.mayhemMode && !state.global.mayhemModeEnabled) {
    throw new InputError("Mayhem mode is switched off on Pump right now");
  }
  if (options.holderReward && !state.global.isHolderRewardEnabled) {
    throw new InputError("Holder rewards are switched off on Pump right now");
  }
  if (options.mayhemMode && (pair.source === "quoteControl" || pair.source === "pumpCoin")) {
    throw new InputError("Mayhem mode is only available with a SOL or USDC pair");
  }
}

/**
 * Unsigned v0 transaction: create_v2, then (with a dev buy) the creator's
 * token account and a buy_exact_quote_in_v3, all atomic. Required signers:
 * `user` (fee payer, signs in Phantom) and `mint` (fresh keypair generated in
 * the browser).
 *
 * The v3 buy is used because it is the only buy small enough to share a
 * 1232-byte transaction with create_v2 and a priority fee without a lookup
 * table.
 */
export async function buildCreateTransaction(params: CreateParams) {
  const { user, mint, name, symbol, uri, pair, amount, mayhemMode, holderReward } = params;
  const options = { mayhemMode, holderReward };
  const hasBuy = !amount.isZero();
  const connection = getConnection();
  const state = await fetchPumpState();
  checkOptions(state, pair, options);

  const create = await PUMP_SDK.createV2Instruction({
    mint,
    name,
    symbol,
    uri,
    creator: user,
    user,
    mayhemMode,
    holderReward,
    ...(pair.isSol
      ? {}
      : {
          quoteMint: pair.mint,
          quoteTokenProgram: pair.quoteTokenProgram,
          pumpQuote: pair.pumpQuote?.accounts,
        }),
  });
  // The SDK always appends the quote-control account. The program only reads
  // it for a token that Global does not list itself, so for USDC it is 33
  // bytes of dead weight in a transaction that has none to spare.
  if (pair.source === "global" && create.keys.at(-1)?.pubkey.equals(QUOTE_CONTROL_PDA)) {
    create.keys.pop();
  }
  const pumpInstructions: TransactionInstruction[] = [create];

  let tokens = new BN(0);
  if (hasBuy) {
    if (!pair.isSol) {
      const held = await pairBalance(pair, user);
      if (held.lt(amount)) {
        throw new InputError(`The wallet does not hold enough ${pair.symbol} for this buy`);
      }
    }
    tokens = tokensForBudget(state, pair, options, amount);
    if (tokens.lten(0)) throw new InputError("Buy amount is too small to receive any coins");

    const slippage = pair.source === "pumpCoin" ? PUMP_COIN_SLIPPAGE_PERCENT : SLIPPAGE_PERCENT;
    const buy = await PUMP_SDK.buyExactQuoteInV3Instructions({
      bondingCurve: curveToCreate(state, pair, options),
      // Null makes the builder create the creator's token account first.
      associatedUserAccountInfo: null,
      mint,
      user,
      amount: tokens,
      quoteAmount: amount,
      slippage,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      quoteTokenProgram: pair.quoteTokenProgram,
    });
    // On a token pair the builder also creates the fee recipient's token
    // account in case it is missing. It almost never is: skip it when it is
    // there, the transaction needs the bytes.
    const kept: TransactionInstruction[] = [];
    for (const instruction of buy) {
      const createsOtherAccount =
        instruction !== buy.at(-1) &&
        instruction.keys.length >= 3 &&
        !instruction.keys[2].pubkey.equals(user);
      if (createsOtherAccount && (await connection.getAccountInfo(instruction.keys[1].pubkey))) {
        continue;
      }
      kept.push(instruction);
    }
    pumpInstructions.push(...kept);
  }

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const fee = priorityFeeLamports();
  const cuLimit =
    (pair.isSol
      ? hasBuy
        ? CU_LIMITS.createAndBuy
        : CU_LIMITS.create
      : hasBuy
        ? CU_LIMITS.tokenCreateAndBuy
        : CU_LIMITS.tokenCreate) + (mayhemMode ? CU_LIMITS.mayhemExtra : 0);

  // A long name + ticker + metadata link can push the transaction a few bytes
  // over the limit, so try progressively smaller compute-budget prefixes:
  // limit + price, then price alone (the default limit is plenty; the price is
  // rescaled to keep the same total fee), then no priority fee at all.
  const defaultLimit = DEFAULT_CU_PER_INSTRUCTION * pumpInstructions.length;
  const prefixes = [
    [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), priceInstruction(fee, cuLimit)],
    [priceInstruction(fee, defaultLimit)],
    [],
  ];

  let transaction: VersionedTransaction | undefined;
  let size = Infinity;
  let priorityFee = false;
  for (const prefix of prefixes) {
    transaction = compile(user, blockhash, [...prefix, ...pumpInstructions]);
    size = sizeOf(transaction);
    priorityFee = prefix.length > 0 && fee > 0;
    if (size <= MAX_TRANSACTION_BYTES) break;
  }
  if (!transaction || size > MAX_TRANSACTION_BYTES) {
    throw new InputError(
      pair.source === "pumpCoin" && hasBuy
        ? `A coin paired with ${pair.symbol} is too large to create and buy in one transaction. Create it without a dev buy.`
        : "Name, ticker and metadata link are too long to fit in one transaction. Shorten the name or ticker.",
    );
  }

  return { transaction, lastValidBlockHeight, tokens, size, priorityFee };
}

/**
 * Dry-runs a built launch against current chain state. Returns the reason it
 * would fail, or null when it would succeed or the check itself could not run
 * (an RPC hiccup must not block a launch).
 */
export async function precheck(transaction: VersionedTransaction): Promise<string | null> {
  try {
    const result = await simulate(transaction);
    return result.ok ? null : result.reason;
  } catch {
    return null;
  }
}
