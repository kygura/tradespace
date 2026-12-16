// /setup/turso: the owner pastes the Turso history database's address and token in a browser, so the token never
// passes through a chat, a shell, a PR or the host's settings screen. Stored encrypted with the other owner secrets
// (src/server/secrets.ts); the server restarts itself after a save so every part reads them from boot.
//
// Open with the site password (Basic auth, any user name), or with a temporary link: SERVER_SETUP_LINK (a random token,
// 24+ characters) and SERVER_SETUP_LINK_UNTIL (an ISO time) on the host make /setup/turso?link=<token> work until that
// time, for one save. The used token's hash goes into the secrets file, so a restart does not open it again. The
// values are never logged, echoed back or written anywhere else. A save may replace values stored before.
//
// With a Vercel token in the third field (and VERCEL_SETUP_PROJECT on the host), the same save sets the pair on the
// Vercel project for Production and redeploys it (src/server/vercel-env.ts). That token is used once and dropped.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appPassword } from "../app-password.ts";
import type { Fetch } from "../http.ts";
import { linkHash, storeSecrets, usedLinks } from "./secrets.ts";
import { setVercelTurso } from "./vercel-env.ts";

type Env = Record<string, string | undefined>;

export const SETUP_PATH = "/setup/turso";
const FORM_TTL_MS = 15 * 60_000;
const TOKEN_MAX = 2_048;
const URL_RE = /^(libsql|https):\/\/[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i;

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

/** A POST from this site's own page. Behind a proxy (Ample) the request URL is the inner one, so the browser's Origin is
 * compared with the host the browser asked for (X-Forwarded-Host, else Host), after the browser's own Sec-Fetch-Site. */
export function sameSite(req: Request, url: URL): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site === "same-origin") return true;
  if (site === "cross-site" || site === "same-site") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const asked = (req.headers.get("x-forwarded-host")?.split(",")[0] || req.headers.get("host") || url.host).trim().toLowerCase();
  return host === asked;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Tradespace: history database</title><style>body{font:16px system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;color:#ddd;background:#111}label{display:block;margin-top:.8rem;color:#bbb}input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin:.3rem 0;border-radius:6px;border:1px solid #444;background:#1b1b1b;color:#eee}button{background:#2d5bd7;border:0;cursor:pointer;margin-top:1rem}p{color:#aaa}</style></head><body>${body}</body></html>`,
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

export interface SetupPageDeps {
  env: Env;
  /** Called after a save (the monolith restarts itself here so the history store reads the values from boot). */
  onStored?: () => void;
  now?: () => number;
  fetch?: Fetch;
}

/** The setup page. Returns null for any other path. */
export function setupPage(d: SetupPageDeps): (req: Request) => Promise<Response | null> {
  const forms = new Map<string, number>();
  const now = d.now ?? Date.now;

  /** The temporary link's token when this request carries a valid, unexpired, unused one. */
  const linkOf = (url: URL): string | null => {
    const want = d.env.SERVER_SETUP_LINK?.trim() ?? "";
    const until = Date.parse(d.env.SERVER_SETUP_LINK_UNTIL?.trim() ?? "");
    const got = url.searchParams.get("link") ?? "";
    if (want.length < 24 || !Number.isFinite(until) || now() >= until || !got || !eq(got, want)) return null;
    return usedLinks(d.env).includes(linkHash(want)) ? null : want;
  };

  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== SETUP_PATH) return null;
    const password = appPassword(d.env);
    if (!password) return page("<h1>Off</h1><p>Set APP_PASSWORD on the server first.</p>", 503);
    const link = linkOf(url);
    if (url.searchParams.has("link") && !link) return page("<h1>Link expired</h1><p>This link has expired or was already used. Ask for a new one.</p>", 410);
    if (!link && !basicOk(req, password)) return page("<h1>Sign in</h1><p>Use the site password (any user name).</p>", 401, { "www-authenticate": 'Basic realm="tradespace owner", charset="UTF-8"' });
    for (const [t, exp] of forms) if (exp < now()) forms.delete(t);
    const self = link ? `${SETUP_PATH}?link=${encodeURIComponent(link)}` : SETUP_PATH;
    const isSet = !!(d.env.TURSO_DATABASE_URL?.trim() && d.env.TURSO_AUTH_TOKEN?.trim());

    if (req.method === "GET" || req.method === "HEAD") {
      const token = randomBytes(24).toString("base64url");
      forms.set(token, now() + FORM_TTL_MS);
      return page(
        `<h1>History database</h1><p>Paste the Turso database's address and its token. Both are stored encrypted on the server's disk and never shown again.${isSet ? " This replaces the ones saved before." : ""}</p>` +
          `<form method="post" action="${esc(self)}" autocomplete="off"><input type="hidden" name="t" value="${esc(token)}">` +
          `<label for="u">Database address</label><input id="u" type="text" name="url" required maxlength="300" autocomplete="off" spellcheck="false" placeholder="libsql://tradespace-history-….turso.io" autofocus>` +
          `<label for="k">Token</label><input id="k" type="password" name="token" required maxlength="${TOKEN_MAX}" autocomplete="off" placeholder="TURSO_AUTH_TOKEN">` +
          (d.env.VERCEL_SETUP_PROJECT?.trim() ? `<label for="v">Vercel token (optional: sets both on Vercel too; used once, never saved)</label><input id="v" type="password" name="vercel" maxlength="${TOKEN_MAX}" autocomplete="off" placeholder="from vercel.com/account/tokens">` : "") +
          `<button type="submit">Save</button></form>`,
      );
    }
    if (req.method !== "POST") return page("<h1>Not allowed</h1>", 405);
    if (!sameSite(req, url)) return page("<h1>Refused</h1><p>Wrong origin.</p>", 403);
    const f = new URLSearchParams(await req.text());
    const t = f.get("t") ?? "";
    if (!forms.has(t)) return page(`<h1>Expired</h1><p>Open <a href="${esc(self)}">the page</a> again.</p>`, 400);
    forms.delete(t);
    const dbUrl = (f.get("url") ?? "").trim();
    const token = (f.get("token") ?? "").trim();
    if (!URL_RE.test(dbUrl)) return page(`<h1>Not saved</h1><p>The address should look like libsql://name-org.turso.io. <a href="${esc(self)}">Try again</a>.</p>`, 400);
    if (!token || token.length > TOKEN_MAX || /\s/.test(token)) return page(`<h1>Not saved</h1><p>The token was empty or not one line. <a href="${esc(self)}">Try again</a>.</p>`, 400);
    const vercelToken = (f.get("vercel") ?? "").trim();
    if (vercelToken && (vercelToken.length > TOKEN_MAX || /\s/.test(vercelToken))) return page(`<h1>Not saved</h1><p>The Vercel token was not one line. <a href="${esc(self)}">Try again</a>.</p>`, 400);
    storeSecrets(d.env, { TURSO_DATABASE_URL: dbUrl, TURSO_AUTH_TOKEN: token }, link ?? undefined);
    d.env.TURSO_DATABASE_URL = dbUrl;
    d.env.TURSO_AUTH_TOKEN = token;
    const vercel = vercelToken ? await setVercelTurso(d.env, vercelToken, { url: dbUrl, token }, d.fetch) : null;
    d.onStored?.();
    const vercelLine = vercel ? `<p>Vercel: ${esc(vercel.note)}.</p>` : "";
    return page(`<h1>Saved</h1><p>Both are stored encrypted on this server. It restarts in a few seconds and starts writing history to Turso.</p>${vercelLine}<p>You can close this page.</p>`);
  };
}
