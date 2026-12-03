// Weather at the house, from Open-Meteo (free, no key), for home's location.
//
// Node-RED asked Open-Meteo for the outdoor temperature once an hour, only to store it with
// PaperGo's hourly reading: nobody else could use it. Here it is state, on MQTT: current
// conditions and today's and tomorrow's forecast, for any service (heating, PaperGo readings,
// Telegram, the assistant). One request every `minutes` (Open-Meteo's current values change
// every 15 min), at once when the location changes; a failed request is tried again after
// `retrySeconds` and the last good values stay, marked `stale` once they are too old.
// OPEN_METEO_URL (ctx.env) points it elsewhere.
import { type Ctx, defineService } from "../../runtime/host.ts";
import {
  combineLatest,
  distinctUntilChanged,
  map,
  Subject,
  startWith,
  switchMap,
  timer,
} from "../../runtime/rx.ts";

type Place = { latitude: number; longitude: number; timezone: string };
const BASE = "https://api.open-meteo.com/v1/forecast";
const CURRENT =
  "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,is_day";
const DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code";

// WMO weather codes, as Open-Meteo gives them
const WMO: Record<number, string> = {
  0: "despejado",
  1: "casi despejado",
  2: "parcialmente nuboso",
  3: "cubierto",
  45: "niebla",
  48: "niebla con escarcha",
  51: "llovizna débil",
  53: "llovizna",
  55: "llovizna intensa",
  56: "llovizna helada",
  57: "llovizna helada intensa",
  61: "lluvia débil",
  63: "lluvia",
  65: "lluvia fuerte",
  66: "lluvia helada",
  67: "lluvia helada fuerte",
  71: "nieve débil",
  73: "nieve",
  75: "nieve fuerte",
  77: "granos de nieve",
  80: "chubascos débiles",
  81: "chubascos",
  82: "chubascos fuertes",
  85: "chubascos de nieve",
  86: "chubascos de nieve fuertes",
  95: "tormenta",
  96: "tormenta con granizo",
  99: "tormenta con granizo fuerte",
};

// Per running instance (not module globals: tests and reloads get their own).
// kick$: after each attempt, and when settings change: plan the next one.
type Local = {
  place: Place | null;
  lastAttempt: number;
  lastOk: boolean;
  kick$: InstanceType<typeof Subject<void>>;
};
const locals = new WeakMap<object, Local>();
const L = (ctx: Ctx): Local => {
  let l = locals.get(ctx);
  if (!l)
    locals.set(
      ctx,
      (l = { place: null, lastAttempt: 0, lastOk: true, kick$: new Subject<void>() }),
    );
  return l;
};

async function fetchNow(ctx: Ctx, p: Place) {
  const l = L(ctx);
  const url = `${ctx.env("OPEN_METEO_URL", BASE)}?latitude=${p.latitude}&longitude=${p.longitude}&current=${CURRENT}&daily=${DAILY}&forecast_days=2&timezone=${encodeURIComponent(p.timezone)}`;
  l.lastAttempt = Date.now();
  try {
    const j = (await ctx.http.request(url, { timeoutMs: 15000, as: "json" })).body;
    const c = j.current,
      d = j.daily;
    if (typeof c?.temperature_2m !== "number") throw new Error("no temperature in the answer");
    const day = (i: number) =>
      d && typeof d.temperature_2m_max?.[i] === "number"
        ? {
            min: d.temperature_2m_min[i],
            max: d.temperature_2m_max[i],
            precipitation: d.precipitation_sum?.[i] ?? null,
            description: WMO[d.weather_code?.[i]] ?? null,
          }
        : null;
    ctx.setState({
      temperature: c.temperature_2m,
      apparentTemperature: c.apparent_temperature ?? null,
      humidity: c.relative_humidity_2m ?? null,
      precipitation: c.precipitation ?? null,
      windSpeed: c.wind_speed_10m ?? null,
      weatherCode: c.weather_code ?? null,
      description: WMO[c.weather_code] ?? null,
      isDay: c.is_day === undefined ? null : c.is_day === 1,
      today: day(0),
      tomorrow: day(1),
      // Open-Meteo's current.time is local time in the zone asked for, without offset
      observedAt: typeof c.time === "string" ? c.time : null,
      fetchedAt: new Date().toISOString(),
      error: null,
      stale: false,
    });
    ctx.setStore({ fetchedFor: p });
    l.lastOk = true;
  } catch (e: any) {
    l.lastOk = false;
    const error = e?.message || String(e);
    const old = ctx.state.fetchedAt ? Date.now() - Date.parse(ctx.state.fetchedAt) : Infinity;
    ctx.setState({ error, stale: old > 3 * ctx.store.minutes * 60e3 });
    ctx.log(`Open-Meteo: ${error} (again in ${ctx.store.retrySeconds} s)`);
  }
  l.kick$.next();
}

