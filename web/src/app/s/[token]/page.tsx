import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { resolveShare } from "@/lib/photos";
import { allow, clientIp } from "@/lib/ratelimit";
import { createSignedReadUrl } from "@/lib/storage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Shared photo",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
  referrer: "no-referrer",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#181426" };

const TEXT = {
  en: {
    title: "A photo with my AR companion",
    download: "Download photo",
    hint: "On iPhone, open the photo and use the Share button to save it to Photos.",
    expires: (d: string) => `This link expires on ${d}.`,
    gone: "This link has expired or was revoked.",
    busy: "Too many requests. Please wait a minute and try again.",
    error: "The photo is temporarily unavailable. Please try again.",
  },
  zh: {
    title: "和 AR 伙伴的合影",
    download: "下载照片",
    hint: "在 iPhone 上打开照片后，点“分享”即可存到相册。",
    expires: (d: string) => `链接将于 ${d} 失效。`,
    gone: "此链接已过期或已被撤销。",
    busy: "请求过于频繁，请一分钟后再试。",
    error: "照片暂时无法加载，请稍后再试。",
  },
};

const page: React.CSSProperties = {
  margin: 0,
  minHeight: "100dvh",
  boxSizing: "border-box",
  padding: "24px 16px 40px",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 16,
  background: "#181426",
  color: "#fff",
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif",
};

function Message({ text }: { text: string }) {
  return (
    <main style={{ ...page, justifyContent: "center", textAlign: "center" }}>
      <p style={{ fontSize: 18, maxWidth: 420, lineHeight: 1.5 }}>{text}</p>
    </main>
  );
}

export default async function SharedPhoto({ params }: { params: Promise<{ token: string }> }) {
  const h = await headers();
  const t = /^zh\b/i.test(h.get("accept-language") ?? "") ? TEXT.zh : TEXT.en;
  if (!allow(`page:${clientIp(h)}`, 60, 60_000)) return <Message text={t.busy} />;

  const { token } = await params;
  const share = await resolveShare(token);
  if (!share) return <Message text={t.gone} />;

  let src: string;
  try {
    src = await createSignedReadUrl(share.photo.objectKey, 60);
  } catch {
    return <Message text={t.error} />;
  }
  const expires = share.expiresAt.toISOString().slice(0, 10);

  return (
    <main style={page}>
      <h1 style={{ fontSize: 20, fontWeight: 600, margin: "8px 0 0" }}>{t.title}</h1>
      {/* eslint-disable-next-line @next/next/no-img-element -- a 60-second signed URL, not optimisable */}
      <img
        src={src}
        alt={t.title}
        referrerPolicy="no-referrer"
        style={{ width: "100%", maxWidth: 560, maxHeight: "70dvh", objectFit: "contain", borderRadius: 16, background: "#0a0810" }}
      />
      <a
        href={`/s/${token}/download`}
        rel="nofollow"
        style={{
          display: "inline-block",
          padding: "14px 32px",
          borderRadius: 999,
          background: "#ff8fc0",
          color: "#2a2140",
          fontWeight: 700,
          fontSize: 17,
          textDecoration: "none",
        }}
      >
        {t.download}
      </a>
      <p style={{ fontSize: 13, opacity: 0.65, margin: 0, textAlign: "center", maxWidth: 420, lineHeight: 1.5 }}>
        {t.hint}
        <br />
        {t.expires(expires)}
      </p>
    </main>
  );
}
