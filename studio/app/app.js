// The studio page: the services (left), the code with what the analyzer reads from it (center),
// the running service (right: state, settings, timers, commands, activity; the map; the log).
// Plain JS, no build step. Monaco comes from node_modules (served by studio/server.ts).
import { drawGraph } from "./graph.js";

// ------------------------------------------------------------------ small helpers
const $ = (s, el = document) => el.querySelector(s);
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity))
    if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}
async function api(method, path, body) {
  const r = await fetch(`api/${path}`, {
    method,
    headers: {
      "x-studio": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let j = {};
  try {
    j = await r.json();
  } catch {}
  return { status: r.status, ok: r.ok, body: j };
}
const ago = (t) => {
  if (!t) return "";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 5
    ? "just now"
    : s < 60
      ? `${s} s ago`
      : s < 3600
        ? `${Math.round(s / 60)} min ago`
        : s < 86400
          ? `${Math.round(s / 3600)} h ago`
          : `${Math.round(s / 86400)} d ago`;
};
const until = (t) => {
  const s = Math.round((t - Date.now()) / 1000);
  if (s <= 0) return "due now";
  const h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    x = s % 60;
  return `in ${h ? `${h} h ${String(m).padStart(2, "0")} min` : m ? `${m}:${String(x).padStart(2, "0")}` : `${x} s`}`;
};
const clock = (t) =>
  new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const show = (v) =>
  v === undefined ? "—" : typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
const short = (s, n = 60) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const statusClass = (s) =>
  ["online", "offline", "error", "starting", "unknown"].includes(s) ? s : "stopped";
function throttle(fn, ms) {
  let due = null;
  return () => {
    if (due) return;
    due = setTimeout(() => {
      due = null;
      fn();
    }, ms);
  };
}

// ------------------------------------------------------------------ state
const S = {
  info: null, // /api/services
  live: { state: {}, store: {}, status: {}, health: {}, wiring: {}, meta: {} },
  events: [],
  logs: [],
  activity: new Map(),
  lastSeen: new Map(),
  sel: null,
  doc: null,
  docs: new Map(),
  tab: "live",
  graphAll: false,
  logFilter: "",
  logOnlySel: true,
  monaco: null,
  editor: null,
  libsEtag: null,
};

// ------------------------------------------------------------------ boot
const monacoReady = new Promise((res, rej) => {
  window.require.config({ paths: { vs: "vs" } });
  window.require(["vs/editor/editor.main"], (m) => res(window.monaco || m), rej);
});
init();

async function init() {
  connectLive();
  await refreshServices();
  const want = decodeURIComponent(location.hash.slice(1));
  const first =
    S.info.services.find((s) => s.id === want) ||
    S.info.services.find((s) => s.file && s.kind === "automation") ||
    S.info.services.find((s) => s.file);
  const monaco = await monacoReady;
  setupMonaco(monaco);
  if (first) select(first.id);
  else $("#editor-empty").textContent = "No services in this directory yet: + New.";
  loadLibs();
}

// ------------------------------------------------------------------ services list
async function refreshServices() {
  const r = await api("GET", "services");
  if (!r.ok) {
    banner("err", `Studio: ${r.body.error || r.status}`);
    return;
  }
  S.info = r.body;
  $("#where").textContent =
    `${r.body.root} · ${r.body.dir} · runtime ${r.body.runtime}${r.body.watch ? "" : " · reload by the studio"}`;
  renderList();
  if (S.tab === "graph") renderGraph();
  fillDatalists();
}
const refreshSoon = throttle(refreshServices, 800);

const GROUPS = [
  ["automation", "Automations"],
  ["integration", "Integrations"],
  ["service", "Services"],
  ["device", "Devices"],
  ["other", "Other"],
];
const folded = new Set(["device"]);
function renderList() {
  const q = $("#search").value.trim().toLowerCase();
  const list = $("#list");
  list.textContent = "";
  const svcs = S.info.services.filter((s) => !q || `${s.id} ${s.title}`.toLowerCase().includes(q));
  const groupOf = (s) =>
    GROUPS.some(([k]) => k === s.kind)
      ? s.kind
      : ["config", "runtime"].includes(s.kind)
        ? "service"
        : "other";
  for (const [k, name] of GROUPS) {
    const items = svcs.filter((s) => groupOf(s) === k);
    if (!items.length) continue;
    const fold = folded.has(k) && !q;
    list.append(
      el(
        "div",
        {
          class: "group fold",
          onclick: () => {
            folded.has(k) ? folded.delete(k) : folded.add(k);
            renderList();
          },
        },
        `${fold ? "▸" : "▾"} ${name} (${items.length})`,
      ),
    );
    if (fold) continue;
    for (const s of items) {
      const st = S.live.status[s.id] ?? s.status;
      const health = S.live.health[s.id] ?? s.health;
      const f = S.info.files.find((x) => x.path === s.file);
      list.append(
        el(
          "div",
          {
            class: `item${s.id === S.sel ? " sel" : ""}`,
            title: `${s.id} — ${st}${s.file ? ` — ${s.file}` : s.parent ? ` — provided by ${s.parent}` : ""}`,
            onclick: () => select(s.id),
          },
          el("span", { class: `dot ${statusClass(st)}` }),
          el("span", { class: "t" }, s.title || s.id),
          el("span", { class: "id" }, s.id !== s.title ? s.id : ""),
          health?.errors
            ? el(
                "span",
                { class: "badge", title: health.lastError?.message || "" },
                String(health.errors),
              )
            : null,
          f?.errors
            ? el("span", { class: "badge", title: "does not parse" }, "!")
            : f?.warnings
              ? el(
                  "span",
                  { class: "badge w", title: `${f.warnings} studio warning(s)` },
                  String(f.warnings),
                )
              : null,
        ),
      );
    }
  }
  // files that are not (yet) a running service
  const loose = S.info.files.filter(
    (f) => !S.info.services.some((s) => s.file === f.path) && (!q || f.path.includes(q)),
  );
  if (loose.length) {
    list.append(el("div", { class: "group" }, `Files (${loose.length})`));
    for (const f of loose)
      list.append(
        el(
          "div",
          {
            class: `item${S.doc?.path === f.path && !S.sel ? " sel" : ""}`,
            onclick: () => {
              S.sel = null;
              openFile(f.path);
              renderList();
            },
          },
          el("span", { class: "dot hollow" }),
          el("span", { class: "t" }, f.path),
          f.errors ? el("span", { class: "badge" }, "!") : null,
        ),
      );
  }
}
$("#search").addEventListener("input", renderList);

async function select(id) {
  S.sel = id;
  history.replaceState(null, "", `#${encodeURIComponent(id)}`);
  renderList();
  renderPanel();
  const s = S.info.services.find((x) => x.id === id);
  const parent = s?.parent && S.info.services.find((x) => x.id === s.parent);
  const file = s?.file || parent?.file;
  if (file) await openFile(file);
  else showNoFile(s);
  if (S.tab === "graph") renderGraph();
}

// ------------------------------------------------------------------ the editor
let lensEmitter, lensCmd, hintsEmitter;
function setupMonaco(monaco) {
  S.monaco = monaco;
  const ts = monaco.typescript?.typescriptDefaults
    ? monaco.typescript
    : monaco.languages.typescript;
  S.ts = ts;
  ts.typescriptDefaults.setCompilerOptions({
    target: 99,
    module: 99,
    moduleResolution: 100,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    noImplicitAny: false,
    skipLibCheck: true,
    allowNonTsExtensions: true,
    esModuleInterop: true,
    lib: ["esnext", "dom"],
    types: [],
  });
  ts.typescriptDefaults.setEagerModelSync(true);
  $("#editor").textContent = "";
  // what each line does, at its end: inlay hints in the colours of the annotations
  monaco.editor.defineTheme("studio", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editorInlayHint.foreground": "#7fb0ff",
      "editorInlayHint.background": "#00000000",
      "editorCodeLens.foreground": "#8a93a6",
    },
  });
  S.editor = monaco.editor.create($("#editor"), {
    theme: "studio",
    automaticLayout: true,
    fontSize: 13,
    minimap: { enabled: false },
    glyphMargin: true,
    scrollBeyondLastLine: false,
    codeLens: true,
    renderWhitespace: "none",
    tabSize: 2,
    fixedOverflowWidgets: true,
    model: null,
    inlayHints: { enabled: "on", fontSize: 12, padding: true },
  });
  S.decos = S.editor.createDecorationsCollection([]);
  S.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save(false));
  lensEmitter = new monaco.Emitter();
  lensCmd = S.editor.addCommand(0, (_acc, action) => lensAction(action), "");
  monaco.languages.registerCodeLensProvider("typescript", {
    onDidChange: lensEmitter.event,
    provideCodeLenses: (model) => ({ lenses: lenses(model), dispose() {} }),
    resolveCodeLens: (_m, l) => l,
  });
  hintsEmitter = new monaco.Emitter();
  monaco.languages.registerInlayHintsProvider("typescript", {
    onDidChangeInlayHints: hintsEmitter.event,
    provideInlayHints: (model) => {
      const d = [...S.docs.values()].find((x) => x.model === model);
      return { hints: d?.hints || [], dispose() {} };
    },
  });
  monaco.languages.registerHoverProvider("typescript", {
    provideHover: (model, pos) => hover(model, pos),
  });
  S.editor.onDidChangeModelContent(() => {
    const d = S.doc;
    if (!d) return;
    const dirty = d.model.getValue() !== d.savedText;
    if (dirty !== d.dirty) {
      d.dirty = dirty;
      renderTabbar();
      // back to the saved text: what the refused save said no longer applies
      if (!dirty && d.check && !d.check.ok) {
        d.check = null;
        banner(null);
      }
    }
    analyzeSoon();
  });
  setInterval(() => {
    if (S.doc && needsTick()) lensEmitter.fire();
  }, 1000);
  setInterval(() => lensEmitter.fire(), 15000);
}

