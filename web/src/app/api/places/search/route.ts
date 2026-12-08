import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { HttpError, handler, parseBody } from "@/lib/http";
import { placesConfigured, RADIUS, searchPlaces } from "@/lib/places";

const Body = z.object({
  query: z.string().trim().min(2).max(80),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radius_m: z.number().min(RADIUS.min).max(RADIUS.max).optional(),
});

// Distances in the result are from (lat, lon) — the estimated city centre, not the user.
export const POST = handler(async (req: Request) => {
  const user = await requireUser(req);
  const q = await parseBody(req, Body);
  if (!placesConfigured()) throw new HttpError(503, "place search is not configured");
  try {
    const places = await searchPlaces({ query: q.query, latitude: q.lat, longitude: q.lon, radius_m: q.radius_m, language: user.language });
    return NextResponse.json({ places });
  } catch (e) {
    console.error(e);
    throw new HttpError(502, "place search unavailable");
  }
});
