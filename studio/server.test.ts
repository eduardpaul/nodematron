// The studio's API, mounted on a harness runtime (in-memory broker, fake clock) with a temporary
// services directory: save with a base hash (409 when stale), parse + typecheck first (422), the
// saved file reloaded and running, commands and settings, live data, and who may do any of it.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { realTimers } from "../runtime/fake-clock.ts";
import { assert, type Harness, harness, test } from "../runtime/testing.ts";
import { type Mount, mountStudio } from "./server.ts";

const REPO = resolve(new URL("..", import.meta.url).pathname);
const FIX = join(REPO, "studio", "fixtures");

type Reply = { status: number; headers: Record<string, string>; text: string; body: any };
type Opts = { body?: any; headers?: Record<string, string>; until?: (text: string) => boolean };

/** One HTTP request through the mount, letting the fake clock and the broker move until it ends. */
async function request(
  t: Harness,
  mount: Mount,
  method: string,
  url: string,
  o: Opts = {},
): Promise<Reply> {
  const req: any = Object.assign(new EventEmitter(), {
    method,
    url,
    headers: {
      host: "127.0.0.1:8780",
      ...(method !== "GET" ? { "x-studio": "1" } : {}),
      ...(o.headers || {}),
    },
  });
  const chunks: Buffer[] = [];
  let status = 0,
    headers: Record<string, string> = {},
    ended = false;
  const res: any = new Writable({
    write(c, _e, cb) {
      chunks.push(Buffer.from(c));
      cb();
    },
  });
  res.writeHead = (s: number, h: Record<string, string> = {}) => {
    status = s;
    headers = h;
    res.headersSent = true;
    return res;
  };
  res.on("finish", () => {
    ended = true;
  });
  const raw = Buffer.from(o.body === undefined ? "" : JSON.stringify(o.body));
  const done = Promise.resolve(mount.handle(req, res, raw));
  const text = () => Buffer.concat(chunks).toString("utf8");
  for (let i = 0; i < 2000 && !ended && !o.until?.(text()); i++) {
    await t.settle();
    await new Promise((r) => realTimers.setTimeout(r, 5));
  }
  if (!ended && !o.until) throw new Error(`${method} ${url}: no answer`);
  if (o.until) req.emit("close");
  else await done;
  let body: any = null;
  try {
    body = JSON.parse(text());
  } catch {}
  return { status, headers, text: text(), body };
}

