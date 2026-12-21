// FRED series through a Vercel Function pinned to Frankfurt (vercel.json "regions"). FRED's Akamai edge refuses
// datacenter addresses on and off (Ample's and Vercel's alike, Dec 2026), so the desk reads FRED here
// (MACRO_FRED_FEED_URL, src/macro.ts fetchFred). With FRED_API_KEY set on the Vercel project it uses FRED's official
// API, else fredgraph's keyless CSV; up to three tries with backoff either way. One series per call, answered as the
// same CSV fredgraph serves; the edge keeps each answer for an hour (the series print daily at most).
//
//   GET /api/fredfeed?id=DGS10&cosd=2025-11-01 → observation_date,DGS10\n2025-11-03,4.11\n...
import { FRED_ID, FetchError, errDetail, errStatus, fetchFredApi, fetchFredDirect, fredCsv, type Point } from "../src/macro.ts";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TRIES = 3;
const BACKOFF_MS = [1_000, 2_500];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (body: string, status: number, cache: string) =>
  new Response(body, { status, headers: { "content-type": "text/csv; charset=utf-8", "cache-control": cache } });

/** Worth another try: Akamai's 403, a rate limit, a 5xx, a stall or a dropped connection. Not a 400 (bad id or key). */
const retryable = (e: unknown) => {
  const s = errStatus(e);
  return s === 403 || s === 429 || s === "timeout" || s === "error" || (typeof s === "number" && s >= 500);
};

async function fetchSeries(id: string, cosd: string): Promise<Point[]> {
  const key = process.env.FRED_API_KEY?.trim();
  let last: unknown;
  for (let i = 0; i < TRIES; i++) {
    try {
      return key ? await fetchFredApi(fetch, id, cosd, key, 8_000) : await fetchFredDirect(fetch, id, cosd, 8_000);
    } catch (e) {
      last = e;
      if (!retryable(e) || i === TRIES - 1) break;
      await sleep(BACKOFF_MS[i] ?? 2_500);
    }
  }
  throw last ?? new FetchError("error", "no attempt");
}

async function handle(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const id = q.get("id") ?? "";
  const cosd = q.get("cosd") ?? "";
  if (!FRED_ID.test(id) || !ISO_DATE.test(cosd)) return text("id (FRED series id) and cosd (YYYY-MM-DD) required\n", 400, "no-store");
  const via = process.env.FRED_API_KEY?.trim() ? "api" : "fredgraph";
  try {
    return text(fredCsv(id, await fetchSeries(id, cosd)), 200, "public, s-maxage=3600, stale-while-revalidate=600");
  } catch (e) {
    // The status and our own short reason, never FRED's body (and never the key, which sits in the API's URL).
    return text(`fred ${via} ${errStatus(e)}: ${e instanceof FetchError ? e.message : errDetail(e).replace(/api_key=\S+/g, "api_key=…")}\n`, 502, "no-store");
  }
}

Bun.serve({ fetch: handle });
