// For services that read what a chat integration (a Telegram bot) passes on: who wrote or pressed.

/** A person's name as a chat gives it: a name already (a string), or a chat user ({ first_name,
 * username, name }: the first there is); `fallback` when there is none. */
export function personName(from: unknown, fallback = ""): string {
  if (typeof from === "string") return from || fallback;
  if (!from || typeof from !== "object") return fallback;
  const u = from as { first_name?: unknown; username?: unknown; name?: unknown };
  for (const v of [u.first_name, u.username, u.name]) if (typeof v === "string" && v) return v;
  return fallback;
}