async function loadLibs() {
  const r = await fetch("api/libs", { headers: S.libsEtag ? { "if-none-match": S.libsEtag } : {} });
  if (r.status === 304 || !r.ok) return;
  S.libsEtag = r.headers.get("etag");
  const { files } = await r.json();
  S.ts.typescriptDefaults.setExtraLibs(
    Object.entries(files).map(([filePath, content]) => ({ filePath, content })),
  );
}

async function openFile(path, { reload = false } = {}) {
  let d = S.docs.get(path);
  if (!d || reload) {
    const r = await api("GET", `file?path=${encodeURIComponent(path)}`);
    if (!r.ok) {
      banner("err", r.body.error || `cannot open ${path}`);
      return;
    }
    const monaco = S.monaco;
    const uri = monaco.Uri.parse(r.body.uri);
    let model = monaco.editor.getModel(uri);
    if (model) model.setValue(r.body.text);
    else
      model = monaco.editor.createModel(
        r.body.text,
        /\.json$/.test(path) ? "json" : "typescript",
        uri,
      );
    d = {
      path,
      uri: r.body.uri,
      model,
      hash: r.body.hash,
      savedText: r.body.text,
      analysis: r.body.model,
      service: r.body.service,
      dirty: false,
      check: null,
      reload: null,
      version: model.getAlternativeVersionId(),
    };
    S.docs.set(path, d);
  }
  if (S.doc && S.doc !== d) S.doc.view = S.editor.saveViewState();
  S.doc = d;
  S.editor.setModel(d.model);
  if (d.view) S.editor.restoreViewState(d.view);
  renderTabbar();
  annotate();
  if (S.sel) revealSelected();
  banner(null);
}
function showNoFile(s) {
  S.doc = null;
  S.editor?.setModel(null);
  renderTabbar();
  $("#problems").textContent = "";
  banner(
    "info",
    s
      ? `${s.id} has no file in this directory${s.runtime ? ` (it runs in runtime "${s.runtime}")` : ""}: its live data is on the right.`
      : "Pick a service.",
  );
}
// a child service (a device z2m provides): show where its spec is
function revealSelected() {
  const d = S.doc,
    a = d?.analysis;
  if (!a || !S.sel || S.sel === a.id) return;
  const child = (a.children || []).find((c) =>
    new RegExp(
      `^${c.id.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\\{[^}]*\\\}|\{[^}]*\}/g, "[^/]+")}$`,
    ).test(S.sel),
  );
  const h = child?.handlers[0];
  if (h) {
    const p = d.model.getPositionAt(h.range[0]);
    S.editor.revealLineInCenter(p.lineNumber);
  }
}

function renderTabbar() {
  const d = S.doc;
  const n = $("#file-name");
  n.textContent = d ? d.path : "—";
  n.classList.toggle("dirty", !!d?.dirty);
  $("#btn-save").disabled = !d?.dirty;
  const a = d?.analysis;
  $("#file-meta").textContent = a
    ? `${a.id ?? "?"} · ${a.handlers.length} handlers · ${a.warnings.length} notes`
    : "";
}

// unsaved text: analysed again while typing
const analyzeSoon = (() => {
  let t = null;
  return () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const d = S.doc;
      if (!d) return;
      const v = d.model.getAlternativeVersionId();
      const r = await api("POST", "analyze", { path: d.path, text: d.model.getValue() });
      if (r.ok && d.model.getAlternativeVersionId() === v) {
        d.analysis = r.body;
        if (S.doc === d) {
          annotate();
          renderTabbar();
        }
      }
    }, 400);
  };
})();

