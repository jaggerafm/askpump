// Server-side only: what a wallet has earned in creator fees, and the
// transactions that pay it out.
//
// Creator fees sit in up to four places:
//   1. the wallet's creator vault on the Pump program (bonding-curve trades),
//   2. its creator vault on PumpSwap (trades after a coin graduates),
//   3. on each coin's bonding curve, until someone "sweeps" them to (1),
//   4. in each graduated coin's pool, until swept to (2).
// Claiming sweeps 3 and 4, then collects 1 and 2 into the wallet.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import {
  OnlinePumpSdk,
  PUMP_AMM_PROGRAM_ID,
  PUMP_PROGRAM_ID,
  PUMP_SDK,
  bondingCurvePda,
  normalizeQuoteMint,
} from "@pump-fun/pump-sdk";
import { PUMP_AMM_SDK } from "@pump-fun/pump-sdk/swap";
import { fetchTokenLabels } from "./pump";
import { InputError, getConnection, maintenanceFeeLamports, pack, toBase64, withBudget } from "./tx";

// Byte offsets of the creator key inside the two account layouts.
const CURVE_CREATOR_OFFSET = 8 + 8 * 5 + 1;
const POOL_COIN_CREATOR_OFFSET = 8 + 1 + 2 + 32 * 6 + 8;

/** Fees smaller than this are left where they are: sweeping them costs more attention than they are worth. */
const MIN_SWEEP = new BN(1_000);
/** At most this many transactions per round, so one Phantom prompt stays readable. */
const MAX_TRANSACTIONS_PER_ROUND = 6;

type Unswept = {
  /** Where the fees sit. */
  where: "curve" | "pool";
  /** The coin, when it could be identified. */
  mint: PublicKey | null;
  /** Token the fees are in (NATIVE_MINT for SOL). */
  quote: PublicKey;
  amount: BN;
  /** The pool's own creator key: what the pool sweep has to be addressed to. */
  coinCreator: PublicKey;
};

type RewardState = {
  /** Coins this wallet is the creator of, as far as could be found. */
  coins: number;
  /** False when the RPC refused the account search and only known coins were checked. */
  complete: boolean;
  unswept: Unswept[];
  vaults: { mint: PublicKey; quoteTokenProgram: PublicKey; pumpVault: BN; ammVault: BN }[];
};

async function searchByCreator(programId: PublicKey, offset: number, creator: PublicKey) {
  return getConnection().getProgramAccounts(programId, {
    filters: [{ memcmp: { offset, bytes: creator.toBase58() } }],
  });
}

/** The coin a bonding curve belongs to: the mint of the token account it owns. */
async function mintOfCurve(curve: PublicKey): Promise<PublicKey | null> {
  for (const programId of [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID]) {
    const { value } = await getConnection()
      .getTokenAccountsByOwner(curve, { programId })
      .catch(() => ({ value: [] }));
    const data = value[0]?.account.data;
    if (data && data.length >= 32) return new PublicKey(data.subarray(0, 32));
  }
  return null;
}

