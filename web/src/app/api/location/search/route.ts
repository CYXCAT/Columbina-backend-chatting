import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { HttpError, handler } from "@/lib/http";
import { searchCities } from "@/lib/location";

const Query = z.object({ city: z.string().trim().min(2).max(100) });

// Candidate cities for the settings picker (Open-Meteo Geocoding).
export const GET = handler(async (req: Request) => {
  await requireUser(req);
  const { city } = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  try {
    return NextResponse.json({ cities: await searchCities(city, 8) });
  } catch (e) {
    console.error(e);
    throw new HttpError(502, "city search unavailable");
  }
});
