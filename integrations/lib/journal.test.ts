import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "../../runtime/testing.ts";
import { append, fileOf, hours, prune, read } from "./journal.ts";

const T0 = Date.parse("2026-12-08T14:30:00Z");
const HOUR = 3600e3;

test("a journal on disk: a file per hour, read back by time, a line cut short by a crash skipped", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "journal-")), "trace", "home");
  try {
    assert.deepEqual(await hours(dir), [], "a directory that is not there yet is empty");
    await append(dir, [
      { at: T0, n: 1 },
      { at: T0 + 1000, n: 2 },
      { at: T0 + HOUR, n: 3 },
    ]);
    await append(dir, [{ at: T0 + 2000, n: 4 }]);
    assert.deepEqual(
      (await hours(dir)).map((h) => h.name),
      ["2026-12-08T14.jsonl", "2026-12-08T15.jsonl"],
    );
    assert.equal(fileOf(T0), "2026-12-08T14.jsonl");
    // states, settings and addresses are in there: for its owner only, like a backup
    assert.equal(statSync(dir).mode & 0o077, 0);
    assert.equal(statSync(join(dir, fileOf(T0))).mode & 0o077, 0);
    appendFileSync(join(dir, fileOf(T0)), '{"at":17652'); // the process died while writing
    const ns = async (from: number, to: number) =>
      (await read<{ at: number; n: number }>(dir, from, to)).map((e) => e.n);
    assert.deepEqual(await ns(0, T0 + 2 * HOUR), [1, 2, 4, 3], "oldest first");
    assert.deepEqual(await ns(T0 + 1000, T0 + 2000), [2, 4], "both ends count");
    assert.deepEqual(await ns(T0 + HOUR, T0 + HOUR), [3]);
    assert.deepEqual(
      (await read<{ at: number; n: number }>(dir, 0, T0 + 2 * HOUR, (e) => e.n > 2)).length,
      2,
    );
    const newest = await read<{ at: number; n: number }>(dir, 0, T0 + 2 * HOUR, undefined, {
      newest: 1,
    });
    assert.deepEqual(
      newest.map((e) => e.n),
      [3],
      "the newest one: back from the end, no further than the hour that has it",
    );
    // the line written after the one that was cut short is glued to it: it is not lost with it
    await append(dir, [{ at: T0 + 3000, n: 5 }]);
    assert.deepEqual(await ns(0, T0 + 2 * HOUR), [1, 2, 4, 5, 3]);
  } finally {
    rmSync(join(dir, "..", ".."), { recursive: true, force: true });
  }
});

test("a journal drops its oldest hours: the ones past keepMs, then until it fits maxBytes; the newest stays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-"));
  try {
    for (let h = 0; h < 5; h++) await append(dir, [{ at: T0 + h * HOUR, text: "x".repeat(80) }]);
    const now = T0 + 4 * HOUR + 60e3;
    const kept = await prune(dir, { keepMs: 2 * HOUR, now });
    assert.equal(kept.removed, 2, "hours 14 and 15 ended more than two hours ago");
    assert.equal(kept.since, Date.parse("2026-12-08T16:00:00Z"));
    const line = kept.bytes / 3;
    const small = await prune(dir, { maxBytes: line * 1.5, now });
    assert.deepEqual([small.removed, small.bytes], [2, line]);
    const none = await prune(dir, { maxBytes: 1, keepMs: 1, now: now + 100 * HOUR });
    assert.equal(none.removed, 0, "the hour being written is never dropped");
    assert.equal((await hours(dir)).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