// ------------------------------------------------------------------ annotations
// Every effect once per place in the code, with the handlers that reach it.
function effectsByPlace(a) {
  const out = new Map();
  const visit = (m) => {
    for (const h of m.handlers)
      for (const e of h.effects) {
        const k = `${e.range[0]}:${e.range[1]}`;
        const x = out.get(k) || { e, handlers: [], service: m.id };
        if (!x.handlers.includes(h)) x.handlers.push(h);
        out.set(k, x);
      }
    (m.children || []).forEach(visit);
  };
  visit(a);
  return [...out.values()];
}
const READS = new Set(["get", "secret", "env"]);
const condText = (cs) =>
  cs
    .filter((c) => c.label)
    .map((c) => (c.kind === "loop" ? c.label : c.label))
    .join(" && ");

function annotate() {
  const d = S.doc,
    monaco = S.monaco;
  if (!d || !monaco) return;
  const a = d.analysis;
  const model = d.model;
  const pos = (o) => model.getPositionAt(Math.min(o, model.getValueLength()));
  const decos = [];
  const markers = [];
  const hints = [];
  if (a) {
    // effects: the target (and the conditions written right there) at the end of their line
    const byLine = new Map();
    for (const x of effectsByPlace(a)) {
      const e = x.e;
      const line = pos(e.range[1]).lineNumber;
      const when = condText(e.localWhen || e.when);
      const txt = `${e.label}${e.dynamic ? ` (${short(e.dynamic, 30)})` : ""}${when ? ` · if ${short(when, 70)}` : ""}`;
      (byLine.get(line) || byLine.set(line, []).get(line)).push({
        txt,
        dyn: !!e.dynamic,
        read: READS.has(e.kind),
      });
      const s = pos(e.range[0]),
        t = pos(e.range[1]);
      decos.push({
        range: new monaco.Range(s.lineNumber, s.column, t.lineNumber, t.column),
        options: { inlineClassName: "fx-range" },
      });
    }
    for (const [line, xs] of byLine) {
      const col = model.getLineMaxColumn(line);
      hints.push({
        position: { lineNumber: line, column: col },
        label: xs.map((x) => x.txt).join("   "),
        paddingLeft: true,
      });
      decos.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          glyphMarginClassName: "glyph-fx",
          glyphMarginHoverMessage: { value: xs.map((x) => x.txt).join("\n\n") },
        },
      });
    }
    const handlers = [...a.handlers, ...(a.children || []).flatMap((c) => c.handlers)];
    for (const h of handlers) {
      const line = pos(h.range[0]).lineNumber;
      decos.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          glyphMarginClassName: "glyph-trig",
          glyphMarginHoverMessage: { value: h.label },
        },
      });
    }
    for (const w of a.warnings) {
      const s = pos(w.range[0]),
        t = pos(w.range[1]);
      markers.push({
        severity:
          w.severity === "warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
        message: w.message,
        source: "studio",
        startLineNumber: s.lineNumber,
        startColumn: s.column,
        endLineNumber: t.lineNumber,
        endColumn: Math.max(t.column, s.column + 1),
      });
    }
    a.errors.forEach((m, i) => {
      const r = a.errorRanges[i] || [0, 0],
        s = pos(r[0]),
        t = pos(r[1]);
      markers.push({
        severity: monaco.MarkerSeverity.Error,
        message: m,
        source: "parser",
        startLineNumber: s.lineNumber,
        startColumn: s.column,
        endLineNumber: t.lineNumber,
        endColumn: t.column + 1,
      });
    });
  }
  // the server's typecheck of the last save, and the last reload's error
  for (const x of d.check?.diagnostics || [])
    markers.push({
      severity:
        x.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
      message: `${x.message} (TS${x.code})`,
      source: "tsc",
      startLineNumber: x.line,
      startColumn: x.col,
      endLineNumber: x.line,
      endColumn: x.col + 1,
    });
  if (d.reload && !d.reload.ok) {
    const line = errorLine(d.reload.error, d.path) || 1;
    markers.push({
      severity: monaco.MarkerSeverity.Error,
      message: `reload failed, the previous version keeps running: ${short(d.reload.error || "", 400)}`,
      source: "runtime",
      startLineNumber: line,
      startColumn: 1,
      endLineNumber: line,
      endColumn: model.getLineMaxColumn(line),
    });
    decos.push({
      range: new monaco.Range(line, 1, line, 1),
      options: { isWholeLine: true, className: "reload-err-line" },
    });
  }
  S.decos.set(decos);
  d.hints = hints;
  hintsEmitter?.fire();
  monaco.editor.setModelMarkers(model, "studio", markers);
  d.markers = markers;
  lensEmitter?.fire();
  renderProblems();
}
// a stack line of the runtime's copy of the file (.name.ts.<version>.ts:LINE:COL) → LINE
function errorLine(text, path) {
  const base = path
    .split("/")
    .pop()
    .replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:\\.${base}\\.[\\d_]+\\.ts|/${base}):(\\d+):(\\d+)`).exec(text || "");
  return m ? +m[1] : null;
}

function renderProblems() {
  const p = $("#problems");
  p.textContent = "";
  const d = S.doc;
  if (!d) return;
  const icon = { 8: "✖", 4: "⚠", 2: "ℹ", 1: "·" };
  const cls = { 8: "error", 4: "warning", 2: "info", 1: "info" };
  for (const m of [...(d.markers || [])].sort(
    (a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber,
  ))
    p.append(
      el(
        "div",
        {
          class: `prob ${cls[m.severity]}`,
          onclick: () => {
            S.editor.revealLineInCenter(m.startLineNumber);
            S.editor.setPosition({ lineNumber: m.startLineNumber, column: m.startColumn });
            S.editor.focus();
          },
        },
        el("span", { class: "sev" }, icon[m.severity]),
        el("span", { class: "muted" }, `${m.source} ${m.startLineNumber}`),
        el("span", {}, short(m.message.split("\n")[0], 200)),
      ),
    );
}

// code lenses: above each handler what starts it (and when it last did), what it does, and
// only-if; live values above state and store; countdowns above timers and schedules
function needsTick() {
  const st = S.live.store[S.doc?.analysis?.id]?.$timers;
  return st && Object.values(st).some((t) => t.at - Date.now() < 600000);
}
function lenses(model) {
  const d = [...S.docs.values()].find((x) => x.model === model);
  const a = d?.analysis;
  if (!a || !lensCmd) return [];
  const out = [];
  const at = (offset, title, action) => {
    const p = model.getPositionAt(offset);
    out.push({
      range: {
        startLineNumber: p.lineNumber,
        startColumn: 1,
        endLineNumber: p.lineNumber,
        endColumn: 1,
      },
      command: { id: action ? lensCmd : "", title, arguments: action ? [action] : [] },
    });
  };
  const id = a.id;
  const timers = S.live.store[id]?.$timers || {};
  for (const h of a.handlers) handlerLenses(h, id, timers, at);
  for (const c of a.children || []) {
    const n = S.info?.services.filter((s) => s.parent === id).length || 0;
    if (c.handlers[0])
      at(
        c.handlers[0].range[0],
        `＋ ${c.id}: a service ${id} creates${n ? ` · ${n} running` : ""}`,
      );
    for (const h of c.handlers) handlerLenses(h, c.id, {}, at);
  }
  // state and store: what they are now
  const live = S.live.state[id];
  if (a.objects?.state && live)
    at(
      a.objects.state[0],
      `● now: ${short(
        Object.entries(live)
          .map(([k, v]) => `${k}=${show(v)}`)
          .join("  "),
        160,
      )}`,
      { type: "tab", tab: "live" },
    );
  const store = S.live.store[id];
  if (a.objects?.store && store) {
    const diff = Object.entries(a.store)
      .filter(([k, dcl]) => k in store && JSON.stringify(store[k]) !== JSON.stringify(dcl.value))
      .map(([k, dcl]) => `${k}=${show(store[k])} (code: ${show(dcl.value)})`);
    at(
      a.objects.store[0],
      diff.length
        ? `● running ($store): ${short(diff.join("  "), 160)} — change with config, not here`
        : "● running ($store) = these defaults",
      { type: "settings" },
    );
  }
  return out;
}
function handlerLenses(h, _id, timers, at) {
  const fx = h.effects.filter((e) => !READS.has(e.kind));
  let trig = h.label;
  const seen = Math.max(0, ...h.triggers.map((t) => S.lastSeen.get(t.wiring) || 0));
  if (seen) trig += ` · last ${ago(seen)}`;
  if (h.when.length)
    trig += ` · ${h.when.some((c) => c.kind === "loop") ? "" : "only if "}${short(condText(h.when), 80)}`;
  if (h.kind === "timer") {
    const t = timers[h.name];
    trig += t ? ` · due ${clock(t.at)} (${until(t.at)})` : " · not set";
  }
  if (h.kind === "schedule") {
    const t = timers["@" + h.name];
    if (t)
      trig += ` · next ${new Date(t.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })} (${until(t.at)})`;
  }
  if (h.stream) trig += ` · ${short(h.stream, 60)}`;
  at(h.range[0], trig, h.kind === "command" ? { type: "command", name: h.name } : null);
  if (h.kind === "command") at(h.range[0], "▶ run…", { type: "command", name: h.name });
  // what it does, and the conditions every effect shares
  if (fx.length) {
    const labels = [...new Set(fx.map((e) => e.label))];
    let common = fx[0].when;
    for (const e of fx) {
      let i = 0;
      while (i < common.length && i < e.when.length && common[i].label === e.when[i].label) i++;
      common = common.slice(0, i);
    }
    at(
      h.range[0],
      `${short(labels.slice(0, 4).join("  "), 120)}${labels.length > 4 ? `  +${labels.length - 4}` : ""}${common.length ? ` — only if ${short(condText(common), 80)}` : ""}`,
    );
  } else if (h.kind !== "setup") at(h.range[0], "(no effects the studio can see)");
}
function lensAction(a) {
  if (a.type === "command") {
    setTab("live");
    const det = document.querySelector(`details[data-cmd="${CSS.escape(a.name)}"]`);
    if (det) {
      det.open = true;
      det.scrollIntoView({ block: "center" });
      det.querySelector("input,select,textarea,button")?.focus();
    }
  }
  if (a.type === "settings") {
    setTab("live");
    $("#sec-settings")?.scrollIntoView({ block: "start" });
  }
  if (a.type === "tab") setTab(a.tab);
}
function hover(model, pos) {
  const d = [...S.docs.values()].find((x) => x.model === model);
  if (!d?.analysis) return null;
  const off = model.getOffsetAt(pos);
  const hit = effectsByPlace(d.analysis).find((x) => off >= x.e.range[0] && off <= x.e.range[1]);
  if (!hit) return null;
  const e = hit.e;
  const w = S.live.wiring[hit.service];
  const seen =
    e.wiring && w
      ? Object.entries(w).some(
          ([k, v]) =>
            Array.isArray(v) &&
            v.includes(e.wiring.slice(k.length + 1)) &&
            e.wiring.startsWith(k + ":"),
        )
      : null;
  const lines = [
    `**${e.label}**${e.dynamic ? ` — target computed at run time: \`${e.dynamic}\`` : ""}`,
  ];
  if (e.args) lines.push("```ts\n" + e.args + "\n```");
  for (const h of hit.handlers) {
    const full = h.effects.find((x) => x.range[0] === e.range[0]) || e;
    lines.push(
      `from **${h.label}**${full.via.length ? ` via ${full.via.join(" → ")}` : ""}${full.when.length ? `  \nonly if \`${condText(full.when)}\`` : ""}`,
    );
  }
  if (seen !== null)
    lines.push(seen ? "✓ seen while running ($wiring)" : "not seen while running yet");
  const s = model.getPositionAt(e.range[0]),
    t = model.getPositionAt(e.range[1]);
  return {
    range: new S.monaco.Range(s.lineNumber, s.column, t.lineNumber, t.column),
    contents: lines.map((value) => ({ value })),
  };
}

// ------------------------------------------------------------------ saving
$("#btn-save").addEventListener("click", () => save(false));
async function save(force) {
  const d = S.doc;
  if (!d || (!d.dirty && !force)) return;
  const text = d.model.getValue();
  $("#save-state").textContent = "checking…";
  const t0 = performance.now();
  const r = await api("PUT", "file", { path: d.path, text, baseHash: d.hash, force });
  $("#save-state").textContent = "";
  if (r.status === 409) {
    banner(
      "warn",
      `${d.path} changed on disk since you opened it (another tab, editor or agent).`,
      el(
        "button",
        {
          onclick: () => {
            d.model.setValue(r.body.text ?? "");
            d.hash = r.body.hash;
            d.savedText = r.body.text ?? "";
            d.dirty = false;
            renderTabbar();
            banner(null);
          },
        },
        "Load theirs (drop mine)",
      ),
      el(
        "button",
        {
          onclick: () => {
            d.hash = r.body.hash;
            save(true);
          },
        },
        "Keep mine (overwrite)",
      ),
    );
    return;
  }
  if (r.status === 422) {
    d.check = r.body.check || null;
    annotate();
    const n = (r.body.check?.diagnostics || []).filter((x) => x.severity === "error").length;
    banner(
      "err",
      `Not saved: ${r.body.error}.${n ? " The errors are marked in the code." : ""}`,
      el("button", { onclick: () => save(true) }, "Save anyway"),
    );
    return;
  }
  if (!r.ok) {
    banner("err", `Not saved: ${r.body.error || r.status}`);
    return;
  }
  d.hash = r.body.hash;
  d.savedText = text;
  d.dirty = d.model.getValue() !== text;
  d.check = r.body.check || null;
  if (r.body.model) d.analysis = r.body.model;
  d.reload = r.body.reload && !r.body.reload.pending ? r.body.reload : null;
  renderTabbar();
  annotate();
  const tc = r.body.check?.tool ? `typechecked in ${r.body.check.ms} ms` : "";
  if (r.body.reload?.pending) {
    d.waitReload = performance.now();
    banner("info", `Saved (${tc}) · reloading…`);
  } else if (r.body.reload) reloadBanner(r.body.reload, performance.now() - t0, tc);
  else banner("ok", `Saved${tc ? ` (${tc})` : ""}.`);
  loadLibs();
}
function reloadBanner(r, ms, tc = "") {
  if (r.ok)
    banner(
      "ok",
      `Saved and running ✓ ${r.id ?? ""}${r.ms != null ? ` (started in ${r.ms} ms${ms ? `, ${Math.round(ms)} ms after Ctrl+S` : ""})` : ""}${tc ? ` · ${tc}` : ""}`,
    );
  else
    banner(
      "err",
      "Saved, but it did not start: the previous version keeps running.",
      el("pre", {}, short(r.error || "", 2000)),
    );
}

function banner(kind, text, ...extra) {
  const b = $("#banner");
  if (!kind) {
    b.hidden = true;
    b.textContent = "";
    return;
  }
  b.hidden = false;
  b.className = kind;
  b.textContent = "";
  b.append(
    el("span", {}, text),
    ...extra,
    el("span", { class: "grow" }),
    el("button", { onclick: () => banner(null) }, "×"),
  );
}

// ------------------------------------------------------------------ live data (SSE)
function connectLive() {
  const es = new EventSource("api/live");
  const conn = $("#conn");
  es.onopen = () => {
    conn.className = "dot online";
    conn.title = "live";
  };
  es.onerror = () => {
    conn.className = "dot error";
    conn.title = "reconnecting…";
  };
  es.addEventListener("hello", (m) => {
    const x = JSON.parse(m.data);
    for (const k of Object.keys(S.live)) S.live[k] = x[k] || {};
    S.events = x.events || [];
    S.logs = x.logs || [];
    for (const e of S.events) S.lastSeen.set(`in:${e.id}/event/${e.event}`, e.at);
    renderPanelSoon();
    lensEmitter?.fire();
    if (S.info) refreshSoon();
  });
  for (const k of ["state", "store", "status", "health", "wiring", "meta"])
    es.addEventListener(k, (m) => {
      const { id, value, at } = JSON.parse(m.data);
      const old = S.live[k][id];
      if (value === null || value === "") delete S.live[k][id];
      else S.live[k][id] = value;
      if (k === "state") {
        S.lastSeen.set(`in:${id}/state`, at);
        if (old && value && typeof value === "object") {
          const ch = Object.keys(value).filter(
            (f) => JSON.stringify(value[f]) !== JSON.stringify(old[f]),
          );
          if (ch.length)
            activity(id, {
              at,
              kind: "state",
              text: ch.map((f) => `${f}=${short(show(value[f]), 40)}`).join("  "),
            });
        }
        flash(id, old, value);
      }
      if (k === "status" || k === "health" || k === "meta") {
        refreshSoon();
      }
      if (id === S.sel || k === "store") renderPanelSoon();
      lensSoon();
    });
  es.addEventListener("event", (m) => {
    const e = JSON.parse(m.data);
    S.events.push(e);
    if (S.events.length > 300) S.events.shift();
    S.lastSeen.set(`in:${e.id}/event/${e.event}`, e.at);
    activity(e.id, {
      at: e.at,
      kind: "event",
      text: `⚡ ${e.event} ${e.payload && Object.keys(e.payload).length ? short(JSON.stringify(e.payload), 80) : ""}`,
    });
    if (e.id === S.sel) renderPanelSoon();
    lensSoon();
  });
  es.addEventListener("log", (m) => {
    const e = JSON.parse(m.data);
    S.logs.push(e);
    if (S.logs.length > 1000) S.logs.shift();
    if (S.tab === "logs") renderLogsSoon();
    if (e.scope === S.sel) renderPanelSoon();
  });
  es.addEventListener("reload", (m) => {
    const r = JSON.parse(m.data);
    const d = [...S.docs.values()].find(
      (x) =>
        r.file &&
        (x.path === r.file || x.path.endsWith("/" + r.file) || x.path.split("/").pop() === r.file),
    );
    if (d) {
      d.reload = r.ok ? null : r;
      if (d === S.doc) {
        annotate();
        if (d.waitReload || !r.ok)
          reloadBanner(r, d.waitReload ? performance.now() - d.waitReload : 0);
        d.waitReload = null;
      }
    }
    if (r.restart) banner("info", `A helper (${r.file}) changed: the runtime restarts…`);
    refreshSoon();
    loadLibs();
  });
  es.addEventListener("file", async (m) => {
    const f = JSON.parse(m.data);
    const d = S.docs.get(f.path);
    if (d && !f.deleted && f.hash !== d.hash) {
      if (!d.dirty) {
        const cur = S.doc === d;
        await openFile(f.path, { reload: true });
        if (!cur && S.doc?.path === f.path) {
        }
      } else if (S.doc === d)
        banner(
          "warn",
          `${d.path} was changed elsewhere (${f.by}). Saving now will ask what to keep.`,
        );
    }
    refreshSoon();
  });
}
const lensSoon = throttle(() => lensEmitter?.fire(), 1000);
const renderPanelSoon = throttle(() => renderPanel(), 250);
const renderLogsSoon = throttle(() => renderLogs(), 300);
function activity(id, e) {
  const a = S.activity.get(id) || [];
  a.push(e);
  if (a.length > 100) a.shift();
  S.activity.set(id, a);
}
function flash(id, old, value) {
  if (id !== S.sel || !old) return;
  setTimeout(() => {
    for (const k of Object.keys(value || {}))
      if (JSON.stringify(value[k]) !== JSON.stringify(old[k]))
        document.querySelector(`#sec-state .v[data-k="${CSS.escape(k)}"]`)?.classList.add("flash");
  }, 300);
}

