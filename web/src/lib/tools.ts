import { tool } from "ai";
import { z } from "zod";
import { describePlace, type LocationResult, type Place, searchCities } from "./location";
import { type PlaceCard, placesConfigured, searchPlaces } from "./places";
import { getWeather, resolveDate, unitsFor, type Weather } from "./weather";

// Tools the chat model can call for live data. Each returns either data or { error }, never a guess;
// the instructions tell the model to say it couldn't get the data rather than invent it.
// Results that the app shows as cards go out through `emit`.

export type ToolEvent =
  | { t: "weather"; place: string; weather: Weather }
  | { t: "places"; place: string; query: string; places: PlaceCard[]; note: string };

const fail = (error: string) => ({ error });

export function chatTools(
  where: LocationResult,
  language: "en" | "zh",
  emit: (event: ToolEvent) => void,
  signal?: AbortSignal,
) {
  // A city the model names, else where the user is.
  const resolve = async (name?: string): Promise<Place | null> => {
    if (name?.trim()) return (await searchCities(name.trim(), 1, signal))[0] ?? null;
    return where.available ? where : null;
  };
  const failure = (e: unknown) => (signal?.aborted ? "cancelled" : e instanceof Error ? e.message : "request failed");

  return {
    get_current_location: tool({
      description:
        "The user's approximate city (estimated from their network or chosen in settings, never GPS). Call it before saying where they are.",
      inputSchema: z.object({}),
      execute: async () =>
        where.available
          ? { city: where.city, region: where.region, country: where.country, timezone: where.timezone, approximate: true }
          : fail(`location unavailable: ${where.reason}; the user can pick a city in settings`),
    }),
    get_weather: tool({
      description:
        "Live weather (current conditions and the day's forecast) for the user's city or a named city. Use it for any weather question.",
      inputSchema: z.object({
        date: z.string().max(10).optional().describe('"today" (default), "tomorrow", or YYYY-MM-DD within 15 days'),
        location: z.string().max(100).optional().describe("A city name; leave out for the user's city"),
      }),
      execute: async ({ date, location }) => {
        try {
          const place = await resolve(location);
          if (!place) return fail(location ? `no city called ${location}` : "the user's location is unknown");
          const day = resolveDate(date, place.timezone);
          if (!day) return fail("the forecast only covers today and the next 15 days");
          const weather = await getWeather(
            { latitude: place.latitude, longitude: place.longitude, timezone: place.timezone, date: day, units: unitsFor(place.country) },
            signal,
          );
          emit({ t: "weather", place: describePlace(place), weather });
          return { place: describePlace(place), ...weather };
        } catch (e) {
          return fail(`weather unavailable: ${failure(e)}`);
        }
      },
    }),
    search_nearby_places: tool({
      description:
        "Real places (parks, museums, cafés…) around the user's city or a named city, from Google Places. Distances are from the city centre, not from the user. The app shows them as cards the user can tap to open a map.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(80).describe('What to look for, e.g. "parks", "art museums"'),
        location: z.string().max(100).optional().describe("A city name; leave out for the user's city"),
      }),
      execute: async ({ query, location }) => {
        if (!placesConfigured()) return fail("place search is not available right now");
        try {
          const place = await resolve(location);
          if (!place) return fail(location ? `no city called ${location}` : "the user's location is unknown");
          const places = await searchPlaces(
            { query: `${query} in ${describePlace(place)}`, latitude: place.latitude, longitude: place.longitude, language },
            signal,
          );
          const note = `Distances are from the centre of ${place.city}, not from you.`;
          emit({ t: "places", place: describePlace(place), query, places, note });
          return { place: describePlace(place), note, places: places.map(({ id: _id, maps_url: _url, ...p }) => p) };
        } catch (e) {
          return fail(`place search failed: ${failure(e)}`);
        }
      },
    }),
  };
}

export const TOOL_INSTRUCTIONS = [
  "For weather, the user's location or things to do nearby, call the tools; never answer those from memory.",
  "If a tool returns an error, say plainly you couldn't get that information right now and suggest trying again; never make up weather, places, ratings or opening hours.",
  "Name the city when you give weather. Location is only an estimate of the city: places are described from the city centre, not from where the user is.",
  "Don't read out addresses or links; the app shows the places as cards.",
].join("\n");