async function world(opts: { token?: string; httpHost?: string } = {}) {
  const t = await harness({ at: "2026-12-02T21:00:00+01:00" });
  const dir = join(REPO, ".run", `studio-api-test-${randomBytes(3).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "patterns.ts"), readFileSync(join(FIX, "patterns.ts"), "utf8"));
  await t.fake({ id: "sun", state: { dark: true } });
  const load = (f: string) => {
    let done = false,
      err: any;
    t.host.loadFile(join(dir, f)).then(
      () => {
        done = true;
      },
      (e) => {
        done = true;
        err = e;
      },
    );
    return (async () => {
      while (!done) {
        await t.settle();
        await new Promise((r) => realTimers.setTimeout(r, 2));
      }
      if (err) throw err;
    })();
  };
  await load("patterns.ts");
  const mount = await mountStudio({
    host: t.host,
    dir,
    prefix: "/studio",
    watch: false,
    token: opts.token ?? "",
    httpHost: opts.httpHost ?? "127.0.0.1",
  });
  const req = (method: string, url: string, o: Opts = {}) => request(t, mount, method, url, o);
  return {
    t,
    dir,
    mount,
    req,
    cleanup: async () => {
      await t.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the studio lists the services with their files, status and the graph of the house", async () => {
  const w = await world();
  try {
    // a built-in run by a one-line file, by the framework's package name: drawn from its code
    writeFileSync(
      join(w.dir, "trace.ts"),
      'export { default } from "nodematron/integrations/trace.ts";\n',
    );
    const r = await w.req("GET", "/studio/api/services");
    assert.equal(r.status, 200);
    const tr = r.body.files.find((f: any) => f.path === "trace.ts");
    assert.equal(tr.runs, "integrations/trace.ts");
    const p = r.body.services.find((s: any) => s.id === "patterns");
    assert.equal(p.file, "patterns.ts");
    assert.equal(p.status, "online");
    assert.ok(p.commands.includes("config"));
    assert.ok(
      r.body.services.some((s: any) => s.id === "sun" && !s.file),
      "running services without a file are listed too",
    );
    const e = r.body.graph.edges.find((x: any) => x.from === "sun" && x.to === "patterns");
    assert.ok(e, "sun → patterns (it watches the sun)");
    assert.equal(e.state, "observed", "and it was seen at run time ($wiring)");
    assert.ok(
      r.body.graph.edges.some((x: any) => x.to === "device/porch-light" && x.state === "static"),
      "a call not made yet: from the code only",
    );
    const page = await w.req("GET", "/studio/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"]!, /default-src 'self'/);
    assert.match(page.text, /vs\/loader\.js/);
    assert.equal((await w.req("GET", "/studio")).status, 302);
  } finally {
    await w.cleanup();
  }
});

test("saving: a stale base hash is a conflict, a type error is not saved, a good save runs at once", async () => {
  const w = await world();
  try {
    const f = await w.req("GET", "/studio/api/file?path=patterns.ts");
    assert.equal(f.status, 200);
    assert.equal(f.body.uri.endsWith("/patterns.ts"), true);
    assert.ok(f.body.model.handlers.some((h: any) => h.kind === "schedule"));
    const text = f.body.text as string;
    // someone else saved meanwhile
    const stale = await w.req("PUT", "/studio/api/file", {
      body: { path: "patterns.ts", text: text + "\n", baseHash: "0000" },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.hash, f.body.hash, "with what is on disk, to merge");
    // a type error: not written, diagnostics on the line
    const bad = text.replace(
      'const LAMP = "device/porch-light";',
      'const LAMP = "device/porch-light";\nconst n: number = "x";',
    );
    const r422 = await w.req("PUT", "/studio/api/file", {
      body: { path: "patterns.ts", text: bad, baseHash: f.body.hash },
    });
    if (r422.body.check?.skipped) return; // no TypeScript in node_modules
    assert.equal(r422.status, 422, JSON.stringify(r422.body).slice(0, 300));
    assert.ok(r422.body.check.diagnostics.some((d: any) => d.line === 6 && d.code === 2322));
    assert.equal(readFileSync(join(w.dir, "patterns.ts"), "utf8"), text, "nothing written");
    // a syntax error is refused before the typecheck
    const r2 = await w.req("PUT", "/studio/api/file", {
      body: {
        path: "patterns.ts",
        text: text.replace("setup(ctx) {", "setup(ctx) {{"),
        baseHash: f.body.hash,
      },
    });
    assert.equal(r2.status, 422);
    assert.match(r2.body.error, /does not parse/);
    // a good one: written, reloaded, running
    const good = text.replace('title: "Patterns"', 'title: "Patrones"');
    const ok = await w.req("PUT", "/studio/api/file", {
      body: { path: "patterns.ts", text: good, baseHash: f.body.hash },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 300));
    assert.equal(ok.body.reload.ok, true);
    assert.equal(ok.body.reload.id, "patterns");
    assert.equal(ok.body.model.title, "Patrones");
    assert.equal(w.t.instance("patterns").spec.title, "Patrones");
    assert.equal(readFileSync(join(w.dir, "patterns.ts"), "utf8"), good);
    assert.ok(ok.body.check.ms < 30000);
    // a structured edit: one literal in place, through the same checks
    const ed = await w.req("POST", "/studio/api/edit", {
      body: {
        path: "patterns.ts",
        baseHash: ok.body.hash,
        edit: { op: "setDefault", where: "state", field: "hits", value: 5 },
      },
    });
    assert.equal(ed.status, 200, JSON.stringify(ed.body).slice(0, 300));
    assert.equal(ed.body.changedLines, 1);
    const refused = await w.req("POST", "/studio/api/edit", {
      body: {
        path: "patterns.ts",
        baseHash: ed.body.hash,
        edit: { op: "setDefault", where: "state", field: "nope", value: 1 },
      },
    });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.refused, true);
  } finally {
    await w.cleanup();
  }
});

test("commands and settings run on the live service; settings go through config", async () => {
  const w = await world();
  try {
    const r = await w.req("POST", "/studio/api/call", {
      body: { service: "patterns", command: "config", args: { seconds: 30 } },
    });
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.value, { seconds: 30 });
    assert.equal(w.t.store("patterns").seconds, 30);
    const bad = await w.req("POST", "/studio/api/call", {
      body: { service: "patterns", command: "config", args: { seconds: 0 } },
    });
    assert.equal(bad.body.ok, false, "validated like any caller's");
    const s = await w.req("POST", "/studio/api/settings", {
      body: { service: "patterns", values: { seconds: 45 } },
    });
    assert.equal(s.body.via, "config");
    assert.equal(w.t.store("patterns").seconds, 45);
    const no = await w.req("POST", "/studio/api/settings", {
      body: { service: "patterns", values: { items: {} } },
    });
    assert.equal(no.status, 422);
    assert.match(no.body.error, /config does not take items/);
    assert.equal(
      (await w.req("POST", "/studio/api/why", { body: { service: "patterns" } })).status,
      404,
      "no trace service here",
    );
  } finally {
    await w.cleanup();
  }
});

test("live data: a snapshot first, then changes as they happen", async () => {
  const w = await world();
  try {
    const hello = await w.req("GET", "/studio/api/live", {
      until: (s) => s.includes("event: hello"),
    });
    assert.equal(hello.headers["content-type"], "text/event-stream; charset=utf-8");
    const snap = JSON.parse(/event: hello\ndata: (.*)\n/.exec(hello.text)![1]!);
    assert.equal(snap.status.patterns, "online");
    assert.deepEqual(snap.state.sun, { dark: true });
    assert.equal(snap.store.patterns.seconds, 120);
    // a second client sees a change of state while connected
    let seen = "";
    const live = w.req("GET", "/studio/api/live", {
      until: (s) => (seen = s).includes('"id":"patterns","value":{"dark":true,"hits":1'),
    });
    await w.t.publish("hap/a", "1");
    await live;
    assert.match(seen, /event: state\ndata: \{"id":"patterns"/);
  } finally {
    await w.cleanup();
  }
});

test("new services from a template or a rule; deleting one stops it", async () => {
  const w = await world();
  try {
    const r = await w.req("POST", "/studio/api/new", {
      body: {
        id: "jardin",
        title: "Jardín",
        template: "rule",
        rule: {
          when: { event: "doorbell/press" },
          only: [{ service: "sun", field: "dark", is: true }],
          then: [{ call: "device/garden-light", command: "set", args: { state: "ON" } }],
        },
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.reload.ok, true);
    const bulb = await w.t.device("garden-light", { state: "OFF" });
    await w.t.emit("doorbell", "press");
    assert.equal(bulb.lastSet()?.state, "ON");
    assert.equal(
      (await w.req("POST", "/studio/api/new", { body: { id: "jardin", template: "automation" } }))
        .status,
      409,
    );
    assert.equal(
      (await w.req("POST", "/studio/api/new", { body: { id: "Bad Name" } })).status,
      400,
    );
    const f = await w.req("GET", "/studio/api/file?path=jardin.ts");
    assert.equal(
      (await w.req("DELETE", `/studio/api/file?path=jardin.ts&baseHash=nope`)).status,
      409,
    );
    const d = await w.req("DELETE", `/studio/api/file?path=jardin.ts&baseHash=${f.body.hash}`);
    assert.equal(d.body.deleted, true);
    assert.ok(!existsSync(join(w.dir, "jardin.ts")));
    assert.ok(!w.t.host.instances.has("jardin"));
  } finally {
    await w.cleanup();
  }
});

test("only files of the services directory, and only from this machine without a token", async () => {
  const w = await world();
  try {
    for (const p of [
      "../package.json",
      "../../runtime/host.ts",
      "/etc/passwd",
      ".patterns.ts",
      "lib/../../x.ts",
      "node_modules/x.ts",
      "x.sh",
    ]) {
      const r = await w.req("GET", `/studio/api/file?path=${encodeURIComponent(p)}`);
      assert.equal(r.status, 400, p);
    }
    const put = await w.req("PUT", "/studio/api/file", {
      body: { path: "../evil.ts", text: "x", baseHash: null },
    });
    assert.equal(put.status, 400);
    // DNS rebinding: a page on another name that resolves to 127.0.0.1
    assert.equal(
      (await w.req("GET", "/studio/api/services", { headers: { host: "evil.example:8780" } }))
        .status,
      403,
    );
    // a change needs the studio's header and no foreign Origin (CSRF)
    assert.equal(
      (
        await w.req("POST", "/studio/api/call", {
          body: { service: "patterns", command: "ping" },
          headers: { "x-studio": "" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await w.req("POST", "/studio/api/call", {
          body: { service: "patterns", command: "ping" },
          headers: { origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal((await w.req("GET", "/studio/vs/..%2f..%2fpackage.json")).status, 400);
  } finally {
    await w.cleanup();
  }
});

test("on a network address the studio needs a token, and stays locked without one", async () => {
  let w = await world({ httpHost: "0.0.0.0", token: "" });
  try {
    assert.equal((await w.req("GET", "/studio/api/services")).status, 503);
  } finally {
    await w.cleanup();
  }
  w = await world({ httpHost: "0.0.0.0", token: "s3cret-token" });
  try {
    const h = { host: "pi.local:8780" };
    assert.equal((await w.req("GET", "/studio/api/services", { headers: h })).status, 403);
    assert.equal(
      (
        await w.req("GET", "/studio/api/services", {
          headers: { ...h, authorization: "Bearer wrong" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await w.req("GET", "/studio/api/services", {
          headers: { ...h, authorization: "Bearer s3cret-token" },
        })
      ).status,
      200,
    );
    const login = await w.req("GET", "/studio/?token=s3cret-token", { headers: h });
    assert.equal(login.status, 302);
    assert.match(
      login.headers["set-cookie"]!,
      /^studio_token=s3cret-token; Path=\/studio\/; HttpOnly; SameSite=Strict/,
    );
    assert.equal(login.headers.location, "/studio/", "the token leaves the address bar");
    assert.equal(
      (
        await w.req("GET", "/studio/api/services", {
          headers: { ...h, cookie: "studio_token=s3cret-token" },
        })
      ).status,
      200,
    );
  } finally {
    await w.cleanup();
  }
});
