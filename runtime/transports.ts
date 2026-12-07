// Raw transports for services that talk to devices without HTTP (UDP, WebSocket): through ctx.udp()
// and ctx.ws(), so the runtime can close them when the service stops, keep them silent in a dry
// run, record them in $wiring, and the test harness can answer instead of the network.
//
//   const s = ctx.udp();
//   s.on("message", (data, from) => …);
//   s.send(packet, 54321, "192.0.2.20");
//
//   const tv = ctx.ws("wss://192.0.2.30:3001", { insecure: true });   // a self-signed device
//   await tv.opened();
//   tv.on("message", (text) => …);
//   tv.send(JSON.stringify({ … }));

export type UdpFrom = { address: string; port: number };
export type UdpSocket = {
  send(data: Buffer | Uint8Array | string, port: number, host: string): void;
  on(event: "message", fn: (data: Buffer, from: UdpFrom) => void): void;
  on(event: "error", fn: (e: Error) => void): void;
  close(): void;
};
export type WsOptions = {
  /** Accept a self-signed certificate (a device on the LAN). */
  insecure?: boolean;
  headers?: Record<string, string>;
  protocols?: string[];
};
export type WsConn = {
  send(data: string | Buffer | Uint8Array): void;
  on(event: "open", fn: () => void): void;
  on(event: "message", fn: (data: string | Buffer) => void): void;
  on(event: "close", fn: (code: number, reason: string) => void): void;
  on(event: "error", fn: (e: Error) => void): void;
  close(code?: number, reason?: string): void;
  /** Resolves once open; rejects if it closes or fails first. */
  opened(): Promise<void>;
  readonly isOpen: boolean;
};

/** What the host makes sockets with: the real network, or the harness's fakes. */
export type Transports = {
  udp(): UdpSocket;
  ws(url: string, opts?: WsOptions): WsConn;
};

type Listeners = Record<string, ((...a: any[]) => void)[]>;
const emitter = () => {
  const l: Listeners = {};
  return {
    on(ev: string, fn: (...a: any[]) => void) {
      (l[ev] ||= []).push(fn);
    },
    emit(ev: string, ...a: any[]) {
      for (const fn of (l[ev] || []).slice())
        try {
          fn(...a);
        } catch {}
    },
  };
};

/** A WebSocket connection with the shape above, over a standard WebSocket object. */
export function wrapWebSocket(open: () => Promise<any>): WsConn {
  const ev = emitter();
  let sock: any = null,
    isOpen = false,
    closed = false,
    failure: Error | null = null;
  const waiting: { ok: () => void; ko: (e: Error) => void }[] = [];
  const settle = (e: Error | null) => {
    for (const w of waiting.splice(0)) e ? w.ko(e) : w.ok();
  };
  open().then(
    (ws) => {
      sock = ws;
      if (closed) {
        try {
          ws.close();
        } catch {}
        return;
      }
      ws.binaryType = "nodebuffer";
      ws.onopen = () => {
        isOpen = true;
        settle(null);
        ev.emit("open");
      };
      ws.onmessage = (m: any) =>
        ev.emit(
          "message",
          typeof m.data === "string"
            ? m.data
            : Buffer.from(m.data instanceof ArrayBuffer ? new Uint8Array(m.data) : m.data),
        );
      ws.onerror = (e: any) => {
        failure = new Error(e?.message || "websocket error");
        ev.emit("error", failure);
      };
      ws.onclose = (e: any) => {
        const was = isOpen;
        isOpen = false;
        closed = true;
        if (!was) settle(failure || new Error(`closed before it opened (${e?.code ?? "?"})`));
        ev.emit("close", e?.code ?? 1006, String(e?.reason || ""));
      };
    },
    (e) => {
      failure = e;
      closed = true;
      settle(e);
      ev.emit("error", e);
      ev.emit("close", 1006, String(e?.message || e));
    },
  );
  return {
    send(data) {
      if (!isOpen) throw new Error("websocket not open");
      sock.send(data);
    },
    on: ev.on as WsConn["on"],
    close(code, reason) {
      if (closed) return;
      closed = true;
      try {
        sock?.close(code, reason);
      } catch {}
      if (!sock) ev.emit("close", code ?? 1000, reason || "");
    },
    opened() {
      if (isOpen) return Promise.resolve();
      if (closed) return Promise.reject(failure || new Error("websocket closed"));
      return new Promise((ok, ko) => waiting.push({ ok, ko }));
    },
    get isOpen() {
      return isOpen;
    },
  };
}

/** The real network: node:dgram, and Bun's WebSocket (or the `ws` package on Node, if installed). */
export const network: Transports = {
  udp() {
    const ev = emitter();
    let sock: any = null;
    const ready = import("node:dgram").then((dgram) => {
      sock = dgram.createSocket("udp4");
      sock.on("message", (data: Buffer, r: any) =>
        ev.emit("message", data, { address: r.address, port: r.port }),
      );
      sock.on("error", (e: Error) => ev.emit("error", e));
      return sock;
    });
    let closed = false;
    return {
      send(data, port, host) {
        if (closed) throw new Error("udp socket closed");
        void ready.then((s) =>
          s.send(typeof data === "string" ? Buffer.from(data) : data, port, host),
        );
      },
      on: ev.on as UdpSocket["on"],
      close() {
        if (closed) return;
        closed = true;
        void ready.then((s) => {
          try {
            s.close();
          } catch {}
        });
      },
    };
  },
  ws(url, opts = {}) {
    return wrapWebSocket(async () => {
      if ((globalThis as any).Bun)
        return new (globalThis as any).WebSocket(url, {
          headers: opts.headers,
          protocols: opts.protocols,
          tls: opts.insecure ? { rejectUnauthorized: false } : undefined,
        });
      try {
        const mod: any = await import("ws" as string);
        const WS = mod.WebSocket || mod.default;
        return new WS(url, opts.protocols, {
          headers: opts.headers,
          rejectUnauthorized: !opts.insecure,
        });
      } catch {
        if (opts.insecure)
          throw new Error("an insecure WebSocket on Node needs the ws package (npm i ws)");
        return new (globalThis as any).WebSocket(url, opts.protocols);
      }
    });
  },
};

/** In a dry run: sockets open and receive, but nothing is sent (logged instead). */
export function dryTransports(inner: Transports, log: (line: string) => void): Transports {
  return {
    udp() {
      const s = inner.udp();
      return {
        ...s,
        on: s.on,
        close: s.close,
        send(data, port, host) {
          log(`[dry run] udp ${host}:${port} ${data.length} bytes`);
        },
      };
    },
    ws(url, opts) {
      const c = inner.ws(url, opts);
      return {
        on: c.on,
        close: (code, reason) => c.close(code, reason),
        opened: () => c.opened(),
        get isOpen() {
          return c.isOpen;
        },
        send(data) {
          log(`[dry run] ws ${url.replace(/\?.*/, "")} ${String(data).slice(0, 200)}`);
        },
      };
    },
  };
}
