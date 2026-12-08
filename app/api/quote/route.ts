import { TOKEN_DECIMALS, quoteDevBuy, quoteDevBuyForTokens, resolvePair } from "@/lib/pump";
import { failure, parseAmount } from "@/lib/tx";
import { limited } from "@/lib/limit";

/**
 * GET /api/quote?amount=0.5&quote=<mint>&mayhem=1&holders=1 -> coins a dev
 * buy of that size receives at launch. `quote` defaults to SOL.
 * GET /api/quote?tokens=10000000&... -> what buying that many coins costs.
 */
export async function GET(request: Request) {
  const refused = limited(request, "read", 120);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  try {
    const pair = await resolvePair(query.get("quote"));
    const options = {
      mayhemMode: query.get("mayhem") === "1",
      holderReward: query.get("holders") === "1",
    };
    const tokens = query.get("tokens");
    if (tokens !== null) {
      return Response.json(
        await quoteDevBuyForTokens(pair, parseAmount(tokens, TOKEN_DECIMALS, "coins"), options),
      );
    }
    const amount = parseAmount(query.get("amount") ?? "0", pair.decimals, pair.symbol);
    return Response.json(await quoteDevBuy(pair, amount, options));
  } catch (error) {
    return failure(error, "quote");
  }
}
