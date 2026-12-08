import { HttpError } from "./http";

// Minimal Supabase Storage client over its REST API, used only on the server with the service_role
// key. The bucket is private: nothing in it is reachable without a short-lived signed URL.

export const PHOTO_BUCKET = process.env.SUPABASE_PHOTO_BUCKET || "ar-photos";
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

type Config = { url: string; key: string };

function config(): Config | null {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url, key } : null;
}

export const storageConfigured = () => config() !== null;

function requireConfig(): Config {
  const c = config();
  if (!c) throw new HttpError(503, "photo sharing is not configured");
  return c;
}

const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { url, key } = requireConfig();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${key}`);
  headers.set("apikey", key);
  try {
    return await fetch(`${url}/storage/v1${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
    });
  } catch (e) {
    console.error("storage request failed", path.split("?")[0], e);
    throw new HttpError(502, "storage unavailable");
  }
}

async function expectOk(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  const body = await res.text().catch(() => "");
  console.error(`storage ${what} failed: ${res.status} ${body.slice(0, 300)}`);
  throw new HttpError(502, "storage unavailable");
}

// A one-time upload URL the app PUTs the file to directly, so the bytes never pass through a
// Vercel Function. Supabase keeps these valid for two hours.
export async function createSignedUploadUrl(objectKey: string): Promise<string> {
  const res = await expectOk(
    await call(`/object/upload/sign/${PHOTO_BUCKET}/${encodeKey(objectKey)}`, { method: "POST" }),
    "sign upload",
  );
  const { url } = (await res.json()) as { url: string };
  return `${requireConfig().url}/storage/v1${url}`;
}

export type ObjectHead = { size: number; contentType: string | null; firstBytes: Uint8Array };

// Size, stored content type and the first bytes (for the file signature) of an object, or null when
// it was never uploaded.
export async function headObject(objectKey: string): Promise<ObjectHead | null> {
  const res = await call(`/object/authenticated/${PHOTO_BUCKET}/${encodeKey(objectKey)}`, {
    headers: { range: "bytes=0-15" },
  });
  if (res.status === 400 || res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  await expectOk(res, "read object");
  const firstBytes = new Uint8Array(await res.arrayBuffer()).slice(0, 16);
  const range = res.headers.get("content-range")?.match(/\/(\d+)$/);
  const size = range ? Number(range[1]) : Number(res.headers.get("content-length") ?? firstBytes.length);
  return { size, contentType: res.headers.get("content-type"), firstBytes };
}

// A read URL valid for `expiresIn` seconds; with `download` the response is an attachment.
export async function createSignedReadUrl(objectKey: string, expiresIn: number, download?: string): Promise<string> {
  const res = await expectOk(
    await call(`/object/sign/${PHOTO_BUCKET}/${encodeKey(objectKey)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresIn }),
    }),
    "sign read",
  );
  const { signedURL } = (await res.json()) as { signedURL: string };
  const url = new URL(`${requireConfig().url}/storage/v1${signedURL}`);
  if (download !== undefined) url.searchParams.set("download", download);
  return url.toString();
}

export async function deleteObjects(objectKeys: string[]): Promise<void> {
  if (objectKeys.length === 0) return;
  for (let i = 0; i < objectKeys.length; i += 500) {
    await expectOk(
      await call(`/object/${PHOTO_BUCKET}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prefixes: objectKeys.slice(i, i + 500) }),
        timeoutMs: 20_000,
      }),
      "delete",
    );
  }
}

export function sniffImage(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return "image/png";
  return null;
}
