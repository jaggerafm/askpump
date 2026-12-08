// Server-side only: small in-memory guards for a publicly reachable site.
// They stop one visitor, or another website, from spending the RPC and IPFS
// quotas the server pays for. Counters live in this process and reset on
// restart, which is fine for that purpose.

type Window = { start: number; count: number };
const windows = new Map<string, Window>();

function hit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  if (windows.size > 20_000) {
    for (const [name, entry] of windows) if (now - entry.start > 3_600_000) windows.delete(name);
  }
  const entry = windows.get(key);
  if (!entry || now - entry.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    return true;
  }
  entry.count++;
  return entry.count <= max;
}

/**
 * The visitor's address as the reverse proxy reports it. The app only listens
 * on loopback in production, so the header cannot be forged from outside.
 */
function clientOf(request: Request): string {
  return (
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "local"
  );
}

const tooMany = () =>
  Response.json(
    { error: "Too many requests. Wait a minute and try again." },
    { status: 429, headers: { "retry-after": "60" } },
  );

/**
 * Allows `perMinute` calls per visitor to `bucket`, and optionally `perHour`
 * across all visitors. Returns the response to send when the limit is hit.
 */
export function limited(
  request: Request,
  bucket: string,
  perMinute: number,
  perHourOverall?: number,
): Response | null {
  if (!hit(`${bucket}:${clientOf(request)}`, perMinute, 60_000)) return tooMany();
  if (perHourOverall && !hit(`${bucket}:*`, perHourOverall, 3_600_000)) return tooMany();
  return null;
}

/**
 * Refuses browser requests made from another website. Requests without an
 * Origin header (same-origin GETs, scripts) pass; the rate limits cover those.
 */
export function crossSite(request: Request): Response | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    if (new URL(origin).host === host) return null;
  } catch {
    // Unparseable origin: treat as foreign.
  }
  return Response.json({ error: "Cross-site requests are not allowed" }, { status: 403 });
}
