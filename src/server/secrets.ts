// Owner secrets stored on the server's disk, encrypted: AES-256-GCM with a key derived from APP_PASSWORD, in
// SERVER_SECRETS_FILE (default <DESK_STATE_DIR>/../secrets/secrets.enc: /data/secrets/secrets.enc on Ample, on the
// volume). The server reads it at boot into its env for names the env leaves unset, so the host's own setting always
// wins. /setup/turso (src/server/setup-page.ts) writes the Turso address and token from the browser.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appPassword } from "../app-password.ts";

type Env = Record<string, string | undefined>;

export const SECRET_NAMES = ["PROPR_API_KEY", "HYPERLIQUID_AGENT_KEY", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "PUSH_KEYS", "ROUTINE_FALLBACK_API_KEY"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export function secretsFile(env: Env): string {
  const set = env.SERVER_SECRETS_FILE?.trim();
  if (set) return set;
  const desk = env.DESK_STATE_DIR?.trim() || "state/desk";
  return join(dirname(desk), "secrets", "secrets.enc");
}

const keyOf = (password: string) => Buffer.from(hkdfSync("sha256", password, "tradespace-secrets", "secrets-v1", 32));

export function sealSecrets(values: Record<string, unknown>, password: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(password), iv);
  const body = Buffer.concat([c.update(JSON.stringify(values), "utf8"), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: body.toString("base64") });
}

function openRaw(text: string, password: string): Record<string, unknown> {
  const j = JSON.parse(text) as { v: number; iv: string; tag: string; data: string };
  const d = createDecipheriv("aes-256-gcm", keyOf(password), Buffer.from(j.iv, "base64"));
  d.setAuthTag(Buffer.from(j.tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(j.data, "base64")), d.final()]).toString("utf8")) as Record<string, unknown>;
}

export function openSecrets(text: string, password: string): Record<string, string> {
  return named(openRaw(text, password));
}

/** What is on disk: no file (or no password), a file APP_PASSWORD opens, or one it does not (`locked`). While the password is being
 * changed, APP_PASSWORD_PREVIOUS opens it too (`previous`). */
type Stored = { state: "none" } | { state: "open"; raw: Record<string, unknown>; previous: boolean } | { state: "locked" };
function stored(env: Env): Stored {
  const password = appPassword(env);
  const file = secretsFile(env);
  if (!password || !existsSync(file)) return { state: "none" };
  const before = env.APP_PASSWORD_PREVIOUS?.trim();
  for (const p of before ? [password, before] : [password])
    try {
      return { state: "open", raw: openRaw(readFileSync(file, "utf8"), p), previous: p !== password };
    } catch {
      // the next password, else locked
    }
  return { state: "locked" };
}

export const LOCKED_HELP = "stored under another APP_PASSWORD: start once with APP_PASSWORD_PREVIOUS set to the old one, or move the file away to begin again";

/** True when there is a secrets file this password does not open: nothing may be written over it. */
export const secretsLocked = (env: Env): boolean => stored(env).state === "locked";

const named = (raw: Record<string, unknown>): Record<string, string> => {
  const clean: Record<string, string> = {};
  for (const n of SECRET_NAMES) if (typeof raw[n] === "string" && raw[n]) clean[n] = raw[n] as string;
  return clean;
};

/** The stored secrets, or {} when there is no file or no password. A file that will not open (another password) is
 * reported by name only. */
export function readSecrets(env: Env, log: (m: string) => void = () => {}): Record<string, string> {
  const s = stored(env);
  if (s.state === "locked") log(`secrets: ${secretsFile(env)} could not be opened, left as it is (${LOCKED_HELP})`);
  return s.state === "open" ? named(s.raw) : {};
}

/** Fill env with stored secrets it does not already set. Returns the names filled. A file the previous password opened is
 * sealed again under the current one. */
export function applySecrets(env: Env, log: (m: string) => void = () => {}): string[] {
  const got = readSecrets(env, log);
  const s = stored(env);
  if (s.state === "open" && s.previous)
    try {
      write(env, s.raw);
      log("secrets: sealed again under the current APP_PASSWORD; APP_PASSWORD_PREVIOUS can go");
    } catch (e) {
      log(`secrets: could not be sealed under the current APP_PASSWORD (${(e as Error).message})`);
    }
  const filled: string[] = [];
  for (const [k, v] of Object.entries(got)) {
    if (env[k]?.trim()) continue;
    env[k] = v;
    filled.push(k);
  }
  if (filled.length) log(`secrets: ${filled.join(", ")} from ${secretsFile(env)}`);
  return filled;
}

/** Hashes of setup-link tokens already used (src/server/setup-page.ts), kept in the file so a restart can't reopen one. */
export function usedLinks(env: Env): string[] {
  const s = stored(env);
  const u = s.state === "open" ? s.raw._usedLinks : null;
  return Array.isArray(u) ? u.filter((x): x is string => typeof x === "string") : [];
}

export const linkHash = (t: string) => createHash("sha256").update("setup-link:" + t).digest("hex");

function write(env: Env, all: Record<string, unknown>): void {
  const file = secretsFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, sealSecrets(all, appPassword(env)), { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** Store several secrets in one write; `usedLink` (a setup-link token) is recorded as used in the same write. Throws, and
 * leaves the file as it is, when there is one this password does not open. */
export function storeSecrets(env: Env, values: Partial<Record<SecretName, string>>, usedLink?: string): void {
  if (!appPassword(env)) throw new Error("no APP_PASSWORD");
  const s = stored(env);
  if (s.state === "locked") throw new Error(`${secretsFile(env)}: ${LOCKED_HELP}`);
  const used = usedLinks(env);
  if (usedLink) used.push(linkHash(usedLink));
  write(env, { ...(s.state === "open" ? s.raw : {}), ...values, ...(used.length ? { _usedLinks: used } : {}) });
}

/** Take one secret out of the file. The running server keeps the value it read at boot until it restarts. */
export function removeSecret(env: Env, name: SecretName): void {
  const s = stored(env);
  if (s.state === "locked") throw new Error(`${secretsFile(env)}: ${LOCKED_HELP}`);
  if (s.state !== "open") return;
  const { [name]: _gone, ...rest } = s.raw;
  write(env, rest);
}

export function storeSecret(env: Env, name: SecretName, value: string): void {
  storeSecrets(env, { [name]: value });
}
