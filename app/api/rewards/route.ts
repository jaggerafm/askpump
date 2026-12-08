import { getRewards } from "@/lib/rewards";
import { failure, parsePublicKey, parsePublicKeys } from "@/lib/tx";
import { limited } from "@/lib/limit";

/**
 * GET /api/rewards?wallet=<address>&mints=<a,b> -> creator fees the wallet can
 * claim, per token. `mints` are coins the browser remembers launching, used
 * when the RPC will not search for the wallet's coins itself.
 */
export async function GET(request: Request) {
  const refused = limited(request, "scan", 20);
  if (refused) return refused;
  const query = new URL(request.url).searchParams;
  try {
    const wallet = parsePublicKey(query.get("wallet"), "wallet");
    return Response.json(await getRewards(wallet, parsePublicKeys(query.get("mints"))));
  } catch (error) {
    return failure(error, "rewards");
  }
}
