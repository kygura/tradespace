import { describe, expect, test } from "bun:test";
import { calendar, eventState, macroEvents, narrativesFor, parseEventsFile, type CalEvent } from "../src/intel/events.ts";
import { outlierWindows, windowsBlock, windowsNow } from "../src/intel/windows.ts";
import { cell, sessionsReport, tagBars, replayRates } from "../src/intel/sessions-measure.ts";
import { deskWindowsBlock, entryGate } from "../src/desk/windows.ts";
import { sizeOpen } from "../src/desk/risk.ts";
import { loadAccounts } from "../src/desk/rules.ts";
import type { AccountState, DeskAccount, Intent } from "../src/desk/types.ts";
import { DEFAULT_WINDOW_WAKE, dueWindows, parseWindowWake, windowItems } from "../src/watch/windows.ts";
import { parseConfig } from "../src/watch/config.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";
import type { Narrative } from "../src/watch/narratives.ts";
import type { Bar } from "../src/types.ts";

const T = (iso: string) => Date.parse(iso);
const M = 60_000;
const H = 60 * M;
const ev = (o: Partial<CalEvent> = {}): CalEvent => ({ id: "x-1", name: "X", kind: "other", t: T("2026-12-10T13:30Z"), impact: "high", source: "events.json", ...o });

describe("event calendar", () => {
  test("macro releases at their US Eastern times, in UTC", () => {
    const all = macroEvents();
    const iso = (id: string) => new Date(all.find((e) => e.id === id)!.t).toISOString();
    expect(iso("cpi-2026-12-10")).toBe("2026-12-10T13:30:00.000Z");
    expect(iso("nfp-2026-12-04")).toBe("2026-12-04T13:30:00.000Z");
    expect(iso("fomc-2026-12-09")).toBe("2026-12-09T19:00:00.000Z");
    expect(iso("cpi-2026-07-14")).toBe("2026-07-14T12:30:00.000Z"); // EDT
    expect(all.every((e) => e.impact === "high")).toBe(true);
  });

  test("radar/events.json: good entries kept, bad ones named, the file wins on an id", () => {
    const p = parseEventsFile(JSON.stringify({ events: [
      { id: "ecb-2026-12-17", name: "ECB decision", kind: "ecb", at: "2026-12-17T13:15:00Z", impact: "high" },
      { id: "boj", name: "BoJ", at: "2027-01-22T03:00:00Z", impact: "high", approx: true },
      { id: "Bad Id", name: "x", at: "2026-12-17T13:15:00Z", impact: "high" },
      { id: "no-tz", name: "x", at: "2026-12-17T13:15:00", impact: "high" },
      { id: "imp", name: "x", at: "2026-12-17T13:15:00Z", impact: "huge" },
    ] }));
    expect(p.events.map((e) => e.id)).toEqual(["ecb-2026-12-17", "boj"]);
    expect(p.events[1]!).toMatchObject({ kind: "other", approx: true });
    expect(p.dropped).toHaveLength(3);
    expect(parseEventsFile("{").dropped[0]).toStartWith("file:");
    const c = calendar([ev({ id: "cpi-2026-12-10", name: "CPI moved", t: T("2026-12-11T13:30Z") })]);
    expect(c.filter((e) => e.id === "cpi-2026-12-10")).toHaveLength(1);
    expect(c.find((e) => e.id === "cpi-2026-12-10")!.name).toBe("CPI moved");
    expect(c.every((e, i) => !i || c[i - 1]!.t <= e.t)).toBe(true);
  });

  test("the repo's radar/events.json parses clean", async () => {
    const p = parseEventsFile(await Bun.file("radar/events.json").text());
    expect(p.dropped).toEqual([]);
    expect(p.events.length).toBeGreaterThan(0);
  });

  test("high impact: heightened T-60m..T+120m, blackout T-30m..T+15m", () => {
    const e = ev();
    const at = (min: number) => eventState(e.t + min * M, [e]);
    expect(at(-61).active).toEqual([]);
    expect(at(-60).active[0]).toMatchObject({ phase: "pre", blackout: false });
    expect(at(-31).blackout).toBeNull();
    expect(at(-30).blackout).toMatchObject({ id: "x-1", until: e.t + 15 * M });
    expect(at(0).active[0]!.phase).toBe("post");
    expect(at(14).blackout).not.toBeNull();
    expect(at(15).blackout).toBeNull();
    expect(at(119).active).toHaveLength(1);
    expect(at(120).active).toEqual([]);
    expect(at(-25).active[0]!.text).toBe("X (high) in 25m");
  });

  test("medium impact has a window and no blackout; next lists what is ahead", () => {
    const e = ev({ impact: "medium", approx: true });
    expect(eventState(e.t - 10 * M, [e])).toMatchObject({ blackout: null });
    expect(eventState(e.t - 10 * M, [e]).active[0]!.text).toBe("X (medium, time approx) in 10m");
    expect(eventState(e.t - 31 * M, [e]).active).toEqual([]);
    expect(eventState(e.t - 5 * H, [e]).next.map((x) => x.id)).toEqual(["x-1"]);
    expect(eventState(e.t - 80 * H, [e]).next).toEqual([]);
  });

  test("narratives whose expectedBy is the event's date", () => {
    const n = (slug: string, expectedBy: string, status: Narrative["status"] = "open") => ({ slug, title: slug, status, outcome: "", odds: 0.5, assets: [], tells: [], expectedBy }) as unknown as Narrative;
    expect(narrativesFor(ev(), [n("a", "2026-12-10"), n("b", "2026-12-11"), n("c", "2026-12-10", "resolved")]).map((x) => x.slug)).toEqual(["a"]);
  });
});

