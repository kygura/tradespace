// FRED's fredgraph CSV through a Vercel Function pinned to Frankfurt (vercel.json "regions"). FRED's Akamai edge
// answers Ample's address with 403 on and off, so the desk reads FRED here (MACRO_FRED_FEED_URL, src/macro.ts
// fetchFred). Public data only: no key, no store. One series per call, the same CSV fredgraph serves; the edge keeps
// each answer for an hour (the series print daily at most), so the desk's 23-series burst rarely reaches FRED.
//
//   GET /api/fredfeed?id=DGS10&cosd=2025-11-01 → observation_date,DGS10\n2025-11-03,4.11\n...
import { FRED_ID, errDetail, errStatus, fetchFredDirect, fredCsv } from "../src/macro.ts";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const text = (body: string, status: number, cache: string) =>
  new Response(body, { status, headers: { "content-type": "text/csv; charset=utf-8", "cache-control": cache } });

async function handle(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const id = q.get("id") ?? "";
  const cosd = q.get("cosd") ?? "";
  if (!FRED_ID.test(id) || !ISO_DATE.test(cosd)) return text("id (FRED series id) and cosd (YYYY-MM-DD) required\n", 400, "no-store");
  try {
    const points = await fetchFredDirect(fetch, id, cosd, 20_000);
    return text(fredCsv(id, points), 200, "public, s-maxage=3600, stale-while-revalidate=600");
  } catch (e) {
    // The status and our own short reason, never FRED's body.
    return text(`fred ${errStatus(e)}: ${errDetail(e)}\n`, 502, "no-store");
  }
}

Bun.serve({ fetch: handle });
