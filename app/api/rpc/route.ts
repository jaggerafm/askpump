import { RPC_URL } from "@/lib/tx";
import { crossSite, limited } from "@/lib/limit";

// The browser talks to Solana through this proxy so the RPC URL (and any API
// key in it) stays on the server. Only what the launch flow needs is allowed.
const ALLOWED_METHODS = new Set([
  "getBalance",
  "getBlockHeight",
  "getSignatureStatuses",
  "sendTransaction",
]);

export async function POST(request: Request) {
  const refused = crossSite(request) ?? limited(request, "rpc", 300);
  if (refused) return refused;
  const body = await request.json().catch(() => null);
  const method = body && !Array.isArray(body) ? body.method : undefined;
  if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) {
    return Response.json(
      { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32601, message: "Method not allowed" } },
      { status: 403 },
    );
  }

  try {
    const upstream = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    console.error("rpc proxy failed", error);
    return Response.json(
      { jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message: "Could not reach the Solana RPC" } },
      { status: 502 },
    );
  }
}