describe("volatility windows: one vocabulary", () => {
  const sig = (kind: string, t: string, coin = "BTC") => ({ kind, coin, t, severity: "high", text: `${coin} ${kind}` });

  test("outliers: move_2sigma, liq_burst and oi_drop open a 60-minute window; other kinds do not", () => {
    const now = T("2026-12-03T06:00Z");
    const w = outlierWindows([sig("move_2sigma", "2026-12-03T05:20:00Z"), sig("liq_burst", "2026-12-03T04:59:00Z"), sig("oi_drop", "2026-12-03T05:50:00Z", "ETH"), sig("funding_extreme", "2026-12-03T05:55:00Z")], now);
    expect(w.map((x) => x.label)).toEqual(["ETH OI shock", "BTC sigma move"]);
    expect(w[1]!.text).toStartWith("BTC sigma move 40m ago (high)");
    // queue items carry `ts`, not `t`
    expect(outlierWindows([{ kind: "liq_burst", coin: "SOL", ts: "2026-12-03T05:30:00Z", severity: "medium", text: "" }], now)[0]!.label).toBe("SOL liquidation flush");
  });

  test("state: event over outlier over session over quiet", () => {
    const cpi = ev({ id: "cpi-2026-12-10", name: "US CPI", kind: "cpi" });
    expect(windowsNow(T("2026-12-10T11:00Z"), { events: [cpi] }).state).toBe("quiet");
    expect(windowsNow(T("2026-12-10T14:20Z"), { events: [] }).state).toBe("session");
    expect(windowsNow(T("2026-12-10T14:20Z"), { events: [], signals: [sig("move_2sigma", "2026-12-10T14:00:00Z")] }).state).toBe("outlier");
    const w = windowsNow(T("2026-12-10T13:10Z"), { events: [cpi], signals: [sig("move_2sigma", "2026-12-10T13:00:00Z")] });
    expect(w.state).toBe("event");
    expect(w.blackout).toMatchObject({ name: "US CPI", until: "2026-12-10T13:45Z" });
    expect(w.lines[1]).toBe("no new manual entries: US CPI in 20m, blackout until 2026-12-10T13:45Z");
    expect(w.next[0]).toMatchObject({ kind: "event", label: "US CPI" });
    expect(windowsBlock(w)).toContain("## Volatility windows (UTC)");
  });
});

