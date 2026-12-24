// Sunrise and sunset, computed: NOAA's solar position algorithm (the one behind the NOAA
// Solar Calculator). Against Open-Meteo's times for the house (7 days): within 8 s; the
// suncalc package was 80-104 s off. No network, no dependency.
const rad = Math.PI / 180,
  deg = 180 / Math.PI;

function solar(jd: number) {
  const T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C =
    Math.sin(M * rad) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
    Math.sin(2 * M * rad) * (0.019993 - 0.000101 * T) +
    Math.sin(3 * M * rad) * 0.000289;
  const omega = 125.04 - 1934.136 * T;
  const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * rad);
  const eps =
    23 +
    (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60 +
    0.00256 * Math.cos(omega * rad);
  const decl = Math.asin(Math.sin(eps * rad) * Math.sin(lambda * rad));
  const y = Math.tan((eps / 2) * rad) ** 2;
  const eqt =
    4 *
    deg *
    (y * Math.sin(2 * L0 * rad) -
      2 * e * Math.sin(M * rad) +
      4 * e * y * Math.sin(M * rad) * Math.cos(2 * L0 * rad) -
      0.5 * y * y * Math.sin(4 * L0 * rad) -
      1.25 * e * e * Math.sin(2 * M * rad)); // minutes
  return { decl, eqt };
}

// The time the sun crosses `angle` degrees below the horizon on the UTC date of d0 (ms at
// 00:00 UTC), rising or setting; "day"/"night" when it does not (polar). Refined 3 times.
function event(
  d0: number,
  lat: number,
  lon: number,
  rising: boolean,
  angle: number,
): number | "day" | "night" {
  let t = d0 + 12 * 3600e3 - lon * 4 * 60e3; // first guess: solar noon
  for (let i = 0; i < 3; i++) {
    const { decl, eqt } = solar(t / 86400e3 + 2440587.5);
    const cosH =
      Math.cos((90 + angle) * rad) / (Math.cos(lat * rad) * Math.cos(decl)) -
      Math.tan(lat * rad) * Math.tan(decl);
    if (cosH > 1) return "night";
    if (cosH < -1) return "day";
    const H = Math.acos(cosH) * deg;
    t = d0 + (720 - 4 * lon - eqt + (rising ? -4 : 4) * H) * 60e3;
  }
  return Math.round(t);
}

export type SunDay = {
  sunrise: number | null;
  sunset: number | null;
  dawn: number | null;
  dusk: number | null;
  polar: "day" | "night" | null;
};

/** The sun on a calendar date (y, m 0-11, d; overflow is fine) at a place. */
export function sunDay(y: number, m: number, d: number, lat: number, lon: number): SunDay {
  // the place's date: its solar noon falls on this UTC date, shifted by longitude
  const d0 = Date.UTC(y, m, d);
  const rise = event(d0, lat, lon, true, 0.833),
    set = event(d0, lat, lon, false, 0.833);
  const dawn = event(d0, lat, lon, true, 6),
    dusk = event(d0, lat, lon, false, 6);
  const num = (x: number | string) => (typeof x === "number" ? x : null);
  return {
    sunrise: num(rise),
    sunset: num(set),
    dawn: num(dawn),
    dusk: num(dusk),
    polar: typeof rise === "string" ? rise : null,
  };
}

/** The sun's date (y, m 0-11, d) at a longitude: the day between two solar midnights. Needs no
 *  time zone data (Intl with a timeZone loads ICU's: +5-6 MB RSS on Bun, +8 MB on Node). It is
 *  the local date except between local and solar midnight (Madrid: up to 1-2 h after midnight). */
export function solarDate(at: number, lon: number): [number, number, number] {
  const d = new Date(at + lon * 240e3);
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
}

/** When the solar date of `solarDate` ends: the next solar midnight. */
export function solarMidnightAfter(at: number, lon: number): number {
  const [y, m, d] = solarDate(at, lon);
  return Date.UTC(y, m, d + 1) - lon * 240e3;
}

/** The calendar date (y, m 0-11, d) of an instant in a time zone (loads ICU's zone data). */
export function localDate(at: number, timeZone: string): [number, number, number] {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(new Date(at))
    .split("-")
    .map(Number) as [number, number, number];
  return [y, m - 1, d];
}
