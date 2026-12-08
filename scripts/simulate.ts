// Dry run: builds the launch transactions exactly as the site does and
// simulates them on mainnet without signatures. Nothing is sent or spent.
//
//   npm run simulate                     every case below
//   npm run simulate -- <wallet>         use a specific wallet as the SOL stand-in
//
// Run it after bumping @pump-fun/pump-sdk to confirm the instructions still
// match the on-chain program.
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PUMP_PROGRAM_ID } from "@pump-fun/pump-sdk";
import {
  buildCreateTransaction,
  getConnection,
  listPairTokens,
  resolvePair,
  RPC_URL,
  type Pair,
} from "../lib/pump";
import { parseAmount } from "../lib/tx";

async function rpc(method: string, params: unknown[]) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
      continue;
    }
    const body = await response.json().catch(() => null);
    if (body?.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body?.result;
  }
  throw new Error(`${method}: rate limited`);
}

/** Any wallet that just paid for a pump transaction will do as a stand-in. */
async function findFundedWallet(): Promise<PublicKey> {
  const connection = getConnection();
  const signatures = await connection.getSignaturesForAddress(PUMP_PROGRAM_ID, { limit: 20 });
  for (const { signature, err } of signatures) {
    if (err) continue;
    // Raw RPC call: web3.js v1 cannot decode the newer transaction versions.
    const transaction = await rpc("getTransaction", [
      signature,
      { encoding: "json", maxSupportedTransactionVersion: 1 },
    ]).catch(() => null);
    const key: string | undefined = transaction?.transaction?.message?.accountKeys?.[0];
    if (!key) continue;
    const payer = new PublicKey(key);
    if ((await connection.getBalance(payer)) > 2e9) return payer;
  }
  throw new Error("Could not find a funded stand-in wallet; pass one as the first argument");
}

/**
 * A wallet that holds the pair token in its standard account, plus some SOL:
 * taken from the token balances of the mint's most recent transactions.
 */
async function findHolder(pair: Pair): Promise<{ wallet: PublicKey; amount: bigint } | null> {
  const connection = getConnection();
  const mint = pair.mint.toBase58();
  const signatures = await rpc("getSignaturesForAddress", [mint, { limit: 25 }]).catch(() => []);
  const seen = new Set<string>();
  for (const { signature, err } of signatures ?? []) {
    if (err) continue;
    const transaction = await rpc("getTransaction", [
      signature,
      { encoding: "json", maxSupportedTransactionVersion: 1 },
    ]).catch(() => null);
    const keys: string[] = [
      ...(transaction?.transaction?.message?.accountKeys ?? []),
      ...(transaction?.meta?.loadedAddresses?.writable ?? []),
      ...(transaction?.meta?.loadedAddresses?.readonly ?? []),
    ];
    for (const balance of transaction?.meta?.postTokenBalances ?? []) {
      if (balance.mint !== mint || !balance.owner || seen.has(balance.owner)) continue;
      seen.add(balance.owner);
      const amount = BigInt(balance.uiTokenAmount.amount);
      if (amount < 20n * 10n ** BigInt(pair.decimals > 2 ? pair.decimals - 2 : 0)) continue;
      const wallet = new PublicKey(balance.owner);
      if (!PublicKey.isOnCurve(wallet.toBytes())) continue;
      const standard = getAssociatedTokenAddressSync(pair.mint, wallet, true, pair.quoteTokenProgram);
      if (standard.toBase58() !== keys[balance.accountIndex]) continue;
      if ((await connection.getBalance(wallet)) < 5e7) continue;
      return { wallet, amount };
    }
  }
  return null;
}

type Case = {
  label: string;
  user: PublicKey;
  pair: Pair;
  amount: string;
  name?: string;
  symbol?: string;
  uri?: string;
  mayhemMode?: boolean;
  holderReward?: boolean;
};

const SHORT_URI = "https://ipfs.io/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const LONG_URI = "https://ipfs.io/ipfs/bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";

