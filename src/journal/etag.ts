// Conditional GETs for the signed-in page's polls. A poll that finds nothing new costs one small version read and
// answers 304 with no body, instead of reading and sending the whole document again.
//
// The routes are private (session cookie), so never `public` or `s-maxage`: Vercel's CDN doesn't key on the cookie.
// Instead `ETag` with `Cache-Control: private, no-cache`: the browser keeps the body, sends If-None-Match on the next
// fetch, and turns a 304 back into the kept body for the page (fetch's default cache mode, web/src/lib/api.ts).
//
// A tag is a hash of what the body depends on (store versions, the query, the build), and optionally the time it stops
// being true (`until`, ms): a body with a time in it (a proposal that expires, a thesis document that becomes due) is
// tagged with the first moment it would read differently, and a tag past it never matches. Read the versions before
// the documents: a body newer than its tag only costs one more full read; a tag newer than its body would hide a write.
import { createHash } from "node:crypto";

type Env = Record<string, string | undefined>;

export const PRIVATE_REVALIDATE = "private, no-cache";

const BOOT = Date.now().toString(36);
/** The deployment: a new build may answer the same data differently. Vercel names it; elsewhere the process start. */
export const buildId = (env: Env) => env.VERCEL_DEPLOYMENT_ID?.trim() || env.VERCEL_GIT_COMMIT_SHA?.trim() || BOOT;

/** The hash part of a tag. */
export const tagHash = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 22);

/** A weak ETag for these parts, valid until `until` (ms) when given. */
export function etag(parts: readonly unknown[], until?: number | null): string {
  const u = until != null && Number.isFinite(until) ? "." + Math.floor(until).toString(36) : "";
  return `W/"${tagHash(parts)}${u}"`;
}

/** The opaque values an If-None-Match header names, weak or strong. */
function named(h: string): string[] {
  return [...h.matchAll(/(?:W\/)?"([^"]*)"/g)].map((m) => m[1]!);
}

/** A 304 when the request's If-None-Match names a tag for these parts that is still valid at `now`; null otherwise. */
export function notModified(req: Request, parts: readonly unknown[], now = Date.now()): Response | null {
  const h = req.headers.get("if-none-match");
  if (!h) return null;
  const hash = tagHash(parts);
  for (const v of named(h)) {
    const [hh, u] = v.split(".");
    if (hh !== hash) continue;
    if (u !== undefined) {
      const until = parseInt(u, 36);
      if (!Number.isFinite(until) || now >= until) continue;
    }
    return new Response(null, { status: 304, headers: { etag: `W/"${v}"`, "cache-control": PRIVATE_REVALIDATE } });
  }
  return null;
}

/** Tags a 200: ETag for these parts, and private revalidation in place of no-store. Errors are left as they are. */
export function withEtag(res: Response, parts: readonly unknown[], until?: number | null): Response {
  if (res.status !== 200) return res;
  res.headers.set("etag", etag(parts, until));
  res.headers.set("cache-control", PRIVATE_REVALIDATE);
  return res;
}

/** The earliest of these times still after `now`, or null: the `until` of a body that changes at each of them. */
export function nextAfter(times: Iterable<number | null | undefined>, now: number): number | null {
  let best: number | null = null;
  for (const t of times) if (t != null && Number.isFinite(t) && t > now && (best == null || t < best)) best = t;
  return best;
}

/** A query string as stable tag input: sorted pairs, without Vercel's rewrite parameter. */
export const queryPart = (url: string) =>
  [...new URL(url).searchParams]
    .filter(([k]) => k !== "__path")
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y));
