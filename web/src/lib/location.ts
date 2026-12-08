import { z } from "zod";

// City-level location: from Vercel's IP geolocation headers, a city the user picked, or a geocoded name.
// Never GPS: everything here is an estimate of the city, and distances are from its centre.

export const Place = z.object({
  city: z.string().trim().min(1).max(100),
  region: z.string().max(100).optional(),
  country: z.string().max(100).optional(), // ISO 3166-1 alpha-2 when known
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timezone: z.string().max(64).optional(),
});
export type Place = z.infer<typeof Place>;

export type LocationResult =
  | ({ available: true; source: "ip" | "fixture" | "user"; approximate: true } & Place)
  | { available: false; reason: string };

const header = (h: Headers, name: string) => {
  const v = h.get(name)?.trim();
  if (!v) return undefined;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

// The caller's city from the platform's headers. They are trusted only on a Vercel deployment (where the
// platform sets them and drops any the client sent); elsewhere DEV_LOCATION is used as an explicit
// fixture: "City|Region|CC|lat|lon|Time/Zone".
export function locationFromRequest(req: Request): LocationResult {
  if (process.env.VERCEL === "1") {
    const h = req.headers;
    const latitude = Number(header(h, "x-vercel-ip-latitude"));
    const longitude = Number(header(h, "x-vercel-ip-longitude"));
    const parsed = Place.safeParse({
      city: header(h, "x-vercel-ip-city"),
      region: header(h, "x-vercel-ip-country-region"),
      country: header(h, "x-vercel-ip-country"),
      latitude: Number.isFinite(latitude) && header(h, "x-vercel-ip-latitude") ? latitude : NaN,
      longitude: Number.isFinite(longitude) && header(h, "x-vercel-ip-longitude") ? longitude : NaN,
      timezone: header(h, "x-vercel-ip-timezone"),
    });
    if (!parsed.success) return { available: false, reason: "the network location is unknown" };
    return { available: true, source: "ip", approximate: true, ...parsed.data };
  }
  const fixture = process.env.DEV_LOCATION?.trim();
  if (!fixture) return { available: false, reason: "no location outside a deployment (set DEV_LOCATION)" };
  const [city, region, country, lat, lon, timezone] = fixture.split("|").map((s) => s.trim());
  const parsed = Place.safeParse({
    city,
    region: region || undefined,
    country: country || undefined,
    latitude: Number(lat),
    longitude: Number(lon),
    timezone: timezone || undefined,
  });
  if (!parsed.success) return { available: false, reason: "DEV_LOCATION is malformed" };
  return { available: true, source: "fixture", approximate: true, ...parsed.data };
}

const TIMEOUT_MS = 6000;

export async function fetchJson(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

const Geocoding = z.object({
  results: z
    .array(
      z.object({
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        country_code: z.string().optional(),
        admin1: z.string().optional(),
        timezone: z.string().optional(),
      }),
    )
    .optional(),
});

// Candidate cities for a name (Open-Meteo Geocoding API), best match first.
export async function searchCities(name: string, count = 5, signal?: AbortSignal): Promise<Place[]> {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.searchParams.set("name", name);
  url.searchParams.set("count", String(Math.min(Math.max(count, 1), 10)));
  url.searchParams.set("language", "en");
  url.searchParams.set("format", "json");
  const data = Geocoding.parse(await fetchJson(url.toString(), {}, signal));
  return (data.results ?? []).map((r) => ({
    city: r.name,
    region: r.admin1,
    country: r.country_code,
    latitude: r.latitude,
    longitude: r.longitude,
    timezone: r.timezone,
  }));
}

export function describePlace(p: Place) {
  return [p.city, p.region, p.country].filter(Boolean).join(", ");
}
