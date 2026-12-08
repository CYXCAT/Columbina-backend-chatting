import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handler } from "@/lib/http";
import { locationFromRequest } from "@/lib/location";

// The caller's approximate city, from the platform's IP geolocation (never client-supplied headers).
export const GET = handler(async (req: Request) => {
  await requireUser(req);
  return NextResponse.json(locationFromRequest(req), { headers: { "Cache-Control": "private, no-store" } });
});