describe("desk: the entry gate", () => {
  const accts = loadAccounts("test/fixtures/desk-accounts.json");
  const a10 = accts.find((a) => a.id === "breakout-10k-pro")!;
  const st = (a: DeskAccount): AccountState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "" });
  const open: Extract<Intent, { kind: "open" }> = { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90000, stop: 89000, targets: [93000], reason: "t" };
  const cpi = ev({ id: "cpi-2026-12-10", name: "US CPI", kind: "cpi" });

  test("the Breakout accounts have the blackout off: priced-in releases are positioned before and after", () => {
    expect(a10.policy.eventBlackout).toBe(false);
  });

  test("inside a blackout an account with eventBlackout refuses a new open; outside it sizes as before", () => {
    const on: DeskAccount = { ...a10, policy: { ...a10.policy, eventBlackout: true } };
    const g = entryGate(cpi.t - 10 * M, [cpi]);
    expect(g.blackout).toStartWith("event blackout: no new manual entries: US CPI in 10m");
    const r = sizeOpen(on, st(on), open, {}, undefined, g);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(g.blackout!);
    const plain = sizeOpen(on, st(on), open);
    const after = sizeOpen(on, st(on), open, {}, undefined, entryGate(cpi.t + 30 * M, [cpi]));
    expect(after.ok).toBe(true);
    expect(after.qty).toBe(plain.qty);
    expect(after.warnings.some((w) => w.startsWith("event window: US CPI (high) 30m ago (release bars measured 2.32x"))).toBe(true);
  });

  test("an account without eventBlackout (the repo's accounts) only gets the warning", () => {
    const r = sizeOpen(a10, st(a10), open, {}, undefined, entryGate(cpi.t - 10 * M, [cpi]));
    expect(r.ok).toBe(true);
  });

  test("session and outlier warnings; outliers only on the ticket's coin", () => {
    const now = T("2026-12-03T14:20Z");
    const sig = [{ kind: "move_2sigma", coin: "ETH", t: "2026-12-03T14:00:00Z", severity: "high", text: "ETH -3%" }];
    const g = entryGate(now, [], { coin: "BTC", signals: sig });
    expect(g.blackout).toBeNull();
    expect(g.warnings).toEqual(["session window: US open (NYSE) in 10m (that hour measured 1.78x a weekday off-window hour's range)"]);
    expect(entryGate(now, [], { coin: "ETH", signals: sig }).warnings).toHaveLength(2);
    expect(deskWindowsBlock(g.windows)).toContain("A scheduled release is never a reason on its own to skip a setup");
  });
});