// When the next request is due: now for a new place, after a failure in retrySeconds,
// otherwise `minutes` after the last good one (also across restarts: fetchedAt is retained).
function delay(ctx: Ctx, p: Place) {
  const l = L(ctx);
  // a new place (also after a restart: compared with the one it last fetched for)
  if (JSON.stringify(p) !== JSON.stringify(l.place ?? ctx.store.fetchedFor)) return 0;
  if (!l.lastOk) return Math.max(0, l.lastAttempt + ctx.store.retrySeconds * 1000 - Date.now());
  const last = ctx.state.fetchedAt ? Date.parse(ctx.state.fetchedAt) : 0;
  return Math.max(0, last + ctx.store.minutes * 60e3 - Date.now());
}

const day = {
  type: "object",
  nullable: true,
  doc: "forecast",
  props: {
    min: { type: "number", unit: "°C" },
    max: { type: "number", unit: "°C" },
    precipitation: { type: "number", nullable: true, unit: "mm" },
    description: { type: "string", nullable: true },
  },
} as const;

export default defineService({
  id: "weather",
  kind: "integration",
  provides: ["weather"],
  title: "Tiempo",
  doc: "Weather at the house from Open-Meteo (no key): current conditions and today's and tomorrow's forecast.",
  state: {
    temperature: null,
    apparentTemperature: null,
    humidity: null,
    precipitation: null,
    windSpeed: null,
    weatherCode: null,
    description: null,
    isDay: null,
    today: null,
    tomorrow: null,
    observedAt: null,
    fetchedAt: null,
    error: null,
    stale: false,
  },
  types: {
    temperature: { type: "number", nullable: true, unit: "°C", doc: "outdoor temperature at 2 m" },
    apparentTemperature: { type: "number", nullable: true, unit: "°C", doc: "feels like" },
    humidity: { type: "number", nullable: true, unit: "%" },
    precipitation: { type: "number", nullable: true, unit: "mm", doc: "in the last 15 min" },
    windSpeed: { type: "number", nullable: true, unit: "km/h" },
    weatherCode: { type: "number", nullable: true, doc: "WMO code" },
    description: { type: "string", nullable: true },
    isDay: { type: "boolean", nullable: true },
    today: day,
    tomorrow: day,
    observedAt: { type: "string", nullable: true, doc: "when Open-Meteo measured it, local time" },
    fetchedAt: { type: "string", nullable: true, doc: "when it was asked, ISO time" },
    error: { type: "string", nullable: true, doc: "the last request failed: why" },
  },
  store: { minutes: 15, retrySeconds: 60, fetchedFor: null as Place | null },
  commands: {
    refresh: {
      doc: "Ask Open-Meteo now",
      async run(ctx) {
        const p = L(ctx).place;
        if (!p) throw new Error("no location yet (home)");
        await fetchNow(ctx, p);
        return { temperature: ctx.state.temperature, error: ctx.state.error };
      },
    },
    config: {
      doc: "How often to ask, and how soon to try again after a failure",
      args: {
        minutes: { type: "number", min: 1, max: 1440 },
        retrySeconds: { type: "number", min: 1, max: 3600 },
      },
      run(ctx, args) {
        ctx.setStore(args);
        L(ctx).kick$.next();
        return { minutes: ctx.store.minutes, retrySeconds: ctx.store.retrySeconds };
      },
    },
  },
  setup(ctx) {
    const place$ = ctx.state$("home").pipe(
      map((h) => ({ latitude: h.latitude, longitude: h.longitude, timezone: h.timezone })),
      distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );
    // a request when due; planned again after each attempt, or when the place or settings change
    const l = L(ctx);
    const due$ = combineLatest([place$, l.kick$.pipe(startWith(undefined))]).pipe(
      switchMap(([p]) => timer(delay(ctx, p)).pipe(map(() => p))),
    );
    ctx.react(due$, async (p) => {
      l.place = p;
      await fetchNow(ctx, p);
    });
  },
});