async function loadRewardState(wallet: PublicKey, knownMints: PublicKey[]): Promise<RewardState> {
  const connection = getConnection();
  const sdk = new OnlinePumpSdk(connection);
  const curveToMint = new Map(knownMints.map((mint) => [bondingCurvePda(mint).toBase58(), mint]));

  let complete = true;
  const [curveAccounts, poolAccounts] = await Promise.all([
    searchByCreator(PUMP_PROGRAM_ID, CURVE_CREATOR_OFFSET, wallet).catch(() => null),
    searchByCreator(PUMP_AMM_PROGRAM_ID, POOL_COIN_CREATOR_OFFSET, wallet).catch(() => null),
  ]);

  // Curves: from the search, or (when the RPC refuses it) only the coins the
  // caller knows about.
  let curves = curveAccounts;
  if (!curves) {
    complete = false;
    const addresses = knownMints.map((mint) => bondingCurvePda(mint));
    const infos = addresses.length ? await connection.getMultipleAccountsInfo(addresses) : [];
    curves = addresses.flatMap((pubkey, index) => (infos[index] ? [{ pubkey, account: infos[index]! }] : []));
  }
  if (!poolAccounts) complete = false;

  const unswept: Unswept[] = [];
  const quotes = new Map<string, PublicKey>();
  let coins = 0;

  for (const { pubkey, account } of curves) {
    const curve = PUMP_SDK.decodeBondingCurveNullable(account);
    if (!curve || !curve.creator.equals(wallet)) continue;
    coins++;
    const quote = normalizeQuoteMint(curve.quoteMint);
    quotes.set(quote.toBase58(), quote);
    if (curve.creatorFee.lt(MIN_SWEEP)) continue;
    const mint = curveToMint.get(pubkey.toBase58()) ?? (await mintOfCurve(pubkey));
    unswept.push({ where: "curve", mint, quote, amount: curve.creatorFee, coinCreator: wallet });
  }

  for (const { account } of poolAccounts ?? []) {
    let pool;
    try {
      pool = PUMP_AMM_SDK.decodePool(account);
    } catch {
      continue;
    }
    if (!pool.coinCreator.equals(wallet)) continue;
    const quote = normalizeQuoteMint(pool.quoteMint);
    quotes.set(quote.toBase58(), quote);
    const fees: BN = pool.creatorFees ?? new BN(0);
    if (fees.lt(MIN_SWEEP)) continue;
    unswept.push({ where: "pool", mint: pool.baseMint, quote, amount: fees, coinCreator: pool.coinCreator });
  }

  // Vaults in SOL, in every token Pump lists, and in whatever else this
  // wallet's coins are paired with.
  const balances = await sdk.getCreatorVaultQuoteBalances(wallet, [...quotes.values()]);
  return {
    coins,
    complete,
    unswept,
    vaults: balances.map(({ mint, quoteTokenProgram, pumpVault, ammVault }) => ({
      mint,
      quoteTokenProgram,
      pumpVault,
      ammVault,
    })),
  };
}

export type RewardBalance = {
  mint: string;
  symbol: string;
  decimals: number;
  /** Ready to collect, base units. */
  vault: string;
  /** Still on the coins, swept as part of a claim. */
  unswept: string;
  total: string;
};

export type Rewards = {
  balances: RewardBalance[];
  coins: number;
  /** False when the RPC would not search for the wallet's coins. */
  complete: boolean;
  /** Fees on a coin that could not be identified, so cannot be swept from here. */
  unidentified: number;
};

async function decimalsOf(mints: PublicKey[]): Promise<Map<string, number>> {
  const result = new Map<string, number>([[NATIVE_MINT.toBase58(), 9]]);
  const tokens = mints.filter((mint) => !mint.equals(NATIVE_MINT));
  if (tokens.length === 0) return result;
  const infos = await getConnection().getMultipleAccountsInfo(tokens);
  tokens.forEach((mint, index) => {
    // Both token programs keep a mint's decimals at byte 44.
    const data = infos[index]?.data;
    result.set(mint.toBase58(), data && data.length > 44 ? data[44] : 0);
  });
  return result;
}

/** What `wallet` can claim right now, per token, largest first (SOL always listed). */
export async function getRewards(wallet: PublicKey, knownMints: PublicKey[] = []): Promise<Rewards> {
  const state = await loadRewardState(wallet, knownMints);
  const totals = new Map<string, { mint: PublicKey; vault: BN; unswept: BN }>();
  const entry = (mint: PublicKey) => {
    const key = mint.toBase58();
    if (!totals.has(key)) totals.set(key, { mint, vault: new BN(0), unswept: new BN(0) });
    return totals.get(key)!;
  };
  entry(NATIVE_MINT);
  for (const vault of state.vaults) {
    const total = vault.pumpVault.add(vault.ammVault);
    if (!total.isZero()) entry(vault.mint).vault.iadd(total);
  }
  for (const fee of state.unswept) entry(fee.quote).unswept.iadd(fee.amount);

  const mints = [...totals.values()].map((total) => total.mint);
  const [labels, decimals] = await Promise.all([fetchTokenLabels(mints), decimalsOf(mints)]);
  return {
    coins: state.coins,
    complete: state.complete,
    unidentified: state.unswept.filter((fee) => !fee.mint).length,
    balances: [...totals.values()].map(({ mint, vault, unswept }) => ({
      mint: mint.toBase58(),
      symbol: labels.get(mint.toBase58())!.symbol,
      decimals: decimals.get(mint.toBase58()) ?? 0,
      vault: vault.toString(),
      unswept: unswept.toString(),
      total: vault.add(unswept).toString(),
    })),
  };
}

export type ClaimPlan = {
  /** Unsigned transactions, base64, to sign and send in order. */
  transactions: string[];
  lastValidBlockHeight: number;
  /** True when a second round is needed once these have confirmed. */
  followUp: boolean;
};

