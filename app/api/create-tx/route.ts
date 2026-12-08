import {
  InputError,
  MAX_NAME_BYTES,
  MAX_SYMBOL_BYTES,
  buildCreateTransaction,
  precheck,
  resolvePair,
} from "@/lib/pump";
import { failure, parseAmount, parsePublicKey, toBase64 } from "@/lib/tx";
import { crossSite, limited } from "@/lib/limit";

const byteLength = (text: string) => new TextEncoder().encode(text).length;

async function parse(body: unknown) {
  const input = (body ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string).trim() : "");

  const name = text("name");
  const symbol = text("symbol");
  const uri = text("uri");
  if (!name) throw new InputError("Coin name is required");
  if (byteLength(name) > MAX_NAME_BYTES) throw new InputError("Coin name is too long");
  if (!symbol) throw new InputError("Ticker is required");
  if (byteLength(symbol) > MAX_SYMBOL_BYTES) throw new InputError("Ticker is too long");
  if (!/^https:\/\/\S+$/.test(uri) || uri.length > 200) throw new InputError("Invalid metadata link");

  const user = parsePublicKey(text("user"), "wallet");
  const mint = parsePublicKey(text("mint"), "coin");
  const pair = await resolvePair(text("quote"));
  const amount = parseAmount(text("amount") || "0", pair.decimals, pair.symbol);

  return {
    user,
    mint,
    name,
    symbol,
    uri,
    pair,
    amount,
    mayhemMode: input.mayhem === true,
    holderReward: input.holders === true,
  };
}

/**
 * POST /api/create-tx -> the unsigned launch transaction, base64. The browser
 * signs it with Phantom and the mint keypair; no key ever reaches the server.
 */
export async function POST(request: Request) {
  const refused = crossSite(request) ?? limited(request, "build", 20);
  if (refused) return refused;
  try {
    const params = await parse(await request.json().catch(() => null));
    const { transaction, lastValidBlockHeight, tokens, priorityFee } =
      await buildCreateTransaction(params);
    // Dry run first, so a launch that cannot succeed is explained here
    // instead of failing in the wallet.
    const problem = await precheck(transaction);
    if (problem) throw new InputError(`This launch would fail on Solana: ${problem}`);
    return Response.json({
      transaction: toBase64(transaction),
      lastValidBlockHeight,
      tokens: tokens.toString(),
      priorityFee,
    });
  } catch (error) {
    return failure(error, "create-tx");
  }
}
