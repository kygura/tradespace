// Branch calendar (src/branches/calendar.ts): the window applied to a branch, the backtest branches it offers, and the
// route that runs one.
import { describe, expect, test } from "bun:test";
import { backtestBranches, CALENDAR_FROM, calendarTo, windowConfig } from "../src/branches/calendar.ts";
import type { BranchConfig } from "../src/branches/config.ts";
import type { DailyClose } from "../src/branches/sim.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2027-03-04T09:00:00Z");
const base: BranchConfig = { startDate: "2024-06-01", initialCapitalUsd: 1000, allocations: [{ coin: "BTC", weightPct: 100 }], rebalance: "none" };

describe("windowConfig", () => {
  test("a start before the window opens on Jan 1 2025 holding what the last earlier move bought; it ends today, whatever the year", () => {
    const c = windowConfig({
      ...base,
      endDate: "2025-03-01",
      rollingWindowDays: 90,
      scenario: { horizonDays: 30, paths: 10, assumptions: [] },
      schedule: [
        { date: "2025-02-01", allocations: [{ coin: "USDC", weightPct: 100 }] },
        { date: "2024-09-01", allocations: [{ coin: "ETH", weightPct: 100 }] },
      ],
    }, NOW);
    expect(c.startDate).toBe(CALENDAR_FROM);
    expect(c.endDate).toBe("2027-03-04");
    expect(c.allocations).toEqual([{ coin: "ETH", weightPct: 100 }]);
    expect(c.schedule).toEqual([{ date: "2025-02-01", allocations: [{ coin: "USDC", weightPct: 100 }] }]);
    expect(c.rollingWindowDays).toBe(0);
    expect(c.scenario).toBeUndefined();
  });

  test("a start inside the window stays; a move whose fill window straddles the start fills from the start", () => {
    expect(windowConfig({ ...base, startDate: "2025-01-02" }, NOW).startDate).toBe("2025-01-02");
    const c = windowConfig({ ...base, schedule: [{ date: "2024-12-20", until: "2025-01-20", at: "high", allocations: [{ coin: "USDC", weightPct: 100 }] }] }, NOW);
    expect(c.allocations).toEqual(base.allocations);
    expect(c.schedule![0]!.date).toBe(CALENDAR_FROM);
    expect(c.schedule![0]!.until).toBe("2025-01-20");
  });
});

test("the four 2025 flip branches load, calendar timing first", () => {
  const b = backtestBranches();
  expect(b.map((x) => x.id)).toEqual(["backtest:flip-calendar", "backtest:flip-cap-fixed", "backtest:flip-cap-half", "backtest:flip-hindsight"]);
  expect(b[0]!.config.initialCapitalUsd).toBe(2_500_000);
});

describe("calendar route", () => {
  // Daily closes from Dec 31 2024 to Dec 19 2026: a slow climb for every coin.
  const start = Date.parse("2024-12-31");
  const end = Date.parse("2026-12-19");
  const series = (p0: number): DailyClose[] => Array.from({ length: (end - start) / DAY + 1 }, (_, i) => ({ ts: start + i * DAY, c: p0 * (1 + i * 0.001) }));
  const fixture = { BTC: series(90_000), ETH: series(3_000), SOL: series(200), HYPE: series(20) };
  const app = () => createApp({ env: {}, journal: new Journal(new MemoryKv()), loadCandlesFn: async () => ({ candles: fixture, notes: [] }) });
  const call = (f: (r: Request) => Promise<Response>, method: string, path: string, body?: unknown) =>
    f(new Request("http://x" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  test("lists backtest and saved branches, runs one over the window, flat after its last move", async () => {
    const f = app();
    await call(f, "POST", "/api/branches", { name: "All BTC", config: base });
    const list = await call(f, "GET", "/api/branches/calendar");
    expect(list.status).toBe(200);
    expect(list.body.map((o: any) => o.source)).toEqual(["backtest", "backtest", "backtest", "backtest", "saved"]);

    const run = await call(f, "POST", "/api/branches/calendar", { id: "backtest:flip-calendar" });
    expect(run.status).toBe(200);
    expect(run.body.config.startDate).toBe("2025-01-02");
    expect([run.body.config.endDate, run.body.to]).toEqual([calendarTo(Date.now()), calendarTo(Date.now())]);
    expect(run.body.monthly[0].month).toBe("2025-01");
    expect(run.body.monthly.at(-1).month).toBe("2026-12");
    expect(run.body.moves.at(-1).date).toBe("2025-09-30");
    // All in USDC from Sep 30 2025: the value no longer moves.
    const after = run.body.equity.filter((p: any) => p.ts > Date.parse("2025-10-01"));
    expect(new Set(after.map((p: any) => Math.round(p.value))).size).toBe(1);

    const saved = await call(f, "POST", "/api/branches/calendar", { id: list.body[4].id });
    expect(saved.body.config.startDate).toBe(CALENDAR_FROM);
    expect((await call(f, "POST", "/api/branches/calendar", { id: "nope" })).status).toBe(404);
  });
});
