// What a failed ctx.call says, as data: callers branch on `code`, people read `reason`.
//
//   try { await ctx.call("device/porch-light", "set", { state: "ON" }); }
//   catch (e) { if (e instanceof CallError && e.code === "timeout") … }
//
// The message keeps the old text ("device/porch-light.set: no answer from … in 11.0 s"), so logs
// and code that read it keep working.

/** Why a call failed:
 * - `timeout`: no answer in time (the service is slow, or its runtime is gone);
 * - `not_running`: the service is not running anywhere (after waiting for it to start);
 * - `stopped`: the caller itself stopped (a late call in an old instance);
 * - `unknown`: the service has no such command;
 * - `invalid`: the arguments do not match the command's specs;
 * - `idle`: the service is idle (its required settings or secrets are missing);
 * - `failed`: the command ran and threw (a service may throw its own code, e.g. "busy"). */
export type CallErrorCode =
  | "timeout"
  | "not_running"
  | "stopped"
  | "unknown"
  | "invalid"
  | "idle"
  | "failed"
  | (string & {});

export class CallError extends Error {
  readonly service: string;
  readonly command: string;
  readonly code: CallErrorCode;
  /** The reason without the "service.command: " prefix. */
  readonly reason: string;
  constructor(service: string, command: string, code: CallErrorCode, reason: string) {
    super(`${service}.${command}: ${reason}`);
    this.name = "CallError";
    this.service = service;
    this.command = command;
    this.code = code;
    this.reason = reason;
  }
}

/** An error a command throws on purpose, with a code its callers can branch on (and, through a
 * route, an HTTP status). `throw new CodedError("busy", "the robot is cleaning")`. */
export class CodedError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "CodedError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** The text of anything thrown: an Error's message, or the value itself. */
export const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : String((e as any)?.message ?? e);