// ------------------------------------------------------------------ right panel
for (const b of document.querySelectorAll("#tabs button"))
  b.addEventListener("click", () => setTab(b.dataset.tab));
function setTab(t) {
  S.tab = t;
  for (const b of document.querySelectorAll("#tabs button"))
    b.classList.toggle("on", b.dataset.tab === t);
  for (const p of ["live", "graph", "logs"]) $(`#pane-${p}`).hidden = p !== t;
  $("#layout").classList.toggle("wide", t === "graph"); // the map needs room to be read
  if (t === "graph") renderGraph();
  if (t === "logs") renderLogs();
  if (t === "live") renderPanel();
}

function renderPanel() {
  if (S.tab !== "live") return;
  const p = $("#pane-live");
  // keep open forms and what is being typed
  if (p.contains(document.activeElement) && document.activeElement.matches("input,select,textarea"))
    return;
  const open = new Set([...p.querySelectorAll("details[open]")].map((d) => d.dataset.cmd));
  const scroll = p.scrollTop;
  p.textContent = "";
  const id = S.sel;
  if (!id) {
    p.append(el("div", { class: "empty" }, "Pick a service on the left."));
    return;
  }
  const svc = S.info?.services.find((s) => s.id === id) || { id };
  const meta = S.live.meta[id];
  const st = S.live.status[id] ?? svc.status;
  const health = S.live.health[id] ?? svc.health;
  p.append(
    el(
      "div",
      { class: "sec" },
      el(
        "div",
        { class: "head" },
        el("span", { class: `dot ${statusClass(st)}` }),
        el("span", { class: "title" }, meta?.title || svc.title || id),
        el("span", { class: "muted" }, id),
      ),
      el(
        "div",
        { class: "muted" },
        `${st || "?"}${meta?.runtime ? ` · runtime ${meta.runtime}` : ""}${svc.file ? ` · ${svc.file}` : svc.parent ? ` · provided by ${svc.parent}` : ""}`,
      ),
      meta?.doc ? el("div", {}, meta.doc) : null,
      health?.errors
        ? el(
            "div",
            { class: "error" },
            `${health.errors} error(s) in ${health.turns} turns; last: ${health.lastError?.where}: ${health.lastError?.message} (${ago(Date.parse(health.lastError?.at))})`,
          )
        : null,
      // declared watchdogs: what each watches, how it is now, how often it had to recover
      ...Object.entries(meta?.watchdogs || {}).map(([name, w]) => {
        const h = health?.watchdogs?.[name] || {};
        const last = h.lastRestart
          ? `; recovered ${h.restarts}×, last ${ago(h.lastRestart)}: ${h.lastReason}`
          : "";
        return el(
          "div",
          { class: h.problem ? "error" : "muted", title: w.doc || "" },
          `watchdog ${name}: ${h.problem ? `${h.problem}${h.failures ? ` (${h.failures}/${w.failures})` : ""}` : "ok"}${last}`,
        );
      }),
      S.live.meta.trace?.commands?.why
        ? el(
            "div",
            { class: "row" },
            el("button", { onclick: why }, "Why is it like this?"),
            el("span", { id: "why" }),
          )
        : null,
    ),
  );
  // state
  const state = S.live.state[id];
  const sec = el("div", { class: "sec", id: "sec-state" }, el("h4", {}, "State"));
  if (state && typeof state === "object")
    sec.append(
      el(
        "div",
        { class: "kv" },
        Object.entries(state).flatMap(([k, v]) => [
          el("span", { class: "k" }, k),
          el("span", { class: "v", "data-k": k }, short(show(v), 400)),
        ]),
      ),
    );
  else sec.append(el("div", { class: "muted" }, "no state published"));
  p.append(sec);
  declaredSettings(p, id, meta);
  settingsSection(p, id, meta);
  timersSection(p, id);
  // commands
  const cmds = Object.entries(meta?.commands || {});
  if (cmds.length) {
    const s = el("div", { class: "sec" }, el("h4", {}, "Commands"));
    for (const [name, c] of cmds) s.append(commandForm(id, name, c, open.has(name)));
    p.append(s);
  }
  // activity: state changes, events, its log lines
  const acts = [
    ...(S.activity.get(id) || []),
    ...S.logs.filter((l) => l.scope === id).map((l) => ({ at: l.at, kind: l.level, text: l.text })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 60);
  p.append(
    el(
      "div",
      { class: "sec" },
      el("h4", {}, "Activity"),
      acts.length
        ? el(
            "div",
            { class: "feed" },
            acts.map((a) => logRow(a)),
          )
        : el(
            "div",
            { class: "muted" },
            "nothing yet (since the page opened, plus recent log lines)",
          ),
    ),
  );
  p.scrollTop = scroll;
}
function logRow(a) {
  const line = S.doc && errorLine(a.text, S.doc.path);
  return el(
    "div",
    {
      class: `e ${a.kind}${line ? " link" : ""}`,
      onclick: line
        ? () => {
            S.editor.revealLineInCenter(line);
            S.editor.setPosition({ lineNumber: line, column: 1 });
          }
        : null,
    },
    el("span", { class: "when" }, clock(a.at)),
    el("span", { class: "what" }, short(a.text, 600)),
  );
}
async function why() {
  const r = await api("POST", "why", { service: S.sel });
  const out = $("#why");
  out.textContent = "";
  const v = r.body.value;
  out.append(
    el(
      "pre",
      { class: `result ${r.body.ok ? "ok" : "err"}` },
      r.body.ok
        ? Array.isArray(v) && v.length
          ? v.join("\n← ")
          : "no record of what caused it"
        : r.body.error,
    ),
  );
}

// settings declared by the service ($meta.settings): the house's configuration, set here (or in
// the chat, or with ctl); kept in its $store.$settings; a change restarts the service
function declaredSettings(p, id, meta) {
  const specs = meta?.settings;
  if (!specs || !Object.keys(specs).length || !meta?.commands?.settings) return;
  const set = S.live.store[id]?.$settings || {};
  const s = el(
    "div",
    { class: "sec", id: "sec-config" },
    el(
      "h4",
      {},
      "Settings",
      el("span", { class: "grow" }),
      el("span", { class: "tag" }, "a change restarts it"),
    ),
  );
  const grid = el("div", { class: "setting" });
  const inputs = {};
  for (const [k, spec] of Object.entries(specs)) {
    const has = Object.hasOwn(set, k),
      value = has ? set[k] : (spec.default ?? null);
    const input = ["number", "string", "boolean", "enum"].includes(spec.type)
      ? argInput(spec, value)
      : argInput({ ...spec, type: "any" }, value);
    inputs[k] = { input, spec };
    const reset = has
      ? el(
          "button",
          {
            title: `back to the default (${show(spec.default ?? null)})`,
            onclick: () => apply({ [k]: null }),
          },
          "↺",
        )
      : el("span", { class: "muted" }, "default");
    grid.append(el("span", { class: "k", title: spec.doc || "" }, k), input, reset);
    if (spec.doc)
      grid.append(el("span"), el("span", { class: "muted note" }, spec.doc), el("span"));
  }
  const res = el("pre", { class: "result" });
  async function apply(values) {
    const r = await api("POST", "settings", { service: id, values });
    res.className = `result ${r.body.ok ? "ok" : "err"}`;
    res.textContent = r.body.ok ? `✓ ${JSON.stringify(r.body.value)}` : r.body.error;
  }
  s.append(
    grid,
    el(
      "div",
      { class: "row" },
      el(
        "button",
        {
          class: "primary",
          onclick: () => {
            const values = {};
            for (const [k, { input, spec }] of Object.entries(inputs)) {
              let v;
              try {
                v = readArg(
                  input,
                  spec.type === "object" || spec.type === "array" ? { ...spec, type: "any" } : spec,
                );
              } catch {
                res.className = "result err";
                res.textContent = `${k}: not valid JSON`;
                return;
              }
              const cur = Object.hasOwn(set, k) ? set[k] : (spec.default ?? null);
              if (v !== undefined && JSON.stringify(v) !== JSON.stringify(cur)) values[k] = v;
            }
            if (!Object.keys(values).length) {
              res.className = "result";
              res.textContent = "nothing changed";
              return;
            }
            apply(values);
          },
        },
        "Save settings",
      ),
      res,
    ),
  );
  p.append(s);
}

// the store as it runs ($store) next to the code's defaults; changed through the service's config
function settingsSection(p, id, meta) {
  const store = S.live.store[id];
  const a = S.doc?.analysis?.id === id ? S.doc.analysis : null;
  const fields = [...new Set([...Object.keys(a?.store || {}), ...Object.keys(store || {})])].filter(
    (k) => k !== "$timers" && k !== "$settings",
  );
  if (!fields.length) return;
  const cfg = meta?.commands?.config;
  const s = el(
    "div",
    { class: "sec", id: "sec-settings" },
    el(
      "h4",
      {},
      "Store (via config)",
      el("span", { class: "grow" }),
      cfg
        ? el("span", { class: "tag" }, "live via config")
        : el("span", { class: "tag" }, "no config command"),
    ),
  );
  const grid = el("div", { class: "setting" });
  const inputs = {};
  for (const k of fields) {
    const live = store?.[k],
      def = a?.store?.[k];
    const spec = cfg?.args?.[k];
    let input = null;
    if (spec && ["number", "string", "boolean", "enum"].includes(spec.type)) {
      input = argInput(spec, live);
      inputs[k] = { input, spec };
    }
    grid.append(
      el("span", { class: "k" }, k),
      input || el("span", { class: "muted" }, short(show(live), 80)),
      def
        ? el(
            "span",
            { class: "muted", title: def.editable ? "default in the code" : def.why },
            `code: ${short(show(def.value), 30)}`,
          )
        : el("span"),
    );
  }
  s.append(grid);
  if (Object.keys(inputs).length) {
    const res = el("pre", { class: "result" });
    s.append(
      el(
        "div",
        { class: "row" },
        el(
          "button",
          {
            class: "primary",
            onclick: async () => {
              const values = {};
              for (const [k, { input, spec }] of Object.entries(inputs)) {
                const v = readArg(input, spec);
                if (v !== undefined && JSON.stringify(v) !== JSON.stringify(store?.[k]))
                  values[k] = v;
              }
              if (!Object.keys(values).length) {
                res.textContent = "nothing changed";
                return;
              }
              const r = await api("POST", "settings", { service: id, values });
              res.className = `result ${r.body.ok ? "ok" : "err"}`;
              res.textContent = r.body.ok ? `✓ ${JSON.stringify(r.body.value)}` : r.body.error;
            },
          },
          "Apply now",
        ),
        res,
      ),
    );
  }
  s.append(
    el(
      "div",
      { class: "note muted" },
      "The running value is the retained $store; the code's default only counts for a fresh install.",
    ),
  );
  p.append(s);
}
function timersSection(p, id) {
  const t = S.live.store[id]?.$timers;
  if (!t || !Object.keys(t).length) return;
  p.append(
    el(
      "div",
      { class: "sec" },
      el("h4", {}, "Pending timers"),
      el(
        "div",
        { class: "kv" },
        Object.entries(t).flatMap(([k, v]) => [
          el("span", { class: "k" }, k.startsWith("@") ? `⏰ ${k.slice(1)}` : `⏱ ${k}`),
          el(
            "span",
            { class: "v" },
            `${clock(v.at)} (${until(v.at)})${v.tries ? ` · retry ${v.tries}` : ""}`,
          ),
        ]),
      ),
    ),
  );
}

// a command's form, from the argument specs in $meta
function argInput(spec, value) {
  if (spec.type === "enum")
    return el(
      "select",
      {},
      el("option", { value: "" }, spec.required ? "—" : "(none)"),
      (spec.values || []).map((v) =>
        el(
          "option",
          { value: JSON.stringify(v), selected: JSON.stringify(v) === JSON.stringify(value) },
          String(v),
        ),
      ),
      spec.nullable ? el("option", { value: "null" }, "null") : null,
    );
  if (spec.type === "boolean")
    return el(
      "select",
      {},
      el("option", { value: "" }, "—"),
      el("option", { value: "true", selected: value === true }, "true"),
      el("option", { value: "false", selected: value === false }, "false"),
      spec.nullable ? el("option", { value: "null", selected: value === null }, "null") : null,
    );
  if (spec.type === "number")
    return el("input", {
      type: "number",
      step: "any",
      min: spec.min,
      max: spec.max,
      value: typeof value === "number" ? value : null,
      placeholder: [spec.min, spec.max].some((x) => x != null)
        ? `${spec.min ?? ""}..${spec.max ?? ""}${spec.unit ? " " + spec.unit : ""}`
        : spec.unit || "",
    });
  if (spec.type === "string")
    return el("input", {
      type: "text",
      value: typeof value === "string" ? value : null,
      placeholder: spec.doc || "",
    });
  return el(
    "textarea",
    { rows: 2, placeholder: `${spec.type || "any"} (JSON)` },
    value !== undefined ? JSON.stringify(value) : "",
  );
}
function readArg(input, spec) {
  const v = input.value;
  if (v === "") return undefined;
  if (input.tagName === "SELECT" || spec.type === "boolean") return JSON.parse(v);
  if (spec.type === "number") return Number(v);
  if (spec.type === "string") return v;
  return JSON.parse(v);
}
function commandForm(id, name, c, open) {
  const det = el("details", { class: "cmd", "data-cmd": name, open });
  det.append(
    el(
      "summary",
      {},
      el("b", {}, name),
      c.access === "owner" ? el("span", { class: "tag" }, "owner") : null,
      el("span", { class: "doc" }, c.doc || ""),
    ),
  );
  const form = el("form", {});
  const inputs = {};
  for (const [k, spec] of Object.entries(c.args || {})) {
    if (k === "*") {
      const t = el("textarea", { rows: 2, placeholder: "more arguments (JSON object)" });
      inputs["*"] = { input: t, spec: { type: "object" } };
      form.append(el("label", { class: "muted" }, "…"), t);
      continue;
    }
    const input = argInput(spec);
    inputs[k] = { input, spec };
    form.append(el("label", { title: spec.doc || "" }, `${k}${spec.required ? " *" : ""}`), input);
  }
  const res = el("pre", { class: "result full" });
  form.append(
    el(
      "div",
      { class: "row full" },
      el("button", { class: "primary", type: "submit" }, `Run ${name}`),
    ),
    res,
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const args = {};
    try {
      for (const [k, { input, spec }] of Object.entries(inputs)) {
        const v = readArg(input, spec);
        if (k === "*") Object.assign(args, v || {});
        else if (v !== undefined) args[k] = v;
      }
    } catch (e) {
      res.className = "result full err";
      res.textContent = `not JSON: ${e.message}`;
      return;
    }
    res.className = "result full";
    res.textContent = "…";
    const r = await api("POST", "call", { service: id, command: name, args });
    res.className = `result full ${r.body.ok ? "ok" : "err"}`;
    res.textContent = r.body.ok
      ? `✓ ${r.body.ms} ms\n${JSON.stringify(r.body.value, null, 2)}`
      : `✖ ${r.body.error}`;
  });
  det.append(form);
  return det;
}