describe("watch: window items and the wake", () => {
  const cpi = ev({ id: "cpi-2026-12-10", name: "US CPI", kind: "cpi" });

  test("session items at the window start (T-15m) for the configured edges, within the grace", () => {
    const at = (iso: string) => dueWindows(T(iso), []).map((x) => x.key);
    expect(at("2026-12-03T14:14Z")).toEqual([]);
    expect(at("2026-12-03T14:15Z")).toEqual(["nyse-open|2026-12-03T14:30Z|pre"]);
    expect(at("2026-12-03T14:24Z")).toEqual(["nyse-open|2026-12-03T14:30Z|pre"]);
    expect(at("2026-12-03T14:25Z")).toEqual([]);
    expect(at("2026-12-03T00:00Z")).toEqual([]); // Tokyo is not a wake edge by default
    expect(dueWindows(T("2026-12-03T23:45Z"), [], { ...DEFAULT_WINDOW_WAKE, sessions: ["tokyo-open"] }).map((x) => x.key)).toEqual(["tokyo-open|2026-12-04T00:00Z|pre"]);
    expect(dueWindows(T("2026-12-06T22:45Z"), []).map((x) => x.key)).toEqual(["cme-open|2026-12-06T23:00Z|pre"]);
  });

  test("high release: one item at T-60m and one when the blackout ends (T+15m)", () => {
    expect(dueWindows(cpi.t - 60 * M, [cpi]).map((x) => [x.key, x.severity])).toEqual([["cpi-2026-12-10|pre", "high"]]);
    expect(dueWindows(cpi.t + 15 * M, [cpi]).map((x) => x.key)).toEqual(["cpi-2026-12-10|post"]);
    expect(dueWindows(cpi.t, [cpi])).toEqual([]);
    expect(dueWindows(cpi.t - 60 * M, [cpi], { ...DEFAULT_WINDOW_WAKE, events: [] })).toEqual([]);
  });

  test("items: once per key, no session item in quiet hours, release items always", () => {
    const now = T("2026-12-03T14:15Z");
    const a = windowItems(now, []);
    expect(a.items[0]).toMatchObject({ kind: "window", severity: "medium", coin: "", id: "window|nyse-open|2026-12-03T14:30Z|pre" });
    expect(a.items[0]!.text).toBe("session window: US open (NYSE) in 15m (window to 15:30Z)");
    expect(windowItems(now, [], { sent: new Set(a.keys) }).items).toEqual([]);
    expect(windowItems(now, [], { quiet: true }).items).toEqual([]);
    expect(windowItems(cpi.t - 60 * M, [cpi], { quiet: true }).items).toHaveLength(1);
  });

  test("a fresh window item wakes past the floor, not the gap; in quiet hours only a high one", () => {
    const cfg = wakeConfig({});
    const now = T("2026-12-03T14:15Z");
    const items = windowItems(now, []).items;
    expect(queueWake(items, now, now - 20 * M, cfg)).toMatchObject({ wake: true, reason: "volatility window" });
    expect(queueWake(items, now, now - 5 * M, cfg).wake).toBe(false);
    const night = T("2026-12-04T02:00Z"); // 02:00 Canary
    const hi = windowItems(night, [ev({ t: night + 60 * M })], { quiet: true }).items;
    expect(queueWake(hi, night, night - 20 * M, cfg)).toMatchObject({ wake: true, reason: "volatility window", quiet: true });
    const med = items.map((x) => ({ ...x, ts: new Date(night).toISOString() }));
    expect(queueWake(med, night, night - 20 * M, cfg).wake).toBe(false);
    // carried once: no second wake on it
    expect(queueWake(items.map((x) => ({ ...x, wakes: 1 })), now, now - 20 * M, cfg).reason).not.toBe("volatility window");
  });

  test("radar/config.json wake.windows", () => {
    expect(parseConfig(JSON.stringify({ wake: { windows: { sessions: ["tokyo-open"], events: ["high", "medium"] } } })).config.wake.windows).toEqual({ sessions: ["tokyo-open"], events: ["high", "medium"] });
    const bad: string[] = [];
    expect(parseWindowWake({ sessions: ["nyse"], events: ["huge"], graceMin: 0 }, bad)).toEqual({});
    expect(bad).toEqual(["wake.windows.sessions", "wake.windows.events", "wake.windows.graceMin"]);
  });
});

describe("measurement", () => {
  // 30 days of flat 1h bars, with a wider range and more volume in the bar holding each NYSE open.
  const start = T("2026-10-05T00:00Z");
  const bars: Bar[] = Array.from({ length: 30 * 24 }, (_, i) => {
    const t = start + i * H;
    const d = new Date(t);
    const wd = d.getUTCDay() % 6 !== 0;
    const open = wd && d.getUTCHours() === (t < T("2026-11-02T00:00Z") ? 13 : 14);
    const r = open ? 3 : 1;
    return { t, o: 100, h: 100 + r / 2, l: 100 - r / 2, c: 100 + (i % 2 ? 0.01 : -0.01), v: open ? 300 : 100 };
  });

  test("the edge bar stands out; the off-window baseline is 1", () => {
    const tags = tagBars("BTC", bars, []);
    expect(tags.length).toBe(bars.length - 168);
    const r = sessionsReport(tags);
    const nyse = r.edges.find((e) => e.id === "nyse-open")!;
    expect(nyse.utcHours).toBe("13h/14h");
    expect(nyse.bar.range.mean).toBeCloseTo(3, 1);
    expect(r.overview[1]!.cell.range.mean).toBeCloseTo(1, 1);
    expect(nyse.bar.vol.mean).toBeCloseTo(3, 1);
    expect(cell([]).n).toBe(0);
  });

  test("replay rates per 100 hours by class of time", () => {
    const from = T("2026-12-07T00:00Z");
    const rows = replayRates([{ at: T("2026-12-07T14:40Z"), kind: "move_2sigma", severity: "high" }, { at: T("2026-12-07T10:00Z"), kind: "move_2sigma", severity: "medium" }], from, from + 7 * 24 * H, []);
    const by = Object.fromEntries(rows.map((x) => [x.label, x]));
    expect(by["weekday, in a session window"]!.events).toBe(1);
    expect(by["weekday, off every window"]!.events).toBe(1);
    expect(rows.reduce((t, x) => t + x.hours, 0)).toBe(7 * 24);
  });
});
