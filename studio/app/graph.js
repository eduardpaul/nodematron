// The house as a graph: services and wires, from the code (static) merged with what each
// service was seen doing ($wiring). Solid: observed. Dashed: in the code, not seen yet. Green:
// seen, not written as such in the code (a dynamic target resolved). Orange: dynamic.
// A small layered layout (sources left, sinks right), plain SVG, pan and zoom.
const NS = "http://www.w3.org/2000/svg";
const W = 168,
  H = 24,
  COL = 220,
  ROW = 34;

function svg(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const k of kids) if (k != null) e.append(k);
  return e;
}
const label = (id) => {
  if (id.startsWith("mqtt:")) return "MQTT " + id.slice(5);
  if (id.startsWith("http:")) return "HTTP " + id.slice(5);
  return id;
};
const clip = (s, n = 26) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Nodes and edges to draw, for the whole house or around one service. */
export function buildGraph(data, { focus = null, all = false } = {}) {
  const services = data.services || [];
  const ids = new Set(services.map((s) => s.id));
  const providers = (c) => services.filter((s) => (s.provides || []).includes(c)).map((s) => s.id);
  const tpl = (data.templates || []).map((t) => ({ ...t, rx: new RegExp(t.re) }));
  let edges = [];
  for (const e of data.graph?.edges || []) {
    if (e.to === "notifier") {
      const ps = providers("notifier");
      for (const p of ps.length ? ps : ["notifier"]) edges.push({ ...e, to: p });
      continue;
    }
    edges.push(e);
  }
  // many MQTT topics under one prefix: one node
  const mq = new Map();
  for (const e of edges)
    for (const n of [e.from, e.to])
      if (n.startsWith("mqtt:")) {
        const k = n.split("/")[0];
        mq.set(k, (mq.get(k) || new Set()).add(n));
      }
  const group = (n) =>
    n.startsWith("mqtt:") && mq.get(n.split("/")[0]).size > 3 ? n.split("/")[0] + "/…" : n;
  edges = edges.map((e) => ({ ...e, from: group(e.from), to: group(e.to) }));
  // merge duplicates (keep the strongest state)
  const rank = { observed: 3, "observed-only": 2, static: 1 };
  const byKey = new Map();
  for (const e of edges) {
    const k = `${e.from}|${e.to}`;
    const o = byKey.get(k);
    if (!o) byKey.set(k, { ...e, hows: [e.how] });
    else {
      if (!o.hows.includes(e.how)) o.hows.push(e.how);
      if (rank[e.state] > rank[o.state]) o.state = e.state;
      o.dynamic ||= e.dynamic;
    }
  }
  edges = [...byKey.values()].filter((e) => e.from !== e.to);
  if (!all && focus) {
    const near = new Set([focus]);
    const t = tpl.find((x) => x.rx.test(focus));
    if (t) near.add(t.id);
    for (const e of edges) {
      if (near.has(e.from) || e.from === focus) near.add(e.to);
    }
    for (const e of edges) {
      if (e.to === focus || (t && e.to === t.id)) near.add(e.from);
    }
    edges = edges.filter(
      (e) =>
        (e.from === focus || e.to === focus || (t && (e.from === t.id || e.to === t.id))) &&
        near.has(e.from) &&
        near.has(e.to),
    );
  }
  const nodeIds = new Set();
  for (const e of edges) {
    nodeIds.add(e.from);
    nodeIds.add(e.to);
  }
  if (all)
    for (const s of services) if (!tpl.some((t) => t.rx.test(s.id)) && !s.parent) nodeIds.add(s.id);
  if (focus) nodeIds.add(focus);
  const count = (t) => services.filter((s) => t.rx.test(s.id)).length;
  const nodes = [...nodeIds].map((id) => {
    const t = tpl.find((x) => x.id === id);
    const svc = services.find((s) => s.id === id);
    const kind = id === "any (dynamic)" ? "dyn" : ids.has(id) ? "svc" : t ? "svc" : "ext";
    return {
      id,
      kind,
      label: t ? `${id} ×${count(t)}` : label(id),
      status: svc?.status,
      select: svc ? id : t ? null : null,
    };
  });
  return { nodes, edges };
}

function layout(nodes, edges) {
  const succ = new Map(nodes.map((n) => [n.id, []]));
  const pred = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    succ.get(e.from)?.push(e.to);
    pred.get(e.to)?.push(e.from);
  }
  // break cycles: depth-first, edges to a node on the stack are back edges
  const state = new Map(),
    back = new Set(),
    order = [];
  const dfs = (n) => {
    state.set(n, 1);
    for (const m of succ.get(n)) {
      if (state.get(m) === 1) back.add(`${n}|${m}`);
      else if (!state.get(m)) dfs(m);
    }
    state.set(n, 2);
    order.push(n);
  };
  const roots = nodes
    .filter((n) => !pred.get(n.id).length)
    .map((n) => n.id)
    .sort();
  for (const r of roots) if (!state.get(r)) dfs(r);
  for (const n of nodes.map((x) => x.id).sort()) if (!state.get(n)) dfs(n);
  const layer = new Map();
  for (const n of order.reverse()) {
    const ps = pred.get(n).filter((p) => !back.has(`${p}|${n}`));
    layer.set(n, ps.length ? Math.max(...ps.map((p) => (layer.get(p) ?? 0) + 1)) : 0);
  }
  const layers = [];
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0;
    (layers[l] ||= []).push(n.id);
  }
  for (const l of layers) l?.sort();
  // a few sweeps of barycentres to cut crossings
  const posOf = () => {
    const p = new Map();
    for (const l of layers)
      l?.forEach((n, i) => {
        p.set(n, i);
      });
    return p;
  };
  for (let it = 0; it < 4; it++) {
    const p = posOf();
    for (const l of layers) {
      if (!l) continue;
      const bc = (n) => {
        const ns = [...pred.get(n), ...succ.get(n)].map((x) => p.get(x)).filter((x) => x != null);
        return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : p.get(n);
      };
      l.sort((a, b) => bc(a) - bc(b));
    }
  }
  const maxRows = Math.max(1, ...layers.map((l) => l?.length || 0));
  const xy = new Map();
  layers.forEach((l, i) => {
    l?.forEach((n, j) => {
      xy.set(n, { x: 20 + i * COL, y: 20 + (j + (maxRows - l.length) / 2) * ROW });
    });
  });
  return {
    xy,
    back,
    width: 40 + Math.max(1, layers.length) * COL - (COL - W),
    height: 40 + maxRows * ROW,
  };
}

