// A journal: what happened, appended to files by the hour and read back by time. For what does
// not fit a retained message and must outlive a restart (a trace, a history).
//
//   await append(dir, [{ at: Date.now(), topic, payload }]);     // one line each, in <dir>/<hour>.jsonl
//   const entries = await read(dir, from, to);                   // oldest first
//   await prune(dir, { keepMs: 7 * DAY, maxBytes: 100e6 });      // the oldest hours go
//
// One file per hour (UTC, "2026-12-08T14.jsonl"), so a time is found without an index and the old
// is dropped a file at a time. The files are behind `journal.files`: the disk, or in a test
// `t.swap(journal, "files", memoryFiles())`. A line cut short by a crash is skipped when read.
// What is journaled is the house's (states, settings, addresses): the directory and its files are
// made for their owner only, like a backup.
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export type Files = {
  append(dir: string, file: string, text: string): Promise<void>;
  list(dir: string): Promise<{ name: string; bytes: number }[]>;
  read(dir: string, file: string): Promise<string>;
  remove(dir: string, file: string): Promise<void>;
};

export const disk: Files = {
  async append(dir, file, text) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(join(dir, file), text, { mode: 0o600 });
  },
  async list(dir) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return []; // not there yet: nothing was written
    }
    const out: { name: string; bytes: number }[] = [];
    for (const name of names) {
      const s = await stat(join(dir, name)).catch(() => null);
      if (s?.isFile()) out.push({ name, bytes: s.size });
    }
    return out;
  },
  read: (dir, file) => readFile(join(dir, file), "utf8"),
  remove: (dir, file) => rm(join(dir, file), { force: true }),
};

/** The files a journal writes to. */
export const journal: { files: Files } = { files: disk };

/** Files in memory, for tests: `all` maps "<dir>/<file>" to its text; `failing(true)` makes every
 * write fail (a full disk). */
export function memoryFiles(): Files & { all: Map<string, string>; failing(on?: boolean): void } {
  const all = new Map<string, string>();
  let failing = false;
  const key = (dir: string, file: string) => `${dir}/${file}`;
  return {
    all,
    failing(on = true) {
      failing = on;
    },
    async append(dir, file, text) {
      if (failing) throw new Error("no space left on device");
      all.set(key(dir, file), (all.get(key(dir, file)) ?? "") + text);
    },
    async list(dir) {
      return [...all]
        .filter(([k]) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes("/"))
        .map(([k, v]) => ({ name: k.slice(dir.length + 1), bytes: Buffer.byteLength(v) }));
    },
    async read(dir, file) {
      const v = all.get(key(dir, file));
      if (v === undefined) throw new Error(`no such file: ${key(dir, file)}`);
      return v;
    },
    async remove(dir, file) {
      all.delete(key(dir, file));
    },
  };
}

const HOUR = 3600_000;
const NAME = /^\d{4}-\d\d-\d\dT\d\d\.jsonl$/;
/** The file an entry of that time goes in. */
export const fileOf = (at: number) => `${new Date(at).toISOString().slice(0, 13)}.jsonl`;
/** When a file's hour starts. */
const startOf = (name: string) => Date.parse(`${name.slice(0, 13)}:00:00Z`);

/** The journal's files, oldest first. */
export async function hours(dir: string): Promise<{ name: string; from: number; bytes: number }[]> {
  return (await journal.files.list(dir))
    .filter((f) => NAME.test(f.name))
    .map((f) => ({ ...f, from: startOf(f.name) }))
    .sort((a, b) => a.from - b.from);
}

/** Appends entries, each to the file of its `at`. */
export async function append<T extends { at: number }>(
  dir: string,
  entries: readonly T[],
): Promise<void> {
  // by the hour as a number: the file's name is made once per hour, not once per line
  const byHour = new Map<number, string[]>();
  for (const e of entries) {
    const h = Math.floor(e.at / HOUR);
    let lines = byHour.get(h);
    if (!lines) byHour.set(h, (lines = []));
    lines.push(JSON.stringify(e));
  }
  for (const [h, lines] of byHour)
    await journal.files.append(dir, fileOf(h * HOUR), `${lines.join("\n")}\n`);
}

/** A line as an entry. A line a crash (or a full disk) cut short has no newline, so the next one
 * written is glued to it: that one is whole at the line's end, and is kept. */
function parse(line: string): any {
  for (let i = 0; i >= 0; i = line.indexOf('{"', i + 1)) {
    try {
      return JSON.parse(line.slice(i));
    } catch {}
  }
  return undefined;
}

/** The entries with from <= at <= to, oldest first; `take` leaves some out before they are kept
 * (a filter that saves memory on a long range). `newest: n`: only the newest n are wanted, so it
 * reads back from the end and stops at the hour that fills them (it answers at least those, and
 * the rest of that hour), instead of bringing the whole range into memory. */
export async function read<T extends { at: number }>(
  dir: string,
  from: number,
  to: number,
  take: (e: T) => boolean = () => true,
  o: { newest?: number } = {},
): Promise<T[]> {
  const out: T[] = [];
  const all = (await hours(dir)).filter((h) => h.from + HOUR > from && h.from <= to);
  for (const h of o.newest ? all.reverse() : all) {
    if (o.newest && out.length >= o.newest) break;
    let text: string;
    try {
      text = await journal.files.read(dir, h.name);
    } catch {
      continue; // pruned meanwhile
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      const e: T = parse(line);
      if (typeof e?.at === "number" && e.at >= from && e.at <= to && take(e)) out.push(e);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Drops the hours that ended more than `keepMs` ago, then the oldest until the rest fits in
 * `maxBytes` (the newest hour always stays). Answers what is left. */
export async function prune(
  dir: string,
  o: { keepMs?: number; maxBytes?: number; now?: number } = {},
): Promise<{ since: number | null; bytes: number; removed: number }> {
  const now = o.now ?? Date.now();
  const all = await hours(dir);
  let bytes = all.reduce((n, h) => n + h.bytes, 0),
    removed = 0;
  while (all.length > 1) {
    const h = all[0]!;
    const old = o.keepMs !== undefined && h.from + HOUR <= now - o.keepMs;
    const big = o.maxBytes !== undefined && bytes > o.maxBytes;
    if (!old && !big) break;
    await journal.files.remove(dir, h.name);
    bytes -= h.bytes;
    removed++;
    all.shift();
  }
  return { since: all[0]?.from ?? null, bytes, removed };
}
