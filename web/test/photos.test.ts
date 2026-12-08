import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests } from "@/lib/db";
import { resetRateLimitsForTests } from "@/lib/ratelimit";

const SUPA = "https://proj.supabase.co";
const KEY = "service-role-test";

// A fake Supabase Storage: objects keyed by "bucket/key", reached through the REST paths storage.ts uses.
const objects = new Map<string, { bytes: Uint8Array; type: string }>();
const uploadTokens = new Map<string, string>();
const calls: string[] = [];

function fakeStorage(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  const path = decodeURIComponent(url.pathname.replace(/^\/storage\/v1/, ""));
  const headers = new Headers(init.headers);
  calls.push(`${method} ${path}`);
  const json = (b: unknown, status = 200) => Promise.resolve(Response.json(b, { status }));

  let m: RegExpMatchArray | null;
  if (method === "PUT" && (m = path.match(/^\/object\/upload\/sign\/(.+)$/))) {
    if (uploadTokens.get(m[1]) !== url.searchParams.get("token")) return json({ error: "bad token" }, 400);
    objects.set(m[1], { bytes: new Uint8Array(init.body as ArrayBuffer), type: headers.get("content-type") ?? "" });
    return json({ Key: m[1] });
  }
  if (headers.get("authorization") !== `Bearer ${KEY}`) return json({ error: "unauthorized" }, 403);
  if (method === "POST" && (m = path.match(/^\/object\/upload\/sign\/(.+)$/))) {
    const token = `up-${uploadTokens.size + 1}`;
    uploadTokens.set(m[1], token);
    return json({ url: `/object/upload/sign/${m[1]}?token=${token}` });
  }
  if (method === "POST" && (m = path.match(/^\/object\/sign\/(.+)$/))) {
    const { expiresIn } = JSON.parse(init.body as string);
    return json({ signedURL: `/object/sign/${m[1]}?token=read-${expiresIn}` });
  }
  if (method === "GET" && (m = path.match(/^\/object\/authenticated\/(.+)$/))) {
    const o = objects.get(m[1]);
    if (!o) return json({ error: "not_found" }, 400);
    return Promise.resolve(
      new Response(o.bytes.slice(0, 16), {
        status: 206,
        headers: { "content-type": o.type, "content-range": `bytes 0-15/${o.bytes.length}` },
      }),
    );
  }
  if (method === "DELETE" && (m = path.match(/^\/object\/([^/]+)$/))) {
    const { prefixes } = JSON.parse(init.body as string) as { prefixes: string[] };
    for (const p of prefixes) objects.delete(`${m[1]}/${p}`);
    return json([]);
  }
  return json({ error: `unexpected ${method} ${path}` }, 500);
}

const jpeg = (size = 2048) => {
  const b = new Uint8Array(size);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  return b;
};

const req = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://share.test/api", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function login(name = "Tester") {
  const { POST } = await import("@/app/api/auth/dev/route");
  const res = await POST(req("POST", { name }));
  const { accessToken } = await res.json();
  return { authorization: `Bearer ${accessToken}` };
}

const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

async function newPhoto(auth: Record<string, string>, bytes: Uint8Array = jpeg(), contentType = "image/jpeg") {
  const { POST } = await import("@/app/api/photos/route");
  const res = await POST(req("POST", { content_type: contentType }, auth));
  expect(res.status).toBe(201);
  const created = await res.json();
  const up = await fetch(created.upload_url, { method: "PUT", headers: { "content-type": contentType }, body: bytes.buffer as ArrayBuffer });
  expect(up.ok).toBe(true);
  return created as { photo_id: string; upload_url: string };
}

async function complete(auth: Record<string, string>, id: string) {
  const { POST } = await import("@/app/api/photos/[id]/complete/route");
  return POST(req("POST", undefined, auth), ctx({ id }));
}

async function share(auth: Record<string, string>, id: string, body?: unknown) {
  const { POST } = await import("@/app/api/photos/[id]/shares/route");
  return POST(req("POST", body, auth), ctx({ id }));
}

