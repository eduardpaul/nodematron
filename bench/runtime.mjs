// Same benchmark on Node, Bun and Deno:
//   idle   RSS of an empty process
//   vm     the 29 function nodes as Node-RED runs them (node:vm context per node)
//   plain  the 29 function nodes as plain async functions (no vm), one scope each
//   mqtt   mqtt.js connected to the dev broker (npm run broker): 20 000 messages to itself, QoS 0 and 1
// Messages arrive as JSON strings (as from MQTT), so parsing is counted.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const gc = () => {
  if (globalThis.Bun) Bun.gc(true);
  else if (globalThis.gc) {
    gc_();
    gc_();
  }
};
const gc_ = globalThis.gc;
const rss = () => {
  gc();
  return process.memoryUsage().rss / 1048576;
};
const mode = process.argv[2];
const rt = globalThis.Bun
  ? `bun ${Bun.version}`
  : globalThis.Deno
    ? `deno ${Deno.version.deno}`
    : `node ${process.versions.node}`;
const out = (s) => console.log(`${rt.padEnd(12)} ${mode.padEnd(6)} ${s}`);

const store = () => {
  const m = {};
  return {
    get: (k) => m[k],
    set: (k, v) => {
      m[k] = v;
    },
    keys: () => Object.keys(m),
  };
};
const nodeApi = (n) => ({
  id: n.id,
  name: n.name,
  send() {},
  done() {},
  log() {},
  warn() {},
  error() {},
  status() {},
  on() {},
});

function vmNode(n) {
  const sandbox = {
    console,
    Buffer,
    Date,
    RED: {},
    node: nodeApi(n),
    context: store(),
    flow: store(),
    global: store(),
    env: { get: (k) => process.env[k] },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    __send__() {},
    __done__() {},
  };
  const ctx = vm.createContext(sandbox);
  const script = new vm.Script(
    `(async function(msg, __send__, __done__) {\n${n.code}\n})(msg, __send__, __done__);`,
  );
  return async (raw) => {
    ctx.msg = JSON.parse(raw);
    return script.runInContext(ctx);
  };
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
function plainNode(n) {
  const f = new AsyncFunction("msg", "node", "context", "flow", "global", "env", n.code);
  const node = nodeApi(n),
    c = store(),
    fl = store(),
    g = store(),
    env = { get: (k) => process.env[k] };
  return (raw) => f(JSON.parse(raw), node, c, fl, g, env);
}

async function functionNodes(make) {
  const nodes = JSON.parse(readFileSync("testdata/function-nodes.json", "utf8"));
  const devices = readFileSync("testdata/bridge-devices.json", "utf8");
  const base = rss();
  const fns = nodes.map(make);
  for (const f of fns) {
    try {
      await f('{"topic":"__warmup__","payload":null}');
    } catch {}
  }
  const loaded = rss();
  const bat = make(nodes.find((n) => n.name === "baterías"));
  const time = async (msg, n) => {
    for (let i = 0; i < 50; i++) await bat(msg);
    const t = performance.now();
    for (let i = 0; i < n; i++) await bat(msg);
    return (((performance.now() - t) * 1000) / n).toFixed(1);
  };
  const big = await time(`{"topic":"zigbee2mqtt/bridge/devices","payload":${devices}}`, 200);
  const dev = await time('{"topic":"zigbee2mqtt/kitchen-smoke","payload":{"battery":12}}', 2000);
  const tick = await time('{"topic":"tick","payload":""}', 2000);
  out(
    `RSS ${loaded.toFixed(1)} MB (29 nodes +${(loaded - base).toFixed(1)})  tick ${tick} µs  device ${dev} µs  27KB ${big} µs`,
  );
}

async function mqttBench() {
  const base = rss();
  const { default: mqtt } = await import("mqtt");
  const imported = rss();
  const c = await mqtt.connectAsync("mqtt://127.0.0.1:18830", { protocolVersion: 5 });
  const connected = rss();
  // Throughput: 20 000 QoS 0 messages to itself, plain publish (no promises).
  {
    const topic = `bench/q0/${Math.random()}`,
      N = 20000;
    let got = 0,
      done;
    const all = new Promise((r) => (done = r));
    const h = (t, p) => {
      if (t === topic) {
        JSON.parse(p.toString());
        if (++got === N) done();
      }
    };
    c.on("message", h);
    await c.subscribeAsync(topic, { qos: 0 });
    const t = performance.now();
    for (let i = 0; i < N; i++) c.publish(topic, JSON.stringify({ i, battery: 12, state: "ON" }));
    await Promise.race([all, new Promise((r) => setTimeout(r, 30000))]);
    out(
      `QoS 0: ${got}/${N} in ${((performance.now() - t) / 1000).toFixed(2)} s = ${Math.round(got / ((performance.now() - t) / 1000))} msg/s`,
    );
    c.off("message", h);
  }
  // Latency: 500 QoS 1 messages one after the other, publish -> received back.
  {
    const topic = `bench/q1/${Math.random()}`;
    let resolve;
    const h = (t) => {
      if (t === topic) resolve();
    };
    c.on("message", h);
    await c.subscribeAsync(topic, { qos: 1 });
    const t = performance.now();
    for (let i = 0; i < 500; i++) {
      const back = new Promise((r) => (resolve = r));
      await c.publishAsync(topic, JSON.stringify({ i }), { qos: 1 });
      await back;
    }
    out(
      `QoS 1: ${(((performance.now() - t) / 500) * 1000).toFixed(0)} µs per round trip (publish, ack, delivery)`,
    );
    c.off("message", h);
  }
  out(
    `RSS idle ${base.toFixed(1)} MB, mqtt.js imported ${imported.toFixed(1)}, connected ${connected.toFixed(1)}, after the runs ${rss().toFixed(1)} MB`,
  );
  await c.endAsync();
}

if (mode === "idle") out(`RSS ${rss().toFixed(1)} MB`);
else if (mode === "vm") await functionNodes(vmNode);
else if (mode === "plain") await functionNodes(plainNode);
else if (mode === "mqtt") await mqttBench();
