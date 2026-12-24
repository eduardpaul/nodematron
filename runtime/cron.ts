// Cron expressions for `schedules`: "m h dom mon dow" in the process's local time (TZ), like
// Node-RED's inject node. Fields: *, n, a-b, lists (a,b), steps (*/15, 0-30/5). Day of week 0-6
// (0 = Sunday, 7 also Sunday). When both day of month and day of week are restricted, either
// matches (classic cron). Shorthands: @hourly, @daily (@midnight), @weekly, @monthly, @yearly.
const SHORT: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

export type Cron = {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
  text: string;
};

export function parseCron(text: string): Cron {
  const expr = SHORT[text.trim()] || text.trim();
  const parts = expr.split(/\s+/);
  const [minute, hour, dom, month, dow] = parts;
  if (!minute || !hour || !dom || !month || !dow || parts.length !== 5)
    throw new Error(`cron "${text}": expected 5 fields (minute hour day month weekday)`);
  const cron: Cron = {
    minute: field(minute, [0, 59], text),
    hour: field(hour, [0, 23], text),
    dom: field(dom, [1, 31], text),
    month: field(month, [1, 12], text),
    dow: field(dow, [0, 7], text),
    domAny: dom === "*",
    dowAny: dow === "*",
    text,
  };
  if (cron.dow.delete(7)) cron.dow.add(0);
  return cron;
}

function field(p: string, [lo, hi]: [number, number], text: string): Set<number> {
  const out = new Set<number>();
  for (const item of p.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
    if (!m) throw new Error(`cron "${text}": cannot read "${item}"`);
    const a = m[1] === "*" ? lo : +m[1]!,
      b = m[1] === "*" ? hi : m[2] !== undefined ? +m[2] : m[3] ? hi : a,
      step = m[3] ? +m[3] : 1;
    if (a < lo || b > hi || a > b || step < 1)
      throw new Error(`cron "${text}": "${item}" out of ${lo}-${hi}`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

function dayMatches(c: Cron, d: Date) {
  const dom = c.dom.has(d.getDate()),
    dow = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dow;
  if (c.dowAny) return dom;
  return dom || dow;
}

/** The first time strictly after `from` (ms) that the expression matches, in local time. */
export function nextCron(cron: Cron | string, from: number): number {
  const c = typeof cron === "string" ? parseCron(cron) : cron;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let guard = 0; guard < 100000; guard++) {
    if (!c.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  throw new Error(`cron "${c.text}" never matches`);
}
