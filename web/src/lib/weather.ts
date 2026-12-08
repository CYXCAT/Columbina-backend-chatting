import { z } from "zod";
import { fetchJson } from "./location";

// Weather from the Open-Meteo Forecast API (no key). Fahrenheit for the US, Celsius elsewhere.

export type Units = "fahrenheit" | "celsius";
export const unitsFor = (country?: string): Units => (country?.toUpperCase() === "US" ? "fahrenheit" : "celsius");

// WMO weather interpretation codes.
export function describeWeatherCode(code: number): string {
  if (code === 0) return "clear sky";
  if (code === 1) return "mainly clear";
  if (code === 2) return "partly cloudy";
  if (code === 3) return "overcast";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 55) return "drizzle";
  if (code === 56 || code === 57) return "freezing drizzle";
  if (code === 61) return "light rain";
  if (code === 63) return "rain";
  if (code === 65) return "heavy rain";
  if (code === 66 || code === 67) return "freezing rain";
  if (code === 71) return "light snow";
  if (code === 73) return "snow";
  if (code === 75) return "heavy snow";
  if (code === 77) return "snow grains";
  if (code >= 80 && code <= 82) return "rain showers";
  if (code === 85 || code === 86) return "snow showers";
  if (code === 95) return "thunderstorm";
  if (code === 96 || code === 99) return "thunderstorm with hail";
  return "unknown";
}

// Today's date (YYYY-MM-DD) in a time zone (the server's when unknown).
export function todayIn(timezone?: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// "today", "tomorrow" or YYYY-MM-DD, within the 16 days Open-Meteo forecasts; null when out of range.
export function resolveDate(date: string | undefined, timezone?: string, now = new Date()): string | null {
  const today = todayIn(timezone, now);
  const d = (date ?? "today").trim().toLowerCase();
  const base = new Date(`${today}T00:00:00Z`);
  let target: Date;
  if (d === "" || d === "today") target = base;
  else if (d === "tomorrow") target = new Date(base.getTime() + 86_400_000);
  else if (/^\d{4}-\d{2}-\d{2}$/.test(d)) target = new Date(`${d}T00:00:00Z`);
  else return null;
  if (Number.isNaN(target.getTime())) return null;
  const days = Math.round((target.getTime() - base.getTime()) / 86_400_000);
  if (days < 0 || days > 15) return null;
  return target.toISOString().slice(0, 10);
}

const Forecast = z.object({
  timezone: z.string().optional(),
  current: z.object({ time: z.string(), temperature_2m: z.number(), weather_code: z.number() }).optional(),
  daily: z.object({
    time: z.array(z.string()),
    weather_code: z.array(z.number().nullable()),
    temperature_2m_max: z.array(z.number().nullable()),
    temperature_2m_min: z.array(z.number().nullable()),
    precipitation_probability_max: z.array(z.number().nullable()),
  }),
});

export type Weather = {
  date: string;
  timezone: string;
  units: Units;
  current?: { time: string; temperature: number; condition: string; code: number };
  daily: { condition: string; code: number | null; high: number | null; low: number | null; precipitationChance: number | null };
  fetched_at: string;
};

export async function getWeather(
  q: { latitude: number; longitude: number; timezone?: string; date: string; units: Units },
  signal?: AbortSignal,
): Promise<Weather> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", q.latitude.toFixed(4));
  url.searchParams.set("longitude", q.longitude.toFixed(4));
  url.searchParams.set("timezone", q.timezone || "auto");
  url.searchParams.set("current", "temperature_2m,weather_code");
  url.searchParams.set("daily", "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max");
  url.searchParams.set("start_date", q.date);
  url.searchParams.set("end_date", q.date);
  url.searchParams.set("temperature_unit", q.units);
  const data = Forecast.parse(await fetchJson(url.toString(), {}, signal));
  const i = data.daily.time.indexOf(q.date);
  if (i < 0) throw new Error("no forecast for that date");
  const code = data.daily.weather_code[i] ?? null;
  const isToday = q.date === todayIn(data.timezone ?? q.timezone);
  return {
    date: q.date,
    timezone: data.timezone ?? q.timezone ?? "auto",
    units: q.units,
    current:
      isToday && data.current
        ? {
            time: data.current.time,
            temperature: data.current.temperature_2m,
            condition: describeWeatherCode(data.current.weather_code),
            code: data.current.weather_code,
          }
        : undefined,
    daily: {
      condition: code === null ? "unknown" : describeWeatherCode(code),
      code,
      high: data.daily.temperature_2m_max[i] ?? null,
      low: data.daily.temperature_2m_min[i] ?? null,
      precipitationChance: data.daily.precipitation_probability_max[i] ?? null,
    },
    fetched_at: new Date().toISOString(),
  };
}
