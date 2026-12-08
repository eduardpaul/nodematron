// RxJS for services: `import { map, switchMap, timer } from "nodematron/runtime/rx.ts"`.
//
// Loaded from RxJS's single-file build: the package entry ("rxjs") loads ~250 modules and
// costs 8-16 MB of RSS; this file costs 1.6-2.5 MB (bench/rx-import.mjs). Same code, same
// types. A service that imports "rxjs" directly works too, but pays the difference.
import { createRequire } from "node:module";
import type * as Rx from "rxjs";

const require = createRequire(import.meta.url);
// rxjs/dist/cjs/index.js -> rxjs/dist/bundles/ (the path is not in the package's "exports")
const rx: typeof Rx = require(
  require.resolve("rxjs").replace(/cjs[\\/]index\.js$/, "bundles/rxjs.umd.min.js"),
);

// An error nobody handles is rethrown from a timer by RxJS 7, which would kill the runtime and
// every service in it. Log it instead (ctx.react resubscribes; see host.ts).
rx.config.onUnhandledError = (e: any) => console.log("[rx] unhandled stream error:", e?.stack || e);

export type { MonoTypeOperatorFunction, OperatorFunction, Subscription } from "rxjs";
export type Observable<T> = Rx.Observable<T>;
export const Observable = rx.Observable;
export const {
  // creation
  Subject,
  BehaviorSubject,
  ReplaySubject,
  of,
  from,
  EMPTY,
  NEVER,
  timer,
  interval,
  merge,
  combineLatest,
  concat,
  race,
  zip,
  defer,
  fromEvent,
  // operators
  map,
  filter,
  scan,
  reduce,
  tap,
  take,
  takeUntil,
  takeWhile,
  skip,
  skipWhile,
  first,
  last,
  distinctUntilChanged,
  distinctUntilKeyChanged,
  debounceTime,
  throttleTime,
  auditTime,
  sampleTime,
  delay,
  switchMap,
  mergeMap,
  concatMap,
  exhaustMap,
  withLatestFrom,
  startWith,
  pairwise,
  buffer,
  bufferTime,
  bufferCount,
  windowTime,
  groupBy,
  share,
  shareReplay,
  timeout,
  catchError,
  retry,
  ignoreElements,
  endWith,
  finalize,
  toArray,
  partition,
  timestamp,
  timeInterval,
  count,
  repeat,
  expand,
} = rx;