// the map
function renderGraph() {
  const p = $("#pane-graph");
  p.textContent = "";
  const bar = el(
    "div",
    { class: "bar" },
    el(
      "label",
      {},
      el("input", {
        type: "checkbox",
        checked: S.graphAll,
        onchange: (e) => {
          S.graphAll = e.target.checked;
          renderGraph();
        },
      }),
      " whole house",
    ),
    el("span", { class: "grow" }),
    el(
      "span",
      { class: "legend muted" },
      el("span", {}, "— seen"),
      el("span", {}, "- - code only"),
      el("span", { style: "color:var(--ok)" }, "— seen, dynamic in code"),
      el("span", { style: "color:var(--dyn)" }, "— dynamic"),
    ),
  );
  const box = el("div", { style: "flex:1;min-height:0" });
  p.append(bar, box);
  if (S.info)
    drawGraph(box, S.info, { focus: S.sel, all: S.graphAll || !S.sel, onPick: (id) => select(id) });
}

// the log
function renderLogs() {
  const p = $("#pane-logs");
  const keep = document.activeElement?.id === "log-q";
  p.textContent = "";
  const q = el("input", {
    id: "log-q",
    type: "search",
    placeholder: "filter",
    value: S.logFilter,
    oninput: (e) => {
      S.logFilter = e.target.value;
      renderLogsSoon();
    },
  });
  p.append(
    el(
      "div",
      { class: "bar" },
      q,
      el(
        "label",
        {},
        el("input", {
          type: "checkbox",
          checked: S.logOnlySel,
          onchange: (e) => {
            S.logOnlySel = e.target.checked;
            renderLogs();
          },
        }),
        ` only ${S.sel || "—"}`,
      ),
    ),
  );
  const f = S.logFilter.toLowerCase();
  const rows = S.logs
    .filter(
      (l) =>
        (!S.logOnlySel ||
          !S.sel ||
          l.scope === S.sel ||
          (l.scope === "host" && l.text.includes(S.sel))) &&
        (!f || `${l.scope} ${l.text}`.toLowerCase().includes(f)),
    )
    .slice(-400)
    .reverse();
  p.append(
    el(
      "div",
      { class: "feed" },
      rows.length
        ? rows.map((l) => logRow({ at: l.at, kind: l.level, text: `[${l.scope}] ${l.text}` }))
        : el("div", { class: "muted" }, "no log lines"),
    ),
  );
  if (keep) {
    q.focus();
    q.setSelectionRange(q.value.length, q.value.length);
  }
}

