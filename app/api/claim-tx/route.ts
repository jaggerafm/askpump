import { buildClaim } from "@/lib/rewards";
import { failure, parsePublicKey, parsePublicKeys } from "@/lib/tx";
import { crossSite, limited } from "@/lib/limit";

/**
 * POST /api/claim-tx {wallet, mints} -> the unsigned transactions that pay the
 * wallet's creator fees out to it. `followUp` asks for another round once
 * these have confirmed.
 */
export async function POST(request: Request) {
  const refused = crossSite(request) ?? limited(request, "build", 20);
  if (refused) return refused;
  try {
    const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const wallet = parsePublicKey(body.wallet, "wallet");
    const mints = parsePublicKeys(Array.isArray(body.mints) ? body.mints.join(",") : body.mints);
    return Response.json(await buildClaim(wallet, mints));
  } catch (error) {
    return failure(error, "claim-tx");
  }
}
