import { fetchPumpState, listPairTokens } from "@/lib/pump";
import { failure } from "@/lib/tx";
import { limited } from "@/lib/limit";

/**
 * GET /api/pairs -> the tokens Pump lists as liquidity pairs besides SOL, and
 * which launch options the program currently has switched on.
 */
export async function GET(request: Request) {
  const refused = limited(request, "read", 120);
  if (refused) return refused;
  try {
    const [tokens, { global }] = await Promise.all([listPairTokens(), fetchPumpState()]);
    return Response.json({
      tokens,
      mayhemEnabled: global.mayhemModeEnabled,
      holderRewardsEnabled: global.isHolderRewardEnabled,
    });
  } catch (error) {
    return failure(error, "pairs");
  }
}
