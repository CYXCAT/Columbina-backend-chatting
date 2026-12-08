import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { HttpError, handler } from "@/lib/http";
import { cleanup } from "@/lib/photos";
import { storageConfigured } from "@/lib/storage";

// Called daily by Vercel Cron (vercel.json), which sends `Authorization: Bearer $CRON_SECRET`.
export const GET = handler(async (req: Request) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new HttpError(503, "cron is not configured");
  const given = Buffer.from(req.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, "unauthorized");
  if (!storageConfigured()) return NextResponse.json({ skipped: "storage not configured" });
  return NextResponse.json(await cleanup());
});
