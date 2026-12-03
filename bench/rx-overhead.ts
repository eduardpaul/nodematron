// Per-message cost of a handler behind RxJS (Observable + map/filter/distinct) vs a plain callback.
import { distinctUntilChanged, filter, map, Observable } from "../runtime/rx.ts";

const N = 2_000_000;
let sink = 0;
const handlers: ((m: any) => void)[] = [];
const emit = (m: any) => {
  for (const h of handlers) h(m);
};
function bench(name: string, setup: () => () => void) {
  const off = setup();
  for (let i = 0; i < 100_000; i++) emit({ text: i & 1 ? "true" : "false", n: i });
  const t = performance.now();
  for (let i = 0; i < N; i++) emit({ text: i & 1 ? "true" : "false", n: i });
  const ns = ((performance.now() - t) * 1e6) / N;
  off();
  handlers.length = 0;
  console.log(`${name.padEnd(34)} ${ns.toFixed(0)} ns/message`);
}
bench("plain callback (same logic)", () => {
  let last: any;
  handlers.push((m) => {
    const v = m.text === "true";
    if (m.n % 3 && v !== last) {
      last = v;
      sink++;
    }
  });
  return () => {};
});
bench("Observable + map/filter/distinct", () => {
  const s = new Observable<any>((sub) => {
    const h = (m: any) => sub.next(m);
    handlers.push(h);
    return () => {};
  })
    .pipe(
      filter((m) => m.n % 3 !== 0),
      map((m) => m.text === "true"),
      distinctUntilChanged(),
    )
    .subscribe(() => sink++);
  return () => s.unsubscribe();
});
console.log(
  (globalThis as any).Bun
    ? `bun ${(globalThis as any).Bun.version}`
    : `node ${process.versions.node}`,
  sink > 0,
);
