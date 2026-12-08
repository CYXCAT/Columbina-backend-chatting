import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { handler } from "@/lib/http";
import { MAX_SHARE_DAYS, createShare, shareBaseUrl } from "@/lib/photos";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({ expires_in_days: z.number().int().min(1).max(MAX_SHARE_DAYS).default(MAX_SHARE_DAYS) });

export const POST = handler(async (req: Request, { params }: Ctx) => {
  const user = await requireUser(req);
  const id = z.uuid().parse((await params).id);
  const text = await req.text();
  const body = Body.parse(text.trim() ? JSON.parse(text) : {});
  const { share, token } = await createShare(user, id, body.expires_in_days);
  return NextResponse.json(
    { share_id: share.id, share_url: `${shareBaseUrl(req)}/s/${token}`, expires_at: share.expiresAt.toISOString() },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
});
