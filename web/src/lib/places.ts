import { z } from "zod";
import { fetchJson } from "./location";

// Place search through Google Places API (New) Text Search, biased to a city's centre. Server-side only
// (GOOGLE_PLACES_API_KEY). Distances are from the city centre, not from the user.

export const MAX_PLACES = 5;
export const RADIUS = { min: 500, max: 30_000, default: 8_000 };

export type PlaceCard = {
  id: string;
  name: string;
  address: string;
  rating?: number;
  maps_url: string;
  distance_km?: number; // from the city centre
};

const Response = z.object({
  places: z
    .array(
      z.object({
        id: z.string(),
        displayName: z.object({ text: z.string() }).optional(),
        formattedAddress: z.string().optional(),
        rating: z.number().optional(),
        googleMapsUri: z.string().optional(),
        location: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
      }),
    )
    .optional(),
});

export const placesConfigured = () => !!process.env.GOOGLE_PLACES_API_KEY?.trim();

export async function searchPlaces(
  q: { query: string; latitude: number; longitude: number; radius_m?: number; language?: string },
  signal?: AbortSignal,
): Promise<PlaceCard[]> {
  const key = process.env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) throw new Error("place search is not configured");
  const radius = Math.min(Math.max(q.radius_m ?? RADIUS.default, RADIUS.min), RADIUS.max);
  const data = Response.parse(
    await fetchJson(
      "https://places.googleapis.com/v1/places:searchText",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask":
            "places.id,places.displayName,places.formattedAddress,places.rating,places.googleMapsUri,places.location",
        },
        body: JSON.stringify({
          textQuery: q.query,
          maxResultCount: MAX_PLACES,
          languageCode: q.language ?? "en",
          locationBias: { circle: { center: { latitude: q.latitude, longitude: q.longitude }, radius } },
        }),
      },
      signal,
    ),
  );
  return (data.places ?? []).slice(0, MAX_PLACES).map((p) => ({
    id: p.id,
    name: p.displayName?.text ?? "",
    address: p.formattedAddress ?? "",
    rating: p.rating,
    maps_url: p.googleMapsUri ?? `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(p.id)}`,
    distance_km: p.location
      ? Math.round(haversineKm(q.latitude, q.longitude, p.location.latitude, p.location.longitude) * 10) / 10
      : undefined,
  }));
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}
