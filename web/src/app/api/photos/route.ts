import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { handler, parseBody } from "@/lib/http";
import { createPhoto } from "@/lib/photos";
import { MAX_PHOTO_BYTES } from "@/lib/storage";

const Body = z.object({
  content_type: z.enum(["image/jpeg", "image/png"]).default("image/jpeg"),
  byte_size: z.number().int().positive().max(MAX_PHOTO_BYTES).optional(),
});

// Creates a pending photo and a signed URL the app uploads the file to directly (PUT, with the
// same Content-Type). Then POST /api/photos/{id}/complete.
export const POST = handler(async (req: Request) => {
  const user = await requireUser(req);
  const body = await parseBody(req, Body);
  const { photo, uploadUrl } = await createPhoto(user, body.content_type);
  return NextResponse.json(
    {
      photo_id: photo.id,
      upload_url: uploadUrl,
      upload_method: "PUT",
      content_type: photo.contentType,
      max_bytes: MAX_PHOTO_BYTES,
      expires_at: photo.expiresAt.toISOString(),
    },
    { status: 201 },
  );
});
