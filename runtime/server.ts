// The runtime's HTTP server: services' routes ("POST /hooks/build") and mounted apps (the
// studio). One port for everything: HTTP_PORT (8780; 0 = no server), HTTP_HOST (127.0.0.1).
// GET /healthz is the runtime's own (a container's healthcheck), before any route or mount.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Host, HttpIn } from "./host.ts";
import { logger } from "./log.ts";

const log = logger("http");
export type Mount = {
  prefix: string;
  handle: (req: IncomingMessage, res: ServerResponse, body: Buffer) => any;
};

export class TooLarge extends Error {}

export function readBody(req: IncomingMessage, limit = 10 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (declared > limit) return reject(new TooLarge(`body over ${limit} bytes`));
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > limit) {
        reject(new TooLarge(`body over ${limit} bytes`));
        req.pause();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function send(
  res: ServerResponse,
  status: number,
  body: any,
  headers: Record<string, string> = {},
) {
  const isBuf = Buffer.isBuffer(body),
    isText = typeof body === "string";
  const out = isBuf || isText ? body : JSON.stringify(body ?? null);
  res.writeHead(status, {
    "content-type": isBuf
      ? "application/octet-stream"
      : isText
        ? "text/plain; charset=utf-8"
        : "application/json",
    ...headers,
  });
  res.end(out);
}

/** Answers one request from the host's routes (exported for tests: no socket needed). */
export async function handleRoute(
  host: Host,
  method: string,
  url: string,
  headers: Record<string, string>,
  raw: Buffer,
): Promise<{ status: number; body: any; headers: Record<string, string> } | null> {
  const u = new URL(url, "http://x");
  const r = host.route(method, u.pathname);
  if (!r) return null;
  const text = raw.toString("utf8");
  let body: any = text;
  if (/json/.test(headers["content-type"] || "") || /^\s*[{[]/.test(text)) {
    try {
      body = JSON.parse(text);
    } catch {}
  }
  const req: HttpIn = {
    method: method.toUpperCase(),
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    headers,
    body,
    text,
  };
  try {
    const out = await r.instance.http(r.key, req);
    if (
      out &&
      typeof out === "object" &&
      ("status" in out || "body" in out || "headers" in out) &&
      Object.keys(out).every((k) => ["status", "body", "headers"].includes(k))
    )
      return { status: out.status ?? 200, body: out.body ?? null, headers: out.headers || {} };
    return { status: 200, body: out ?? null, headers: {} };
  } catch (e: any) {
    return { status: 500, body: { error: e?.message || String(e) }, headers: {} };
  }
}

/** GET /_blob/<key>[/<name>]: a file a service handed out (ctx.blob), while it lasts. */
export function blob(
  host: Host,
  path: string,
): { status: number; body: any; headers: Record<string, string> } {
  const m = /^\/_blob\/([0-9a-f]{16,64})(\/[^/]*)?$/.exec(path);
  const b = m ? host.blobs.get(m[1]!) : null;
  if (!b) return { status: 404, body: { error: "no such file (or it expired)" }, headers: {} };
  return {
    status: 200,
    body: Buffer.from(b.data),
    headers: { "content-type": b.type, "cache-control": "private, max-age=300" },
  };
}

/** GET /healthz (a container's healthcheck): 200 while the runtime is connected to the broker, 503
 * when it is not, with how many services run. Nothing else: no ids, state or settings (it needs no
 * token). A service's own health is on MQTT ($health, `ctl health`). */
export function health(host: Host): {
  status: number;
  body: { ok: boolean; broker: boolean; services: number };
} {
  const broker = !!host.bus.connected;
  const services = [...host.instances.values()].filter((i) => !i.stopped).length;
  return { status: broker ? 200 : 503, body: { ok: broker, broker, services } };
}

export function startServer(
  host: Host,
  opts: { port: number; hostname?: string; mounts?: Mount[] },
): Promise<Server> {
  const mounts = (opts.mounts || []).slice().sort((a, b) => b.prefix.length - a.prefix.length);
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url || "/", "http://x").pathname;
      const get = req.method === "GET" || req.method === "HEAD";
      if (path === "/healthz" && get) {
        const h = health(host);
        return send(res, h.status, h.body);
      }
      if (path.startsWith("/_blob/") && get) {
        const b = blob(host, path);
        return send(res, b.status, b.body, b.headers);
      }
      const m = mounts.find(
        (m) =>
          path === m.prefix || path.startsWith(m.prefix.endsWith("/") ? m.prefix : m.prefix + "/"),
      );
      if (m) return await m.handle(req, res, await readBody(req));
      // a route says how much it reads: a larger body is refused before it is read
      const r0 = host.route(req.method || "GET", path);
      const raw = await readBody(req, r0 ? r0.instance.maxBytes(r0.key) : 1024 * 1024);
      const r = await handleRoute(
        host,
        req.method || "GET",
        req.url || "/",
        req.headers as any,
        raw,
      );
      if (!r) return send(res, 404, { error: `no route ${req.method} ${path}` });
      send(res, r.status, r.body, r.headers);
    } catch (e: any) {
      if (e instanceof TooLarge) {
        res.setHeader("connection", "close");
        return send(res, 413, { error: e.message });
      }
      log.error(`${req.method} ${req.url}:`, e);
      if (!res.headersSent) send(res, 500, { error: e?.message || String(e) });
    }
  });
  server.on("error", (e) => log.error("server:", e));
  return new Promise((resolve) =>
    server.listen(opts.port, opts.hostname || "127.0.0.1", () => {
      log.info(
        `listening on http://${opts.hostname || "127.0.0.1"}:${(server.address() as any).port}`,
      );
      resolve(server);
    }),
  );
}
