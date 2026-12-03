// Sun: whether it is dark, computed here for the house's location (home): no network. Dark is
// from sunset + margin to sunrise - margin (luz.js's rule: 30 min). Replaces Node-RED's daily
// Open-Meteo call: the same times within 8 s (both are computed, see runtime/solar.ts), with
// no fallback guesses when there is no internet.
// It wakes exactly when dark changes (or the date does), not on a polling tick, and publishes
// only when something changed. "Today" is the sun's day at the house (solar midnight to solar
// midnight): no time zone data needed, which saves 5-8 MB; dark does not depend on it.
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
import { solarDate, solarMidnightAfter, sunDay } from "../../runtime/solar.ts";

type Place = { latitude: number; longitude: number };
const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());
// Per running instance (not module globals: tests and reloads get their own).
type Local = { place: Place | null; nextAt: number; kick$: InstanceType<typeof Subject<void>> };
const locals = new WeakMap<object, Local>();
const L = (ctx: Ctx): Local => {
  let l = locals.get(ctx);
  if (!l) locals.set(ctx, (l = { place: null, nextAt: 0, kick$: new Subject<void>() })); // place: the location it last computed for; nextAt: when something changes next; kick$: after each update, plan the next wake-up
  return l;
};

// Dark now, and the dark periods around: from sunset + margin to the next sunrise - margin.
export function compute(p: Place, margin: number, now = Date.now()) {
  const [y, m, d] = solarDate(now, p.longitude);
  const days = [-1, 0, 1, 2].map((k) => sunDay(y, m, d + k, p.latitude, p.longitude));
  const today = days[1];
  const nights: { from: number; until: number }[] = [];
  for (let i = 0; i < 3; i++) {
    const a = days[i],
      b = days[i + 1];
    if (a.sunset !== null && b.sunrise !== null)
      nights.push({ from: a.sunset + margin, until: b.sunrise - margin });
  }
  const real = today.polar
    ? today.polar === "night"
    : nights.some((n) => now >= n.from && now < n.until);
  const night = nights.find((n) => n.until > now) || null; // the current one, or the next
  // the next moment something changes: a night's edge, or the date
  const edges = nights.flatMap((n) => [n.from, n.until]).filter((t) => t > now);
  const next = Math.min(...edges, solarMidnightAfter(now, p.longitude), now + 6 * 3600e3);
  return { real, today, night, next };
}

function update(ctx: Ctx) {
  const l = L(ctx);
  if (!l.place) return;
  const c = compute(l.place, ctx.store.marginMinutes * 60e3);
  const dark = ctx.state.override ?? c.real;
  const next = {
    dark,
    polar: c.today.polar,
    sunrise: iso(c.today.sunrise),
    sunset: iso(c.today.sunset),
    dawn: iso(c.today.dawn),
    dusk: iso(c.today.dusk),
    night: c.night && { from: iso(c.night.from), until: iso(c.night.until) },
  };
  if (dark !== ctx.state.dark) ctx.emit("changed", { dark });
  // only what changed: a retained state message per change, not per wake-up
  const patch = Object.fromEntries(
    Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(ctx.state[k])),
  );
  if (Object.keys(patch).length) ctx.setState(patch);
  l.nextAt = c.next;
  l.kick$.next();
}

export default defineService({
  id: "sun",
  kind: "service",
  title: "Sun",
  doc: "Whether it is dark at the house, and today's sun times. Computed locally from home's location.",
  state: {
    dark: false,
    polar: null,
    sunrise: null,
    sunset: null,
    dawn: null,
    dusk: null,
    night: null,
    override: null,
  },
  types: {
    polar: {
      type: "enum",
      values: ["day", "night"],
      nullable: true,
      doc: "the sun does not rise or set today",
    },
    sunrise: { type: "string", nullable: true, doc: "ISO time" },
    sunset: { type: "string", nullable: true, doc: "ISO time" },
    dawn: { type: "string", nullable: true, doc: "civil dawn, ISO time" },
    dusk: { type: "string", nullable: true, doc: "civil dusk, ISO time" },
    night: {
      type: "object",
      nullable: true,
      props: { from: { type: "string" }, until: { type: "string" } },
      doc: "the dark period now, or the next one (with the margin)",
    },
    override: { type: "boolean", nullable: true, doc: "dark forced by hand; null = the real sun" },
  },
  store: { marginMinutes: 30 },
  events: { changed: { doc: "Dark or day changed", payload: { dark: { type: "boolean" } } } },
  commands: {
    override: {
      doc: "Pretend it is dark (true) or day (false); null goes back to the real sun",
      args: { dark: { type: "boolean", nullable: true, required: true } },
      run(ctx, { dark }) {
        ctx.setState({ override: dark });
        update(ctx);
        return { dark: ctx.state.dark };
      },
    },
    config: {
      doc: "Minutes after sunset (and before sunrise) that still count as day",
      args: { marginMinutes: { type: "number", min: -120, max: 120, required: true } },
      run(ctx, { marginMinutes }) {
        ctx.setStore({ marginMinutes });
        update(ctx);
        return { marginMinutes, dark: ctx.state.dark };
      },
    },
  },
  setup(ctx) {
    const place$ = ctx.state$("home").pipe(
      map((h) => ({ latitude: h.latitude, longitude: h.longitude })),
      distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );
    // at once for a new place; otherwise at the next change, planned again after each update
    const key = (p: Place | null) => JSON.stringify(p);
    const l = L(ctx);
    const wake$ = combineLatest([place$, l.kick$.pipe(startWith(undefined))]).pipe(
      switchMap(([p]) =>
        timer(key(p) === key(l.place) ? Math.max(0, l.nextAt - Date.now()) + 50 : 0).pipe(
          map(() => p),
        ),
      ),
    );
    ctx.react(wake$, (p) => {
      l.place = p;
      update(ctx);
    });
  },
});
