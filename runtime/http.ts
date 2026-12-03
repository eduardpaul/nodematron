// HTTP for services: one call, and on each runtime the cheapest way to make it. Measured with a
// real HTTPS request to Open-Meteo, RSS after GC:
//   Bun:  fetch +5-6 MB,   node:https +17-18 MB
//   Node: fetch +22-23 MB (undici), node:https +8-10 MB
// The first request pays it once (the TLS and HTTP code), later ones share it.
//
// Services use it through ctx.http (so tests can answer instead of the network, and a dry run
// sends nothing but GETs); the functions below are the real thing.

export class HttpError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, url = "") {
    super(
      `HTTP ${status}${url ? ` from ${url.replace(/\?.*/, "").replace(/bot\d+:[\w-]+/, "bot…")}` : ""}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
    this.status = status;
    this.body = body;
  }
}

/** A file field of a multipart form. */
export type FilePart = { filename: string; contentType?: string; data: Buffer | Uint8Array };
export type HttpRequest = {
  method?: string;
  headers?: Record<string, string>;
  /** JSON body (sets content-type). */
  json?: any;
  /** multipart/form-data body: text fields and files. */
  form?: Record<string, string | number | boolean | FilePart | undefined>;
  /** Raw body. */
  body?: string | Buffer | Uint8Array;
  /** Bearer token: Authorization: Bearer … */
  bearer?: string;
  timeoutMs?: number;
  /** Cancels the request (the runtime gives each service's requests one, aborted when it stops). */
  signal?: AbortSignal;
  /** How to read the answer: json (default when the answer says so), text or buffer. */
  as?: "json" | "text" | "buffer";
  /** Do not throw on a non-2xx answer. */
  okStatuses?: "any";
};
export type HttpResponse<T = any> = { status: number; headers: Record<string, string>; body: T };
export interface HttpClient {
  request<T = any>(url: string, req?: HttpRequest): Promise<HttpResponse<T>>;
}

const isBun = !!(globalThis as any).Bun;

function multipart(form: NonNullable<HttpRequest["form"]>): { body: Buffer; type: string } {
  const boundary = `----automation${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(form)) {
    if (v === undefined) continue;
    if (typeof v === "object" && v && "data" in v) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${v.filename}"\r\nContent-Type: ${v.contentType || "application/octet-stream"}\r\n\r\n`,
        ),
      );
      parts.push(Buffer.from(v.data));
      parts.push(Buffer.from("\r\n"));
    } else {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`,
        ),
      );
    }
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

function prepare(req: HttpRequest) {
  const headers: Record<string, string> = { ...(req.headers || {}) };
  let body: Buffer | string | undefined;
  if (req.json !== undefined) {
    body = JSON.stringify(req.json);
    headers["content-type"] ||= "application/json";
  } else if (req.form) {
    const m = multipart(req.form);
    body = m.body;
    headers["content-type"] = m.type;
  } else if (req.body !== undefined)
    body = typeof req.body === "string" ? req.body : Buffer.from(req.body);
  if (req.bearer) headers.authorization = `Bearer ${req.bearer}`;
  return {
    method: (req.method || (body !== undefined ? "POST" : "GET")).toUpperCase(),
    headers,
    body,
  };
}

function read(raw: Buffer, contentType: string, as?: HttpRequest["as"]): any {
  if (as === "buffer") return raw;
  const text = raw.toString("utf8");
  if (as === "text") return text;
  if (as === "json" || /json/.test(contentType)) {
    try {
      return JSON.parse(text);
    } catch (e) {
      if (as === "json") throw e;
    }
  }
  return text;
}

/** The real network. */
export const network: HttpClient = {
  async request(url, req = {}) {
    const timeoutMs = req.timeoutMs ?? 15000;
    const timeoutError = () =>
      new Error(
        `no answer from ${url.replace(/\?.*/, "").replace(/bot\d+:[\w-]+/, "bot…")} in ${+(timeoutMs / 1000).toFixed(1)} s`,
      );
    const { method, headers, body } = prepare(req);
    const cancelled = () =>
      new Error(
        `cancelled: ${String(req.signal?.reason?.message || req.signal?.reason || "aborted")}`,
      );
    if (req.signal?.aborted) throw cancelled();
    let status: number, rh: Record<string, string>, raw: Buffer;
    if (isBun) {
      try {
        const signal = req.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), req.signal])
          : AbortSignal.timeout(timeoutMs);
        const r = await fetch(url, { method, headers, body: body as any, signal });
        status = r.status;
        rh = Object.fromEntries(r.headers as any);
        raw = Buffer.from(await r.arrayBuffer());
      } catch (e: any) {
        throw req.signal?.aborted ? cancelled() : e?.name === "TimeoutError" ? timeoutError() : e;
      }
    } else {
      const mod = await import(url.startsWith("https:") ? "node:https" : "node:http");
      ({ status, rh, raw } = await new Promise<any>((resolve, reject) => {
        const r = mod.request(
          url,
          {
            method,
            headers: {
              ...headers,
              ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              clearTimeout(timer);
              resolve({
                status: res.statusCode || 0,
                rh: res.headers as any,
                raw: Buffer.concat(chunks),
              });
            });
            res.on("error", (e) => {
              clearTimeout(timer);
              reject(e);
            });
          },
        );
        // the whole request, not only the idle socket
        const timer = setTimeout(() => r.destroy(timeoutError()), timeoutMs);
        const onAbort = () => r.destroy(cancelled());
        req.signal?.addEventListener("abort", onAbort, { once: true });
        r.on("close", () => req.signal?.removeEventListener("abort", onAbort));
        r.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        if (body !== undefined) r.write(body);
        r.end();
      }));
    }
    const out = read(raw, rh["content-type"] || "", req.as);
    if (req.okStatuses !== "any" && (status < 200 || status >= 300))
      throw new HttpError(
        status,
        Buffer.isBuffer(out) ? "" : typeof out === "string" ? out : JSON.stringify(out),
        url,
      );
    return { status, headers: rh, body: out };
  },
};

/** GET a URL and parse its JSON. Throws HttpError on a non-2xx answer, Error("no answer …") on a timeout. */
export async function getJSON<T = any>(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<T> {
  return (await network.request<T>(url, { ...opts, as: "json" })).body;
}

/** Wraps a client so that a dry run sends only GET/HEAD requests and logs the rest. */
export function dryRun(inner: HttpClient, log: (line: string) => void): HttpClient {
  return {
    async request(url, req = {}) {
      const method = (
        req.method ||
        (req.json !== undefined || req.form || req.body !== undefined ? "POST" : "GET")
      ).toUpperCase();
      if (method === "GET" || method === "HEAD") return inner.request(url, req);
      log(
        `[dry run] ${method} ${url.replace(/bot\d+:[\w-]+/, "bot…")}${req.json !== undefined ? " " + JSON.stringify(req.json).slice(0, 200) : ""}`,
      );
      return { status: 0, headers: {}, body: { ok: true, dryRun: true, result: {} } as any };
    },
  };
}