async function download(token: string) {
  const { GET } = await import("@/app/s/[token]/download/route");
  return GET(new Request(`https://share.test/s/${token}/download`), ctx({ token }));
}

const tokenOf = (shareUrl: string) => shareUrl.split("/s/")[1];

beforeEach(() => {
  resetDbForTests();
  resetRateLimitsForTests();
  vi.unstubAllEnvs();
  vi.stubEnv("SUPABASE_URL", SUPA);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", KEY);
  objects.clear();
  uploadTokens.clear();
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(fakeStorage));
});

describe("photo sharing", () => {
  it("upload, complete, share, view and download", async () => {
    const auth = await login();
    const { photo_id, upload_url } = await newPhoto(auth);
    expect(upload_url).toMatch(/^https:\/\/proj\.supabase\.co\/storage\/v1\/object\/upload\/sign\/ar-photos\/.+\.jpg\?token=/);

    // not shareable until complete
    expect((await share(auth, photo_id)).status).toBe(409);

    const done = await complete(auth, photo_id);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ status: "ready", byte_size: 2048 });

    const s = await share(auth, photo_id);
    expect(s.status).toBe(201);
    const { share_url, share_id, expires_at } = await s.json();
    expect(share_url).toMatch(/^https:\/\/share\.test\/s\/[A-Za-z0-9_-]{43}$/);
    expect(share_id).toBeTruthy();
    const days = (Date.parse(expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);

    const dl = await download(tokenOf(share_url));
    expect(dl.status).toBe(302);
    expect(dl.headers.get("cache-control")).toBe("no-store");
    const loc = new URL(dl.headers.get("location")!);
    expect(loc.searchParams.get("token")).toBe("read-60");
    expect(loc.searchParams.get("download")).toMatch(/^companion-\d{4}-\d{2}-\d{2}\.jpg$/);
  });

  it("the share page shows the photo and is not indexable", async () => {
    vi.doMock("next/headers", () => ({ headers: async () => new Headers({ "accept-language": "zh-CN" }) }));
    const auth = await login();
    const { photo_id } = await newPhoto(auth);
    await complete(auth, photo_id);
    const { share_url } = await (await share(auth, photo_id)).json();
    const mod = await import("@/app/s/[token]/page");
    expect(mod.metadata.robots).toMatchObject({ index: false, follow: false });
    const el = await mod.default(ctx({ token: tokenOf(share_url) }));
    const html = JSON.stringify(el);
    expect(html).toContain("read-60");
    expect(html).toContain("下载照片");
    const gone = JSON.stringify(await mod.default(ctx({ token: "x".repeat(43) })));
    expect(gone).toContain("已过期或已被撤销");
    vi.doUnmock("next/headers");
  });

  it("only the owner can complete, share, revoke or delete", async () => {
    const alice = await login("Alice");
    const bob = await login("Bob");
    const { photo_id } = await newPhoto(alice);
    expect((await complete(bob, photo_id)).status).toBe(404);
    await complete(alice, photo_id);
    expect((await share(bob, photo_id)).status).toBe(404);
    const { share_id } = await (await share(alice, photo_id)).json();

    const revoke = (await import("@/app/api/shares/[id]/route")).DELETE;
    expect((await revoke(req("DELETE", undefined, bob), ctx({ id: share_id }))).status).toBe(404);
    const del = (await import("@/app/api/photos/[id]/route")).DELETE;
    expect((await del(req("DELETE", undefined, bob), ctx({ id: photo_id }))).status).toBe(404);
    expect((await del(req("DELETE", undefined, alice), ctx({ id: "not-a-uuid" }))).status).toBe(400);
  });

  it("revoking a link stops new views; other links keep working", async () => {
    const auth = await login();
    const { photo_id } = await newPhoto(auth);
    await complete(auth, photo_id);
    const a = await (await share(auth, photo_id)).json();
    const b = await (await share(auth, photo_id, { expires_in_days: 1 })).json();
    const revoke = (await import("@/app/api/shares/[id]/route")).DELETE;
    expect((await revoke(req("DELETE", undefined, auth), ctx({ id: a.share_id }))).status).toBe(204);
    expect((await revoke(req("DELETE", undefined, auth), ctx({ id: a.share_id }))).status).toBe(204);
    expect((await download(tokenOf(a.share_url))).status).toBe(410);
    expect((await download(tokenOf(b.share_url))).status).toBe(302);
  });

  it("deleting the photo removes the object and kills every link", async () => {
    const auth = await login();
    const { photo_id } = await newPhoto(auth);
    await complete(auth, photo_id);
    const { share_url } = await (await share(auth, photo_id)).json();
    expect(objects.size).toBe(1);
    const del = (await import("@/app/api/photos/[id]/route")).DELETE;
    expect((await del(req("DELETE", undefined, auth), ctx({ id: photo_id }))).status).toBe(204);
    expect(objects.size).toBe(0);
    expect((await download(tokenOf(share_url))).status).toBe(410);
    expect((await complete(auth, photo_id)).status).toBe(404);
  });

  it("complete rejects a missing upload, a wrong file type and an oversized file", async () => {
    const auth = await login();
    const { POST } = await import("@/app/api/photos/route");
    const pending = await (await POST(req("POST", {}, auth))).json();
    expect((await complete(auth, pending.photo_id)).status).toBe(409);

    const fake = await newPhoto(auth, new TextEncoder().encode("<html>not an image</html>"));
    expect((await complete(auth, fake.photo_id)).status).toBe(415);
    expect((await complete(auth, fake.photo_id)).status).toBe(404); // discarded

    const big = await newPhoto(auth, jpeg(10 * 1024 * 1024 + 1));
    expect((await complete(auth, big.photo_id)).status).toBe(413);

    const png = await newPhoto(auth, jpeg(), "image/png"); // JPEG bytes declared as PNG
    expect((await complete(auth, png.photo_id)).status).toBe(415);
    expect(objects.size).toBe(0); // every rejected upload was deleted from storage
  });

  it("anonymous calls are refused and an unconfigured server says so", async () => {
    const { POST } = await import("@/app/api/photos/route");
    expect((await POST(req("POST", {}))).status).toBe(401);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const auth = await login();
    const res = await POST(req("POST", {}, auth));
    expect(res.status).toBe(503);
  });

  it("cleanup removes expired photos and abandoned uploads, and needs the cron secret", async () => {
    const { GET } = await import("@/app/api/cron/cleanup/route");
    expect((await GET(req("GET"))).status).toBe(503);
    vi.stubEnv("CRON_SECRET", "cron-secret");
    expect((await GET(req("GET", undefined, { authorization: "Bearer nope" }))).status).toBe(401);

    const auth = await login();
    const kept = await newPhoto(auth);
    await complete(auth, kept.photo_id);
    const old = await newPhoto(auth);
    await complete(auth, old.photo_id);
    const abandoned = await newPhoto(auth);

    const { getDb } = await import("@/lib/db");
    const { photos } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const db = await getDb();
    await db.update(photos).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(photos.id, old.photo_id));
    await db.update(photos).set({ createdAt: new Date(Date.now() - 4 * 3600_000) }).where(eq(photos.id, abandoned.photo_id));

    const res = await GET(req("GET", undefined, { authorization: "Bearer cron-secret" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ photos: 2 });
    expect(objects.size).toBe(1);
    expect((await complete(auth, kept.photo_id)).status).toBe(200);
  });

  it("the download route is rate limited per client", async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await download("y".repeat(43))).status;
    expect(last).toBe(429);
  });

  it("never sends the service key to a signed upload URL", async () => {
    const auth = await login();
    await newPhoto(auth);
    const put = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find(([, i]) => (i as RequestInit)?.method === "PUT");
    expect(new Headers((put![1] as RequestInit).headers).get("authorization")).toBeNull();
  });
});