async function run(test: Case) {
  const connection = getConnection();
  const mint = Keypair.generate().publicKey;
  const amount = parseAmount(test.amount, test.pair.decimals);
  console.log(`\n${test.label}`);

  let built;
  try {
    built = await buildCreateTransaction({
      user: test.user,
      mint,
      name: test.name ?? "Simulation Coin",
      symbol: test.symbol ?? "SIM",
      uri: test.uri ?? SHORT_URI,
      pair: test.pair,
      amount,
      mayhemMode: test.mayhemMode ?? false,
      holderReward: test.holderReward ?? false,
    });
  } catch (error) {
    console.log(`  NOT BUILT  ${(error as Error).message}`);
    return false;
  }
  const { transaction, tokens, size, priorityFee } = built;

  const tokenAccount = getAssociatedTokenAddressSync(mint, test.user, true, TOKEN_2022_PROGRAM_ID);
  const balanceBefore = await connection.getBalance(test.user);
  const { value } = await connection.simulateTransaction(transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    accounts: { encoding: "base64", addresses: [tokenAccount.toBase58(), test.user.toBase58()] },
  });

  console.log(`  tx size      ${size} / 1232 bytes, ${transaction.message.compiledInstructions.length} instructions, priority fee ${priorityFee ? "yes" : "NO"}`);
  if (value.err) {
    console.log("  FAILED", JSON.stringify(value.err));
    console.log((value.logs ?? []).slice(-12).join("\n"));
    return false;
  }
  console.log(`  CU used      ${value.unitsConsumed}`);
  const [tokenAccountAfter, userAfter] = value.accounts ?? [];
  if (userAfter) {
    console.log(`  SOL spent    ${((balanceBefore - userAfter.lamports) / 1e9).toFixed(6)} (rent + fees${test.pair.isSol ? " + buy" : ""})`);
  }
  if (!amount.isZero()) {
    // SPL token account layout: amount is a u64 at offset 64.
    const data = Buffer.from(tokenAccountAfter?.data[0] ?? "", "base64");
    const received = data.length >= 72 ? data.readBigUInt64LE(64) : 0n;
    console.log(`  quoted       ${tokens.toString()}`);
    console.log(`  received     ${received.toString()}`);
    if (received.toString() !== tokens.toString()) {
      console.log("  MISMATCH between quote and simulated balance");
      return false;
    }
  }
  console.log("  OK");
  return true;
}

async function main() {
  const user = process.argv[2] ? new PublicKey(process.argv[2]) : await findFundedWallet();
  console.log(`RPC       ${new URL(RPC_URL).host}`);
  console.log(`stand-in  ${user.toBase58()}`);

  const sol = await resolvePair("SOL");
  const cases: Case[] = [
    { label: "SOL pair, 0.1 SOL dev buy", user, pair: sol, amount: "0.1" },
    { label: "SOL pair, longest name + ticker", user, pair: sol, amount: "0.1", name: "N".repeat(32), symbol: "S".repeat(10) },
    { label: "SOL pair, longest name + ticker + CIDv1 link", user, pair: sol, amount: "0.1", name: "N".repeat(32), symbol: "S".repeat(10), uri: LONG_URI },
    { label: "SOL pair, create only", user, pair: sol, amount: "0" },
    { label: "SOL pair, rewards to holders, 0.1 SOL dev buy", user, pair: sol, amount: "0.1", holderReward: true },
    { label: "SOL pair, mayhem mode, 0.1 SOL dev buy", user, pair: sol, amount: "0.1", mayhemMode: true },
    { label: "SOL pair, mayhem mode + holders, longest name + ticker", user, pair: sol, amount: "0.1", mayhemMode: true, holderReward: true, name: "N".repeat(32), symbol: "S".repeat(10) },
  ];

  const usdc = await resolvePair("USDC");
  const usdcHolder = await findHolder(usdc);
  if (usdcHolder) {
    console.log(`USDC stand-in  ${usdcHolder.wallet.toBase58()}`);
    cases.push(
      { label: "USDC pair, 0.1 USDC dev buy", user: usdcHolder.wallet, pair: usdc, amount: "0.1" },
      { label: "USDC pair, longest name + ticker", user: usdcHolder.wallet, pair: usdc, amount: "0.1", name: "N".repeat(32), symbol: "S".repeat(10) },
      { label: "USDC pair, mayhem mode + holders", user: usdcHolder.wallet, pair: usdc, amount: "0.1", mayhemMode: true, holderReward: true },
      { label: "USDC pair, create only", user, pair: usdc, amount: "0" },
    );
  } else {
    console.log("No USDC stand-in found: USDC cases skipped");
  }

  // One listed token, as the "Custom" option would use it.
  for (const token of (await listPairTokens()).filter((entry) => entry.source === "quoteControl")) {
    const pair = await resolvePair(token.mint);
    const holder = await findHolder(pair);
    if (!holder) continue;
    console.log(`${pair.symbol} stand-in  ${holder.wallet.toBase58()}`);
    // A thousandth of what the stand-in holds, in whole base units.
    const spend = (holder.amount / 1000n).toString().padStart(pair.decimals + 1, "0");
    const amount = `${spend.slice(0, -pair.decimals)}.${spend.slice(-pair.decimals)}`;
    cases.push(
      { label: `${pair.symbol} pair (listed token), ${amount} ${pair.symbol} dev buy`, user: holder.wallet, pair, amount },
      { label: `${pair.symbol} pair, rewards to holders, longest name + ticker`, user: holder.wallet, pair, amount, holderReward: true, name: "N".repeat(32), symbol: "S".repeat(10) },
    );
    break;
  }

  const results: boolean[] = [];
  for (const test of cases) results.push(await run(test));
  if (results.includes(false)) process.exit(1);
  console.log("\nAll simulations succeeded");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
