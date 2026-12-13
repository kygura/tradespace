// Owner secrets set from a browser, so a key never passes through a chat, a shell, a PR or the host's settings screen.
// GET /setup/propr-key shows one password field behind Basic auth (any user name, JOURNAL_PASSWORD); the POST stores
// the value AES-256-GCM encrypted with a key derived from JOURNAL_PASSWORD, in SERVER_SECRETS_FILE (default
// <DESK_STATE_DIR>/../secrets/secrets.enc: /data/secrets/secrets.enc on Ample, on the volume). The server reads it at
// boot into its env when the env does not already set that name, so the host's own setting always wins.
//
// One time: once the name is set (env or file) the page shows no form and a POST is refused. The value is never
// logged, echoed back, or written anywhere else. Only names in SECRET_NAMES can be stored.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Env = Record<string, string | undefined>;

export const SECRET_NAMES = ["PROPR_API_KEY"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export const SECRETS_PATH = "/setup/propr-key";
const FORM_TTL_MS = 15 * 60_000;
const MAX_LEN = 512;

export function secretsFile(env: Env): string {
  const set = env.SERVER_SECRETS_FILE?.trim();
  if (set) return set;
  const desk = env.DESK_STATE_DIR?.trim() || "state/desk";
  return join(dirname(desk), "secrets", "secrets.enc");
}

const keyOf = (password: string) => Buffer.from(hkdfSync("sha256", password, "tradespace-secrets", "secrets-v1", 32));

export function sealSecrets(values: Record<string, string>, password: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(password), iv);
  const body = Buffer.concat([c.update(JSON.stringify(values), "utf8"), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: body.toString("base64") });
}

export function openSecrets(text: string, password: string): Record<string, string> {
  const j = JSON.parse(text) as { v: number; iv: string; tag: string; data: string };
  const d = createDecipheriv("aes-256-gcm", keyOf(password), Buffer.from(j.iv, "base64"));
  d.setAuthTag(Buffer.from(j.tag, "base64"));
  const out = JSON.parse(Buffer.concat([d.update(Buffer.from(j.data, "base64")), d.final()]).toString("utf8")) as Record<string, unknown>;
  const clean: Record<string, string> = {};
  for (const n of SECRET_NAMES) if (typeof out[n] === "string" && out[n]) clean[n] = out[n] as string;
  return clean;
}

/** The stored secrets, or {} when there is no file or no password. A file that will not open (another password) is
 * reported by name only. */
export function readSecrets(env: Env, log: (m: string) => void = () => {}): Record<string, string> {
  const password = env.JOURNAL_PASSWORD?.trim();
  const file = secretsFile(env);
  if (!password || !existsSync(file)) return {};
  try {
    return openSecrets(readFileSync(file, "utf8"), password);
  } catch {
    log(`secrets: ${file} could not be opened (JOURNAL_PASSWORD changed?); ignored`);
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

export function storeSecret(env: Env, name: SecretName, value: string): void {
  const password = env.JOURNAL_PASSWORD?.trim();
  if (!password) throw new Error("no JOURNAL_PASSWORD");
  const file = secretsFile(env);
  const all = { ...readSecrets(env), [name]: value };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, sealSecrets(all, password), { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

const eq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function basicOk(req: Request, password: string): boolean {
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(h.slice(6));
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  return i >= 0 && eq(decoded.slice(i + 1), password);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Tradespace: Propr key</title><style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#ddd;background:#111}input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin:.4rem 0;border-radius:6px;border:1px solid #444;background:#1b1b1b;color:#eee}button{background:#2d5bd7;border:0;cursor:pointer}p{color:#aaa}</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        ...extra,
      },
    },
  );

export interface SecretsHttpDeps {
  env: Env;
  /** Called after a secret is stored (the monolith restarts itself here so the desk reads it). */
  onStored?: (name: SecretName) => void;
  now?: () => number;
}

/** The one-time page. Returns null for any other path. */
export function secretsHttp(d: SecretsHttpDeps): (req: Request) => Promise<Response | null> {
  const forms = new Map<string, number>();
  const now = d.now ?? Date.now;
  const name: SecretName = "PROPR_API_KEY";
  const isSet = () => !!d.env[name]?.trim() || !!readSecrets(d.env)[name];

  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== SECRETS_PATH) return null;
    const password = d.env.JOURNAL_PASSWORD?.trim();
    if (!password) return page("<h1>Off</h1><p>Set JOURNAL_PASSWORD on the server first.</p>", 503);
    if (!basicOk(req, password))
      return page("<h1>Sign in</h1><p>Use the site password (any user name).</p>", 401, { "www-authenticate": 'Basic realm="tradespace owner", charset="UTF-8"' });
    for (const [t, exp] of forms) if (exp < now()) forms.delete(t);

    if (req.method === "GET" || req.method === "HEAD") {
      if (isSet()) return page(`<h1>Propr key is set</h1><p>This page takes a key only once. To replace it, the stored file has to be removed on the server first.</p>`);
      const token = randomBytes(24).toString("base64url");
      forms.set(token, now() + FORM_TTL_MS);
      return page(
        `<h1>Propr API key</h1><p>Paste the key and save. It is stored encrypted on the server's disk and never shown again. The desk only reads your accounts with it.</p>` +
          `<form method="post" autocomplete="off"><input type="hidden" name="t" value="${esc(token)}"><input type="password" name="key" required maxlength="${MAX_LEN}" autocomplete="off" placeholder="PROPR_API_KEY" autofocus><button type="submit">Save</button></form>`,
      );
    }
    if (req.method !== "POST") return page("<h1>Not allowed</h1>", 405);
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return page("<h1>Refused</h1><p>Wrong origin.</p>", 403);
    const f = new URLSearchParams(await req.text());
    const token = f.get("t") ?? "";
    if (!forms.has(token)) return page(`<h1>Expired</h1><p>Open <a href="${SECRETS_PATH}">the page</a> again.</p>`, 400);
    forms.delete(token);
    if (isSet()) return page("<h1>Already set</h1><p>Nothing was changed.</p>", 409);
    const value = (f.get("key") ?? "").trim();
    if (!value || value.length > MAX_LEN || /\s/.test(value)) return page(`<h1>Not saved</h1><p>The key was empty or not one line. <a href="${SECRETS_PATH}">Try again</a>.</p>`, 400);
    storeSecret(d.env, name, value);
    d.env[name] = value;
    d.onStored?.(name);
    return page("<h1>Saved</h1><p>The key is stored encrypted. The server restarts in a few seconds and the desk starts reading your Propr accounts. You can close this page.</p>");
  };
}