// ------------------------------------------------------------------ new service
function fillDatalists() {
  const svcs = S.info.services;
  $("#dl-services").replaceChildren(...svcs.map((s) => el("option", { value: s.id })));
  const metas = Object.values(S.live.meta);
  $("#dl-events").replaceChildren(
    ...metas.flatMap((m) =>
      Object.keys(m.events || {}).map((e) => el("option", { value: `${m.id}/${e}` })),
    ),
  );
  $("#dl-commands").replaceChildren(
    ...metas.flatMap((m) =>
      Object.keys(m.commands || {}).map((c) => el("option", { value: `${m.id}.${c}` })),
    ),
  );
}
const dlg = $("#dlg-new"),
  form = $("#form-new");
$("#btn-new").addEventListener("click", () => {
  $("#new-error").textContent = "";
  dlg.showModal();
});
form.addEventListener("change", () => {
  $("#rule").disabled = form.template.value !== "rule";
});
form.addEventListener("submit", async (ev) => {
  if (ev.submitter?.value !== "ok") return;
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(form));
  const j = (s, def) => {
    if (!s) return def;
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  const action = (call, args) => {
    const i = call.lastIndexOf(".");
    return { call: call.slice(0, i), command: call.slice(i + 1), args: j(args, {}) };
  };
  const body = { id: f.id, title: f.title || f.id, template: f.template };
  if (f.template === "rule") {
    const when =
      f.whenKind === "event"
        ? { event: f.whenA }
        : f.whenKind === "state"
          ? { state: f.whenA, field: f.whenB, becomes: j(f.whenC, true) }
          : f.whenKind === "mqtt"
            ? { mqtt: f.whenA }
            : { everySeconds: Number(f.whenA) || 60 };
    const then = [
      ...(f.thenCall ? [action(f.thenCall, f.thenArgs)] : []),
      ...(f.notify ? [{ notify: f.notify }] : []),
    ];
    if (!then.length) {
      $("#new-error").textContent = "a rule needs something to do (then)";
      return;
    }
    body.rule = {
      when,
      then,
      ...(f.onlyService
        ? { only: [{ service: f.onlyService, field: f.onlyField, is: j(f.onlyIs, true) }] }
        : {}),
      ...(f.afterSeconds && f.afterCall
        ? // biome-ignore lint/suspicious/noThenProperty: the rule's "then" actions, not a promise
          { after: { seconds: Number(f.afterSeconds), then: [action(f.afterCall, f.afterArgs)] } }
        : {}),
    };
  }
  let r = await api("POST", "new", body);
  if (
    r.status === 422 &&
    confirm(`${r.body.error}\n\nCreate it anyway (you can fix it in the editor)?`)
  )
    r = await api("POST", "new", { ...body, force: true });
  if (!r.ok) {
    $("#new-error").textContent = r.body.error || String(r.status);
    return;
  }
  dlg.close();
  await refreshServices();
  await openFile(r.body.path);
  S.sel = f.id;
  renderList();
  renderPanel();
  if (r.body.reload) reloadBanner(r.body.reload, 0);
});
