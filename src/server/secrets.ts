// Owner secrets stored on the server's disk, encrypted: AES-256-GCM with a key derived from APP_PASSWORD, in
// SERVER_SECRETS_FILE (default <DESK_STATE_DIR>/../secrets/secrets.enc: /data/secrets/secrets.enc on Ample, on the
// volume). The server reads it at boot into its env for names the env leaves unset, so the host's own setting always
// wins. /setup/turso (src/server/setup-page.ts) writes the Turso address and token from the browser.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appPassword } from "../app-password.ts";

type Env = Record<string, string | undefined>;

export const SECRET_NAMES = ["PROPR_API_KEY", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"] as const;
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
  const out = openRaw(text, password);
  const clean: Record<string, string> = {};
  for (const n of SECRET_NAMES) if (typeof out[n] === "string" && out[n]) clean[n] = out[n] as string;
  return clean;
}

/** The stored secrets, or {} when there is no file or no password. A file that will not open (another password) is
 * reported by name only. */
export function readSecrets(env: Env, log: (m: string) => void = () => {}): Record<string, string> {
  const password = appPassword(env);
  const file = secretsFile(env);
  if (!password || !existsSync(file)) return {};
  try {
    return openSecrets(readFileSync(file, "utf8"), password);
  } catch {
    log(`secrets: ${file} could not be opened (APP_PASSWORD changed?); ignored`);
    return {};
  }
}

/** Fill env with stored secrets it does not already set. Returns the names filled. */
export function applySecrets(env: Env, log: (m: string) => void = () => {}): string[] {
  const got = readSecrets(env, log);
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
  const password = appPassword(env);
  const file = secretsFile(env);
  if (!password || !existsSync(file)) return [];
  try {
    const u = openRaw(readFileSync(file, "utf8"), password)._usedLinks;
    return Array.isArray(u) ? u.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const linkHash = (t: string) => createHash("sha256").update("setup-link:" + t).digest("hex");

/** Store several secrets in one write; `usedLink` (a setup-link token) is recorded as used in the same write. */
export function storeSecrets(env: Env, values: Partial<Record<SecretName, string>>, usedLink?: string): void {
  const password = appPassword(env);
  if (!password) throw new Error("no APP_PASSWORD");
  const file = secretsFile(env);
  const used = usedLinks(env);
  if (usedLink) used.push(linkHash(usedLink));
  const all: Record<string, unknown> = { ...readSecrets(env), ...values, ...(used.length ? { _usedLinks: used } : {}) };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, sealSecrets(all, password), { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export function storeSecret(env: Env, name: SecretName, value: string): void {
  storeSecrets(env, { [name]: value });
}
