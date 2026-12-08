import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { handler } from "@/lib/http";
import { revokeShare } from "@/lib/photos";

type Ctx = { params: Promise<{ id: string }> };

// Revokes one link. Read URLs already signed for it stay valid for their remaining 60 seconds.
export const DELETE = handler(async (req: Request, { params }: Ctx) => {
  const user = await requireUser(req);
  const id = z.uuid().parse((await params).id);
  await revokeShare(user, id);
  return new Response(null, { status: 204 });
});