/**
 * Builds the transactions that move everything claimable into the wallet.
 * Each one is simulated first, so a claim that cannot succeed is reported
 * here instead of in Phantom.
 */
export async function buildClaim(wallet: PublicKey, knownMints: PublicKey[] = []): Promise<ClaimPlan> {
  const connection = getConnection();
  const sdk = new OnlinePumpSdk(connection);
  const state = await loadRewardState(wallet, knownMints);
  const programOf = (quote: PublicKey) =>
    state.vaults.find((vault) => vault.mint.equals(quote))?.quoteTokenProgram ?? TOKEN_PROGRAM_ID;

  const sweeps: { fee: Unswept; instruction: TransactionInstruction }[] = [];
  for (const fee of state.unswept) {
    if (!fee.mint) continue;
    const shared = { payer: wallet, mint: fee.mint, quoteMint: fee.quote, quoteTokenProgram: programOf(fee.quote) };
    sweeps.push({
      fee,
      instruction:
        fee.where === "curve"
          ? await PUMP_SDK.sweepCreatorFeeInstruction({ ...shared, creator: wallet })
          : await PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...shared, coinCreator: fee.coinCreator }),
    });
  }
  const swept = (quote: PublicKey, where: Unswept["where"]) =>
    sweeps.some(({ fee }) => fee.where === where && fee.quote.equals(quote));

  // One group of collect instructions per token. With `includeSwept`, legs
  // whose vault is empty now but will be filled by a sweep in the same
  // transaction are kept (SOL only: those legs need no account to pre-exist).
  const collects = async (includeSwept: boolean) => {
    const groups: TransactionInstruction[][] = [];
    for (const vault of state.vaults) {
      const isSol = vault.mint.equals(NATIVE_MINT);
      const wantPump = !vault.pumpVault.isZero() || (includeSwept && isSol && swept(vault.mint, "curve"));
      const wantAmm = !vault.ammVault.isZero() || (includeSwept && isSol && swept(vault.mint, "pool"));
      if (!wantPump && !wantAmm) continue;
      const all = isSol
        ? await sdk.collectCoinCreatorFeeInstructions(wallet, wallet)
        : await sdk.collectCoinCreatorFeeV2Instructions(wallet, vault.mint, vault.quoteTokenProgram, wallet);
      // The Pump collect is the one instruction addressed to the Pump
      // program; the rest (account setup, PumpSwap collect, unwrap) is the
      // PumpSwap leg. A token collect needs the creator's token account,
      // which only the PumpSwap leg's setup creates, so keep setup with either.
      const isPump = (instruction: TransactionInstruction) => instruction.programId.equals(PUMP_PROGRAM_ID);
      const isAmm = (instruction: TransactionInstruction) => instruction.programId.equals(PUMP_AMM_PROGRAM_ID);
      const kept = all.filter((instruction) => {
        if (isPump(instruction)) return wantPump;
        if (isAmm(instruction)) return wantAmm;
        return isSol ? wantAmm : true;
      });
      if (kept.length > 0) groups.push(kept);
    }
    return groups;
  };

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const fee = maintenanceFeeLamports();
  const finish = async (batches: TransactionInstruction[][], followUp: boolean): Promise<ClaimPlan> => {
    const limited = batches.slice(0, MAX_TRANSACTIONS_PER_ROUND);
    const transactions: string[] = [];
    for (const batch of limited) {
      transactions.push(toBase64(await withBudget(wallet, blockhash, batch, fee)));
    }
    return { transactions, lastValidBlockHeight, followUp: followUp || limited.length < batches.length };
  };

  if (sweeps.length === 0) {
    const groups = await collects(false);
    if (groups.length === 0) throw new InputError("There is nothing to claim right now");
    return finish(pack(wallet, blockhash, groups), false);
  }

  // The common case: a few SOL coins. Sweep and collect in one transaction.
  const onlySol = sweeps.every(({ fee: { quote } }) => quote.equals(NATIVE_MINT));
  if (onlySol) {
    const groups = await collects(true);
    const combined = [...sweeps.map(({ instruction }) => instruction), ...groups.flat()];
    const solGroup = groups.find((group) => group.length > 0);
    if (solGroup) {
      try {
        const batches = pack(wallet, blockhash, [combined]);
        if (batches.length === 1) return await finish(batches, false);
      } catch {
        // Too large for one transaction: sweep first, collect in a second round.
      }
    }
  }
  return finish(
    pack(
      wallet,
      blockhash,
      sweeps.map(({ instruction }) => [instruction]),
    ),
    true,
  );
}
