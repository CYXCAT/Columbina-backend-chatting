import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { HttpError, handler } from "@/lib/http";
import { getWeather, resolveDate } from "@/lib/weather";

const Query = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  timezone: z.string().max(64).optional(),
  date: z.string().max(10).optional(),
  units: z.enum(["fahrenheit", "celsius"]).default("celsius"),
});

export const GET = handler(async (req: Request) => {
  await requireUser(req);
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  const date = resolveDate(q.date, q.timezone);
  if (!date) throw new HttpError(400, "date must be today, tomorrow or YYYY-MM-DD within 15 days");
  try {
    return NextResponse.json(await getWeather({ latitude: q.lat, longitude: q.lon, timezone: q.timezone, date, units: q.units }));
  } catch (e) {
    console.error(e);
    throw new HttpError(502, "weather unavailable");
  }
});