/** Draws into `el`; onPick(id) when a service is clicked. */
export function drawGraph(el, data, { focus, all, onPick }) {
  const { nodes, edges } = buildGraph(data, { focus, all });
  el.textContent = "";
  if (!nodes.length) {
    el.append(
      Object.assign(document.createElement("div"), {
        className: "empty",
        textContent: "No wires known for this service yet.",
      }),
    );
    return;
  }
  const { xy, back, width, height } = layout(nodes, edges);
  const root = svg("svg", { viewBox: `0 0 ${width} ${height}` });
  root.append(
    svg(
      "defs",
      {},
      svg(
        "marker",
        {
          id: "arr",
          viewBox: "0 0 10 10",
          refX: 9,
          refY: 5,
          markerWidth: 6,
          markerHeight: 6,
          orient: "auto-start-reverse",
        },
        svg("path", { d: "M0,0 L10,5 L0,10 z", fill: "#7d8590" }),
      ),
    ),
  );
  const gE = svg("g"),
    gN = svg("g");
  root.append(gE, gN);
  const showLabels = edges.length <= 40;
  for (const e of edges) {
    const a = xy.get(e.from),
      b = xy.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + W,
      y1 = a.y + H / 2,
      x2 = b.x,
      y2 = b.y + H / 2;
    const isBack = back.has(`${e.from}|${e.to}`) || x2 <= x1;
    const d = isBack
      ? `M${x1},${y1} C${x1 + 70},${y1 + 50} ${x2 - 70},${y2 + 50} ${x2},${y2}`
      : `M${x1},${y1} C${x1 + 50},${y1} ${x2 - 50},${y2} ${x2},${y2}`;
    const cls = `g-edge ${e.state}${e.dynamic || e.from === "any (dynamic)" || e.to === "any (dynamic)" ? " dyn" : ""}${focus && (e.from === focus || e.to === focus) ? " hl" : ""}`;
    const title = `${e.from} → ${e.to}: ${e.hows.join(", ")} (${e.state === "static" ? "in the code, not seen yet" : e.state === "observed" ? "in the code and seen" : "seen, not written as such in the code"})${e.dynamic ? `\ndynamic: ${e.dynamic}` : ""}`;
    gE.append(svg("path", { d, class: cls, "marker-end": "url(#arr)" }, svg("title", {}, title)));
    if (showLabels)
      gE.append(
        svg(
          "text",
          {
            x: (x1 + x2) / 2,
            y: (y1 + y2) / 2 - 3 + (isBack ? 38 : 0),
            class: "g-label",
            "text-anchor": "middle",
          },
          clip(e.hows.join(", "), 22),
        ),
      );
  }
  for (const n of nodes) {
    const p = xy.get(n.id);
    const g = svg("g", {
      class: `g-node ${n.kind}${n.id === focus ? " sel" : ""}`,
      transform: `translate(${p.x},${p.y})`,
    });
    g.append(svg("rect", { width: W, height: H, rx: 5 }), svg("title", {}, n.label));
    if (n.status)
      g.append(
        svg("circle", {
          cx: 10,
          cy: H / 2,
          r: 4,
          fill: n.status === "online" ? "#57c27a" : n.status === "error" ? "#e5604f" : "#777",
        }),
      );
    g.append(svg("text", { x: n.status ? 20 : 8, y: H / 2 + 1 }, clip(n.label)));
    if (n.select) g.addEventListener("click", () => onPick?.(n.select));
    gN.append(g);
  }
  // pan and zoom
  let vb = [0, 0, width, height],
    drag = null;
  const set = () => root.setAttribute("viewBox", vb.join(" "));
  root.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const k = ev.deltaY > 0 ? 1.15 : 1 / 1.15,
        r = root.getBoundingClientRect();
      const mx = vb[0] + ((ev.clientX - r.left) / r.width) * vb[2],
        my = vb[1] + ((ev.clientY - r.top) / r.height) * vb[3];
      vb = [mx - (mx - vb[0]) * k, my - (my - vb[1]) * k, vb[2] * k, vb[3] * k];
      set();
    },
    { passive: false },
  );
  root.addEventListener("mousedown", (ev) => {
    drag = { x: ev.clientX, y: ev.clientY, vb: vb.slice() };
  });
  window.addEventListener("mouseup", () => {
    drag = null;
  });
  root.addEventListener("mousemove", (ev) => {
    if (!drag) return;
    const r = root.getBoundingClientRect();
    vb[0] = drag.vb[0] - ((ev.clientX - drag.x) / r.width) * vb[2];
    vb[1] = drag.vb[1] - ((ev.clientY - drag.y) / r.height) * vb[3];
    set();
  });
  el.append(root);
}
