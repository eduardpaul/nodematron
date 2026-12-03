// RxJS memory: loading it (package entry vs the single-file UMD build), then N pipelines.
//   bun bench/rx-import.mjs umd 100   |   node --expose-gc bench/rx-import.mjs index 100
import { createRequire } from "node:module";

const [what, n = "0"] = process.argv.slice(2);
const gc = globalThis.Bun ? () => Bun.gc(true) : globalThis.gc;
const settle = async () => {
  await new Promise((r) => setTimeout(r, 300));
  gc?.();
  gc?.();
  return process.memoryUsage().rss;
};
const before = await settle();
let rx;
if (what === "index") rx = await import("rxjs");
if (what === "umd")
  rx = createRequire(import.meta.url)("../node_modules/rxjs/dist/bundles/rxjs.umd.min.js");
if (what === "umd-full")
  rx = createRequire(import.meta.url)("../node_modules/rxjs/dist/bundles/rxjs.umd.js");
const loaded = await settle();
if (rx) {
  const {
    Subject,
    combineLatest,
    map,
    filter,
    debounceTime,
    distinctUntilChanged,
    switchMap,
    timer,
    scan,
  } = rx;
  for (let i = 0; i < +n; i++) {
    const a = new Subject(),
      b = new Subject();
    combineLatest([a, b])
      .pipe(
        map(([x, y]) => x + y),
        filter((v) => v > 0),
        distinctUntilChanged(),
        debounceTime(10),
        scan((k) => k + 1, 0),
      )
      .subscribe();
    a.pipe(switchMap(() => timer(60000))).subscribe();
    for (let k = 0; k < 20; k++) {
      a.next(k);
      b.next(k);
    }
  }
}
const after = await settle();
const mb = (x) => (x / 1048576).toFixed(1);
console.log(
  `${what.padEnd(5)} ${globalThis.Bun ? "bun " : "node"} n=${n.padEnd(4)} load ${mb(loaded - before)} MB  pipelines ${mb(after - loaded)} MB`,
);
process.exit(0);
