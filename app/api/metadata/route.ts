import { crossSite, limited } from "@/lib/limit";
import { StorageFull, localStorageReady, pinataJwt, saveLocal, sniffImage } from "@/lib/storage";
// POST /api/metadata (multipart): stores the coin image, then a metadata JSON
// pointing at it, and returns the metadata link that goes on-chain. With a
// PINATA_JWT both are pinned to public IPFS through Pinata; without one they
// are kept on this server (see lib/storage.ts).
const PINATA_UPLOAD_URL = "https://uploads.pinata.cloud/v3/files";
const GATEWAY = "https://ipfs.io/ipfs/";
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

async function pin(jwt: string, file: Blob, filename: string): Promise<string> {
  const form = new FormData();
  form.append("file", file, filename);
  form.append("name", filename);
  form.append("network", "public");
  // v0 CIDs ("Qm...") are 13 characters shorter than v1, and the metadata
  // link has to fit in the launch transaction next to everything else.
  form.append("cid_version", "v0");

  const response = await fetch(PINATA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
  });
  const body = await response.json().catch(() => null);
  const cid = body?.data?.cid;
  if (!response.ok || typeof cid !== "string") {
    const detail = body?.error?.message ?? body?.error ?? response.statusText;
    throw new Error(`Pinata upload failed (${response.status}): ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return cid;
}

function optionalUrl(value: FormDataEntryValue | null): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    return new URL(withScheme).toString();
  } catch {
    throw new InputError(`"${text}" is not a valid link`);
  }
}

class InputError extends Error {}

export async function POST(request: Request) {
  const refused = crossSite(request) ?? limited(request, "upload", 6, 200);
  if (refused) return refused;
  const jwt = pinataJwt();
  if (!jwt && !localStorageReady()) {
    return Response.json(
      { error: "Creating coins is not switched on yet: the server has no image storage set up." },
      { status: 503 },
    );
  }

  let metadata: Record<string, unknown>;
  let image: File;
  try {
    const form = await request.formData();
    const file = form.get("file");
    const name = String(form.get("name") ?? "").trim();
    const symbol = String(form.get("symbol") ?? "").trim();
    if (!name || !symbol) throw new InputError("Coin name and ticker are required");
    if (!(file instanceof File)) throw new InputError("Choose an image for the coin");
    if (!IMAGE_TYPES.has(file.type)) throw new InputError("Image must be a .png, .jpg, .gif or .webp");
    if (file.size > MAX_IMAGE_BYTES) throw new InputError("Image must be 15 MB or smaller");
    image = file;

    const links = {
      twitter: optionalUrl(form.get("twitter")),
      telegram: optionalUrl(form.get("telegram")),
      website: optionalUrl(form.get("website")),
    };
    metadata = {
      name,
      symbol,
      description: String(form.get("description") ?? "").trim(),
      showName: true,
      createdOn: "https://pump.fun",
      // Absent links are left out rather than written as empty strings.
      ...Object.fromEntries(Object.entries(links).filter(([, value]) => value)),
    };
  } catch (error) {
    if (error instanceof InputError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    return Response.json({ error: "Could not read the upload" }, { status: 400 });
  }

  try {
    // Trust the bytes, not the type the browser reported.
    const bytes = new Uint8Array(await image.arrayBuffer());
    const kind = sniffImage(bytes);
    if (!kind) {
      return Response.json({ error: "That file is not a valid .png, .jpg, .gif or .webp image" }, { status: 400 });
    }

    if (!jwt) {
      const imageUrl = await saveLocal(bytes, kind);
      const json = new TextEncoder().encode(JSON.stringify({ ...metadata, image: imageUrl }));
      return Response.json({ uri: await saveLocal(json, "json"), image: imageUrl });
    }

    const imageCid = await pin(jwt, image, image.name || "image");
    const imageUrl = GATEWAY + imageCid;
    const json = new Blob([JSON.stringify({ ...metadata, image: imageUrl })], {
      type: "application/json",
    });
    const metadataCid = await pin(jwt, json, "metadata.json");
    return Response.json({ uri: GATEWAY + metadataCid, image: imageUrl });
  } catch (error) {
    console.error("metadata upload failed", error);
    if (error instanceof StorageFull) return Response.json({ error: error.message }, { status: 507 });
    return Response.json(
      { error: jwt ? (error as Error).message : "Could not store the image. Try again." },
      { status: 502 },
    );
  }
}
