import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { handler } from "@/lib/http";
import { deletePhoto } from "@/lib/photos";

type Ctx = { params: Promise<{ id: string }> };

// Deletes the cloud copy and with it every share link of the photo.
export const DELETE = handler(async (req: Request, { params }: Ctx) => {
  const user = await requireUser(req);
  const id = z.uuid().parse((await params).id);
  await deletePhoto(user, id);
  return new Response(null, { status: 204 });
});
