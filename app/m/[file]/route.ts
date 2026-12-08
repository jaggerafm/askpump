import { readLocal } from "@/lib/storage";

/**
 * GET /m/<name> -> a coin image or metadata JSON kept on this server (see
 * lib/storage.ts). The link is written on-chain at launch, so wallets,
 * explorers and pump.fun fetch it from here. Names are content hashes: a file
 * never changes once written.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const stored = await readLocal(file);
  if (!stored) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(stored.bytes), {
    headers: {
      "content-type": stored.contentType,
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
