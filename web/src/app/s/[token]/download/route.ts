import { resolveShare } from "@/lib/photos";
import { allow, clientIp } from "@/lib/ratelimit";
import { createSignedReadUrl } from "@/lib/storage";

type Ctx = { params: Promise<{ token: string }> };

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  });

// Checks the link again and redirects to a 60-second signed URL that downloads as an attachment.
export async function GET(req: Request, { params }: Ctx) {
  if (!allow(`dl:${clientIp(req.headers)}`, 30, 60_000)) return plain(429, "Too many requests", { "retry-after": "60" });
  const share = await resolveShare((await params).token);
  if (!share) return plain(410, "This link has expired or was revoked.");
  try {
    const ext = share.photo.contentType === "image/png" ? "png" : "jpg";
    const stamp = share.photo.createdAt.toISOString().slice(0, 10);
    const url = await createSignedReadUrl(share.photo.objectKey, 60, `companion-${stamp}.${ext}`);
    return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  } catch (e) {
    console.error(e);
    return plain(502, "The photo is temporarily unavailable. Please try again.");
  }
}
