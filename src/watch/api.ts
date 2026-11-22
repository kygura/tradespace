// The watch's read interface: a small authenticated HTTP API on the service itself, so any reader (a Claude routine,
// the desk, a script) can hook up to it instead of keeping its own copy. Read only: zones, config and profiles are
// changed on the control branch, never here.
//
//   GET /healthz                       no auth; 200 while ticks are fresh, 503 when the last one is older than 3 intervals
//   GET /v1/snapshot                   the latest tick: coins, regime, cooldowns, venue health, wake decision
//   GET /v1/events?since=&coin=&min=&limit=   the event log (7 days), newest first
//   GET /v1/history?coin=&hours=       compact per-tick rows, 48 hours, oldest first
//   GET /v1/control                    zones, effective config and account profiles in use, with what was dropped
//
// Every /v1 route wants `Authorization: Bearer <RADAR_API_TOKEN>`. Without the token set, /v1 answers 503: the API is
// off rather than open.
import type { HistoryRow } from "./history.ts";
import type { RadarEvent, Severity } from "./types.ts";

export type ApiSource = {
  latest: () => (Record<string, unknown> & { generatedAt: string }) | null;
  events: () => RadarEvent[];
  history: () => HistoryRow[];
  control: () => Record<string, unknown>;
};

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/** Compare without leaking the token's length or prefix through timing. */
export function sameToken(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function createApi(src: ApiSource, opts: { token: string | undefined; intervalMs: number; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const token = opts.token?.trim();
  return (req: Request): Response => {
    const url = new URL(req.url);
    if (req.method !== "GET") return json({ error: "read only" }, 405);
    if (url.pathname === "/healthz") {
      const l = src.latest();
      const age = l ? now() - Date.parse(l.generatedAt) : null;
      const ok = age != null && age <= 3 * opts.intervalMs;
      return json({ ok, lastTick: l?.generatedAt ?? null, ageSec: age == null ? null : Math.round(age / 1000) }, ok ? 200 : 503);
    }
    if (!url.pathname.startsWith("/v1/")) return json({ error: "not found" }, 404);
    if (!token) return json({ error: "API off: set RADAR_API_TOKEN" }, 503);
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7).trim(), token)) return json({ error: "unauthorized" }, 401);

    switch (url.pathname) {
      case "/v1/snapshot": {
        const l = src.latest();
        return l ? json(l) : json({ error: "no tick yet" }, 503);
      }
      case "/v1/events": {
        const since = Date.parse(url.searchParams.get("since") ?? "");
        const coin = url.searchParams.get("coin")?.toUpperCase();
        const min = url.searchParams.get("min") as Severity | null;
        const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get("limit")) || 200));
        const out = src
          .events()
          .filter((e) => (Number.isFinite(since) ? Date.parse(e.t) > since : true))
          .filter((e) => (coin ? e.coin === coin : true))
          .filter((e) => (min && min in RANK ? RANK[e.severity] >= RANK[min] : true))
          .slice(0, limit);
        return json({ events: out });
      }
      case "/v1/history": {
        const coin = url.searchParams.get("coin")?.toUpperCase();
        const hours = Math.min(48, Math.max(1, Number(url.searchParams.get("hours")) || 24));
        const from = now() - hours * 3_600_000;
        return json({ rows: src.history().filter((r) => Date.parse(r.t) >= from && (coin ? r.coin === coin : true)) });
      }
      case "/v1/control":
        return json(src.control());
      default:
        return json({ error: "not found" }, 404);
    }
  };
}
