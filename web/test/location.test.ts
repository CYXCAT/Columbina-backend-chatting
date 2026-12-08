import { afterEach, describe, expect, it, vi } from "vitest";
import { locationFromRequest, searchCities } from "@/lib/location";
import { searchPlaces } from "@/lib/places";
import { chatTools } from "@/lib/tools";
import { describeWeatherCode, getWeather, resolveDate, todayIn, unitsFor } from "@/lib/weather";

vi.mock("ai", () => ({ tool: (t: unknown) => t }));

const req = (headers: Record<string, string>) => new Request("http://test/api/location", { headers });
const vercelHeaders = {
  "x-vercel-ip-city": "S%C3%A3o%20Paulo",
  "x-vercel-ip-country": "BR",
  "x-vercel-ip-country-region": "SP",
  "x-vercel-ip-latitude": "-23.5475",
  "x-vercel-ip-longitude": "-46.6361",
  "x-vercel-ip-timezone": "America/Sao_Paulo",
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("location", () => {
  it("trusts the platform headers only on a Vercel deployment, and decodes the city", () => {
    vi.stubEnv("VERCEL", "1");
    expect(locationFromRequest(req(vercelHeaders))).toEqual({
      available: true,
      source: "ip",
      approximate: true,
      city: "São Paulo",
      region: "SP",
      country: "BR",
      latitude: -23.5475,
      longitude: -46.6361,
      timezone: "America/Sao_Paulo",
    });
    expect(locationFromRequest(req({ ...vercelHeaders, "x-vercel-ip-latitude": "123" })).available).toBe(false);
    expect(locationFromRequest(req({})).available).toBe(false);

    vi.stubEnv("VERCEL", "");
    vi.stubEnv("DEV_LOCATION", "");
    expect(locationFromRequest(req(vercelHeaders))).toMatchObject({ available: false });
    vi.stubEnv("DEV_LOCATION", "Worcester|MA|US|42.2626|-71.8023|America/New_York");
    expect(locationFromRequest(req(vercelHeaders))).toMatchObject({ available: true, source: "fixture", city: "Worcester", country: "US" });
  });

  it("geocodes city names", async () => {
    const fetch = vi.fn(async () =>
      json({ results: [{ name: "Worcester", latitude: 42.26, longitude: -71.8, country_code: "US", admin1: "Massachusetts", timezone: "America/New_York" }] }),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await searchCities("Worcester")).toEqual([
      { city: "Worcester", region: "Massachusetts", country: "US", latitude: 42.26, longitude: -71.8, timezone: "America/New_York" },
    ]);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain("name=Worcester");
  });
});

describe("weather", () => {
  it("resolves dates in the user's time zone and maps codes and units", () => {
    const now = new Date("2026-12-08T03:00:00Z"); // still Dec 7 in New York
    expect(todayIn("America/New_York", now)).toBe("2026-12-07");
    expect(resolveDate("tomorrow", "America/New_York", now)).toBe("2026-12-08");
    expect(resolveDate("2026-12-30", "America/New_York", now)).toBeNull();
    expect(resolveDate("next week", "America/New_York", now)).toBeNull();
    expect(describeWeatherCode(63)).toBe("rain");
    expect(unitsFor("US")).toBe("fahrenheit");
    expect(unitsFor("GB")).toBe("celsius");
  });

  it("asks Open-Meteo for the day and reports it", async () => {
    const today = todayIn("America/New_York");
    const fetch = vi.fn(async () =>
      json({
        timezone: "America/New_York",
        current: { time: `${today}T10:00`, temperature_2m: 41.5, weather_code: 3 },
        daily: {
          time: [today],
          weather_code: [61],
          temperature_2m_max: [45.1],
          temperature_2m_min: [33],
          precipitation_probability_max: [70],
        },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const w = await getWeather({ latitude: 42.26, longitude: -71.8, timezone: "America/New_York", date: today, units: "fahrenheit" });
    const url = new URL(String((fetch.mock.calls[0] as unknown[])[0]));
    expect(url.pathname).toBe("/v1/forecast");
    expect(url.searchParams.get("temperature_unit")).toBe("fahrenheit");
    expect(url.searchParams.get("current")).toBe("temperature_2m,weather_code");
    expect(url.searchParams.get("start_date")).toBe(today);
    expect(w.current).toEqual({ time: `${today}T10:00`, temperature: 41.5, condition: "overcast", code: 3 });
    expect(w.daily).toEqual({ condition: "light rain", code: 61, high: 45.1, low: 33, precipitationChance: 70 });
  });
});

describe("places", () => {
  it("searches around the city centre with a clamped radius and few results", async () => {
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "test-key");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      json({
        places: [
          {
            id: "p1",
            displayName: { text: "Elm Park" },
            formattedAddress: "Elm St, Worcester, MA",
            rating: 4.6,
            googleMapsUri: "https://maps.google.com/?cid=1",
            location: { latitude: 42.27, longitude: -71.82 },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const places = await searchPlaces({ query: "parks", latitude: 42.26, longitude: -71.8, radius_m: 999_999 });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://places.googleapis.com/v1/places:searchText");
    expect((init.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("test-key");
    const body = JSON.parse(String(init.body));
    expect(body.maxResultCount).toBe(5);
    expect(body.locationBias.circle.radius).toBe(30_000);
    expect(places).toEqual([
      { id: "p1", name: "Elm Park", address: "Elm St, Worcester, MA", rating: 4.6, maps_url: "https://maps.google.com/?cid=1", distance_km: 2 },
    ]);
  });
});

describe("chat tools", () => {
  const where = {
    available: true as const,
    source: "user" as const,
    approximate: true as const,
    city: "Worcester",
    region: "MA",
    country: "US",
    latitude: 42.26,
    longitude: -71.8,
    timezone: "America/New_York",
  };
  type Exec = { execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>> };

  it("returns an error instead of data when the service fails, and shows no card", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 503)));
    const emit = vi.fn();
    const tools = chatTools(where, "en", emit) as unknown as Record<string, Exec>;
    expect(await tools.get_weather.execute({})).toEqual({ error: expect.stringContaining("weather unavailable") });
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "");
    expect(await tools.search_nearby_places.execute({ query: "parks" })).toEqual({ error: "place search is not available right now" });
    expect(emit).not.toHaveBeenCalled();
  });

  it("emits a place card event and keeps links out of what the model reads", async () => {
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "k");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ places: [{ id: "p1", displayName: { text: "Art Museum" }, googleMapsUri: "https://maps.google.com/?cid=2" }] })),
    );
    const emit = vi.fn();
    const tools = chatTools(where, "en", emit) as unknown as Record<string, Exec>;
    const out = await tools.search_nearby_places.execute({ query: "museums" });
    expect(out.note).toBe("Distances are from the centre of Worcester, not from you.");
    expect(JSON.stringify(out)).not.toContain("maps.google.com");
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ t: "places", query: "museums", place: "Worcester, MA, US" }));
    expect(await tools.get_current_location.execute({})).toMatchObject({ city: "Worcester", approximate: true });
    const nowhere = chatTools({ available: false, reason: "no headers" }, "en", emit) as unknown as Record<string, Exec>;
    expect(await nowhere.get_current_location.execute({})).toEqual({ error: expect.stringContaining("location unavailable") });
  });
});
