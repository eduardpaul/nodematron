import { assert, test } from "../../runtime/testing.ts";
import { type Kept, keep, kept, last, trim } from "./keep.ts";

test("keep: bounded by max (the oldest go), expiring by ttlMs; a key kept again is the newest", () => {
  const m: Record<string, Kept<number>> = {};
  keep(m, "a", 1, { max: 2, now: 1 });
  keep(m, "b", 2, { max: 2, now: 2 });
  keep(m, "a", 3, { max: 2, now: 3 });
  keep(m, "c", 4, { max: 2, now: 4 });
  assert.deepEqual(Object.keys(m), ["a", "c"], "b was the oldest");
  assert.equal(kept(m, "a"), 3);
  assert.equal(kept(m, "c", { ttlMs: 10, now: 20 }), undefined, "expired");
  trim(m, { ttlMs: 10, now: 20 });
  assert.deepEqual(m, {});
  assert.deepEqual(last([1, 2, 3], 4, 3), [2, 3, 4]);
});
