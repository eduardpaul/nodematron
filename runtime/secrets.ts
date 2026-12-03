// Secrets for services (tokens, API keys): never in state, store, $meta or the code.
// secret("TELEGRAM_TOKEN") looks, in order, at:
//   1. the environment variable TELEGRAM_TOKEN;
//   2. the file named by TELEGRAM_TOKEN_FILE (Docker/systemd credentials style);
//   3. $SECRETS_DIR/TELEGRAM_TOKEN, then $SECRETS_DIR/telegram_token (SECRETS_DIR defaults to
//      $CREDENTIALS_DIRECTORY, which systemd's LoadCredential= sets).
// Values are trimmed. Missing: undefined (the service decides whether it can run without it).
import { readFileSync } from "node:fs";
import { join } from "node:path";

function readTrim(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

export function secret(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (env[name]) return env[name]!.trim();
  if (env[`${name}_FILE`]) {
    const v = readTrim(env[`${name}_FILE`]!);
    if (v) return v;
  }
  const dir = env.SECRETS_DIR || env.CREDENTIALS_DIRECTORY;
  if (dir) return readTrim(join(dir, name)) ?? readTrim(join(dir, name.toLowerCase()));
  return undefined;
}
