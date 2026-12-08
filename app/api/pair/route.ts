import { pairBalance, resolvePair } from "@/lib/pump";
import { failure, parsePublicKey } from "@/lib/tx";
import { limited } from "@/lib/limit";

/**
 * GET /api/pair?quote=<mint|SOL|USDC>&wallet=<address> -> what the token is,
 * whether Pump accepts it as a pair, and how much of it the wallet holds.
 */
export async function GET(request: Request) {
  const refused = limited(request, "read", 120);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  try {
    const pair = await resolvePair(query.get("quote"));
    const wallet = query.get("wallet");
    const balance = wallet ? await pairBalance(pair, parsePublicKey(wallet, "wallet")) : null;
    return Response.json({
      mint: pair.mint.toBase58(),
      isSol: pair.isSol,
      source: pair.source,
      symbol: pair.symbol,
      name: pair.name,
      decimals: pair.decimals,
      balance: balance?.toString() ?? null,
    });
  } catch (error) {
    return failure(error, "pair");
  }
}
