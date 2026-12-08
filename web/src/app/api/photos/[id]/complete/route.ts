import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { handler } from "@/lib/http";
import { completePhoto } from "@/lib/photos";

type Ctx = { params: Promise<{ id: string }> };

export const POST = handler(async (req: Request, { params }: Ctx) => {
  const user = await requireUser(req);
  const id = z.uuid().parse((await params).id);
  const photo = await completePhoto(user, id);
  return NextResponse.json({
    photo_id: photo.id,
    status: photo.status,
    byte_size: photo.byteSize,
    expires_at: photo.expiresAt.toISOString(),
  });
});
