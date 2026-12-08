// Server-side only: where a coin's image and metadata JSON are kept.
//
// Two options, chosen by the environment:
//  - PINATA_JWT set: files are pinned to public IPFS through Pinata.
//  - otherwise, MEDIA_DIR + PUBLIC_URL set: files are written to MEDIA_DIR on
//    this server and served from PUBLIC_URL/m/<name>. No account needed, but
//    every launched coin then points at this server for good: the directory
//    has to be kept (and moved along) for as long as the coins should show
//    their image.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export type ImageKind = "png" | "jpg" | "gif" | "webp";
export type StoredKind = ImageKind | "json";

/** Names this module writes and serves: 24 hex characters of the content hash plus a known extension. */
const STORED_NAME = /^[0-9a-f]{24}\.(png|jpg|gif|webp|json)$/;

const CONTENT_TYPES: Record<StoredKind, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  json: "application/json; charset=utf-8",
};

const DEFAULT_MAX_BYTES = 20 * 1024 ** 3;

export class StorageFull extends Error {}

/** The image format the bytes really are, whatever the upload claimed. */
export function sniffImage(bytes: Uint8Array): ImageKind | null {
  const starts = (signature: number[], offset = 0) =>
    bytes.length >= offset + signature.length && signature.every((byte, i) => bytes[offset + i] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (starts([0xff, 0xd8, 0xff])) return "jpg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "webp";
  return null;
}

type LocalStore = { dir: string; baseUrl: string; maxBytes: number };

function localStore(): LocalStore | null {
  const dir = process.env.MEDIA_DIR?.trim();
  const baseUrl = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (!dir || !baseUrl || !/^https?:\/\//.test(baseUrl)) return null;
  const maxBytes = Number(process.env.MEDIA_MAX_BYTES) || DEFAULT_MAX_BYTES;
  return { dir: path.resolve(dir), baseUrl, maxBytes };
}

export const pinataJwt = () => process.env.PINATA_JWT?.trim() || null;

/** True when coin images can be stored somewhere, i.e. coins can be created. */
export const storageReady = () => pinataJwt() !== null || localStore() !== null;
export const localStorageReady = () => localStore() !== null;

// Bytes in MEDIA_DIR, counted once per process and kept up to date after that.
let usedBytes: Promise<number> | null = null;
async function measure(dir: string): Promise<number> {
  await mkdir(/* turbopackIgnore: true */ dir, { recursive: true });
  let total = 0;
  for (const name of await readdir(/* turbopackIgnore: true */ dir)) {
    total += (await stat(/* turbopackIgnore: true */ path.join(dir, name)).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Writes `bytes` under a name taken from their hash and returns the public
 * URL. The same content always gets the same name, so repeats cost nothing.
 */
export async function saveLocal(bytes: Uint8Array, kind: StoredKind): Promise<string> {
  const store = localStore();
  if (!store) throw new Error("Local storage is not configured");
  const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}.${kind}`;
  const target = path.join(/* turbopackIgnore: true */ store.dir, name);
  const url = `${store.baseUrl}/m/${name}`;

  usedBytes ??= measure(store.dir);
  const used = await usedBytes;
  if (await stat(/* turbopackIgnore: true */ target).catch(() => null)) return url;
  if (used + bytes.length > store.maxBytes) throw new StorageFull("Image storage on this site is full");

  const partial = `${target}.${process.pid}.${Date.now()}.part`;
  await writeFile(/* turbopackIgnore: true */ partial, bytes, { mode: 0o600 });
  await rename(/* turbopackIgnore: true */ partial, target);
  usedBytes = Promise.resolve(used + bytes.length);
  return url;
}

/** A stored file by its public name, or null when there is no such file. */
export async function readLocal(name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  const store = localStore();
  if (!store || !STORED_NAME.test(name)) return null;
  const bytes = await readFile(/* turbopackIgnore: true */ path.join(store.dir, name)).catch(() => null);
  if (!bytes) return null;
  return { bytes, contentType: CONTENT_TYPES[name.split(".")[1] as StoredKind] };
}
