import { buildClose } from "@/lib/rent";
import { failure, parsePublicKey } from "@/lib/tx";
import { crossSite, limited } from "@/lib/limit";

/**
 * POST /api/close-tx {wallet} -> the unsigned transactions that close the
 * wallet's empty token accounts and return their rent.
 */
export async function POST(request: Request) {
  const refused = crossSite(request) ?? limited(request, "build", 20);
  if (refused) return refused;
  try {
    const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    return Response.json(await buildClose(parsePublicKey(body.wallet, "wallet")));
  } catch (error) {
    return failure(error, "close-tx");
  }
}
