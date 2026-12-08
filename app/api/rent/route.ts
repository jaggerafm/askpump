import { getReclaimableRent } from "@/lib/rent";
import { failure, parsePublicKey } from "@/lib/tx";
import { limited } from "@/lib/limit";

/** GET /api/rent?wallet=<address> -> empty token accounts and the SOL locked in them. */
export async function GET(request: Request) {
  const refused = limited(request, "scan", 20);
  if (refused) return refused;
  try {
    const wallet = parsePublicKey(new URL(request.url).searchParams.get("wallet"), "wallet");
    return Response.json(await getReclaimableRent(wallet));
  } catch (error) {
    return failure(error, "rent");
  }
}
