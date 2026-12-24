// The public relay (src/relay/): what it serves to anyone, and that nothing private gets out.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { changeInbox } from "../src/desk/inbox-store.ts";
import type { ManualSetup } from "../src/desk/inbox.ts";
import { ROSTER_KEY } from "../src/desk/roster.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { marketParts, missingOf, publicSetup, RUNS_KEY, SUMMARY_MAX } from "../src/relay/relay.ts";
import { accountWords, LINES_MAX, publicLines } from "../src/relay/scrub.ts";

const KEY = "k".repeat(16) + "0123456789abcdef";
const T0 = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;

const setup = (id: string, at: number, over: Partial<ManualSetup> = {}): ManualSetup =>
  ({
    id, createdAt: new Date(T0).toISOString(), updatedAt: new Date(at).toISOString(), by: "SECRET-by", submitKey: "SECRET-submit", armKey: "SECRET-arm", state: "armed", accounts: ["propr-SECRET1"], coin: "BTC", side: "short",
    orderType: "limit", entries: [48250], stop: 49700, targets: [44650], timeframe: "4h", trigger: { op: "above", level: 48000, SECRET: 1 }, expiresAt: null, maxRiskPct: 0.77, minRR: 2, rationale: "SECRET-rationale", invalidation: "SECRET-invalidation",
    invalidationLevel: 49800, tags: ["SECRET-tag"], annotations: [{ text: "SECRET-note" }], read: { thesis: "SECRET-read" }, hold: { reason: "SECRET-hold" }, preview: { at: "", lines: ["SECRET-qty"] }, needsPreview: false, nearWakeAt: null,
    decision: { accounts: ["SECRET-acct"] }, fired: null, fill: null, close: null, events: [{ what: "SECRET-event" }], timingState: { state: "armed", reason: "SECRET-timing" }, ...over,
  }) as unknown as ManualSetup;

async function desk(o: { setups?: ManualSetup[]; fetch?: typeof fetch } = {}) {
  const kv = new MemoryKv();
  let now = T0;
  if (o.setups) await changeInbox(kv, T0, (d) => ({ doc: { ...d, items: o.setups! }, out: null }));
  const down = o.fetch ?? ((async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
  const app = createApp({ env: { APP_PASSWORD: "pw", AGENT_KEY: KEY, NEWS_FEEDS: "off" }, journal: new Journal(kv), agent: { now: () => now }, snapshot: { fetch: down, now: T0, rubikGapMs: 0 }, tape: { fetch: down, now: T0 }, briefing: { fetch: down, now: T0 } } as Parameters<typeof createApp>[0]);
  return {
    kv, app,
    at: (t: number) => (now = t),
    get: async (q = "") => {
      const r = await app(new Request(`http://x/api/public/relay${q}`));
      return { status: r.status, headers: r.headers, body: (await r.json()) as any };
    },
    save: async (summary: unknown, key: string | null = KEY, extra = {}) => {
      const r = await app(new Request("http://x/api/v1/relay", { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ summary, ...extra }) }));
      return { status: r.status, body: (await r.json()) as any };
    },
  };
}

describe("what a summary line may not hold", () => {
  const keep = [
    "Nothing to act on. Quiet window; next the London open at 08:00 UTC.",
    "- BTC 47,250: short waits for a sweep of 48,000. Limit 48,250, stop 49,700, target 44,650 (2.5R). Off on a 4h close over 48,800.",
    "- ETH 2,910.5: long waits for a 1h close back over 2,880. Limit 2,870, stop 2,790, target 3,120 (3.1R).",
    "- BTC lost 46,000 on the 4h; $64M of longs liquidated, funding 0.012% per 8h.",
    "- Headlines: CPI at 13:30 UTC, risk-off tells 2 of 7, the Fed balance sheet shrank.",
    "- BTC holds the 50K level; past it the breakout is real.",
    "BTC 63,100: long waits for a 1h close over 63,400. Limit 63,200, stop 62,100, target 66,000 (2.5R). Off below 62,000.",
    "- SOL 121.4: long waits for a hold of 118 on the 4h. Limit 119, stop 114.5, target 131 (2.7R). Short waits for a retest of 128.",
    "- BTC up 2.1% today, ETH is down 1.4% on the week.",
    "- BTC held 47,900 and holds the range low; OI rose 4% in 24h.",
    "- Longs liquidated at 46,060; the short pocket is at 48,004.",
    "- Headlines: Nvidia at 21:20 UTC, FOMC next week.",
  ];
  for (const l of keep) test(`kept: ${l.slice(0, 50)}`, () => expect(publicLines(l)).toEqual({ lines: [l], withheld: 0 }));

  const drop = [
    "Propr 10K Pro (nung1btt): 0.12 BTC", "- propr-nung1btt is at 9,950", "Breakout 25K: stop missing", "- On the 10K, place it at 48,250", "Balance 9,812.50 after the stop", "Equity is down 1.2% today", "Room 210 to the daily limit",
    "Limit breach near on the evaluation", "Risk 0.5% on this one", "Risk $50, target 44,650", "- Short 0.12 BTC at 48,250", "- BTC 0.12 at 48,250", "- 12 AVAX at 31.2", "Qty 3.1, stop 49,700", "Size 0.4, entry 48,250", "at 5x", "Lost 120 today",
    "$4,950 left", "9950 USDT free", "BTC position without a stop", "- BTC short filled at 48,250", "Ticket T7K2, expires in 20m", "T7K2 lapses at 14:00", "PnL +1.1%", "approve on the Today page", "key tsk_ab12_x", "Bearer abc", "AGENT_KEY is set",
    "see https://example.com/a", "mail a@b.co", "0x12ab34cd56ef", "id 3f2b8c1a-1234-4abc", "aGVsbG8gd29ybGQgMTIzNDU2Nzg5", "**Account** two is fine", "We hold a BTC short from 61,200", "Holding the BTC short", "BTC short from 61,200", "- BTC: still short, stop 62,100", "In a long on ETH since 2,870", "ETH long at 2,870, stop 2,790", "Already long ETH", "The BTC short is running", "Bought ETH at 2,870",
    "Closed half of the BTC short", "You are short BTC", "The desk is flat", "I'm long SOL", "BTC exposure unchanged", "- Keep the ETH long, stop to 2,900", "Stop on the short moved to break even", "Average entry 61,200",
    "Flat, day loss 1.2%", "Flat, down 1.2% on the day", "Down 1.2% today", "Today: -1.2%", "Week +2.4%", "Month to date 3.1%", "Weekly result 0.8%", "A gain of 2% this week", "Lost 1.2% this month", "The week is up 2%", "Day's return 0.4%", "-1R on the last one", "Up 2.5R so far", "A losing week", "Losses: 1.2%", "MTD −0.8%", "In the red",
    "P\u200bropr 10K", "$*4*950 left", "Ｐropr 10K",
  ];
  for (const l of drop) test(`left out: ${l.slice(0, 50)}`, () => expect(publicLines(l)).toEqual({ lines: [], withheld: 1 }));

  test("every ticket text the desk writes loses its sizes, dollars and ids", () => {
    const t = "Propr 10K · SHORT BTC · limit 48,250\nQty 0.0345 BTC = $1,664 notional @ 5x\nStop 49,700 | TP 44,650\nRisk $50 (0.5% of balance) | R:R 2.5\nTicket T7K2, expires in 30m";
    expect(publicLines(t)).toEqual({ lines: ["Stop 49,700 | TP 44,650"], withheld: 4 });
  });

  test("the live accounts' own ids, names and their parts", () => {
    const w = accountWords([{ id: "firm-nung1btt", label: "Main One" }, {}]);
    expect(publicLines("nung1btt: short at 48,250\nmain one is fine\nBTC 47,250 flat", w)).toEqual({ lines: ["BTC 47,250 flat"], withheld: 2 });
  });

  test("caps the lines and refuses a long one", () => {
    expect(publicLines(Array.from({ length: LINES_MAX + 3 }, () => "flat").join("\n")).withheld).toBe(3);
    expect(publicLines("a ".repeat(400)).withheld).toBe(1);
  });
});

describe("saving a run", () => {
  test("needs a key; only the summary, as text, within the limit", async () => {
    const d = await desk();
    expect((await d.save("flat", null)).status).toBe(401);
    expect((await d.save("flat", "wrong")).status).toBe(401);
    for (const [s, extra] of [["", {}], [5, {}], ["x".repeat(SUMMARY_MAX + 1), {}], ["flat", { account: "a" }]] as const) expect((await d.save(s, KEY, extra)).status).toBe(400);
    expect((await d.get()).body.runs).toEqual([]);
  });

  test("answers what the public reads; what was left out is not stored", async () => {
    const d = await desk();
    await d.kv.set(ROSTER_KEY, { updatedAt: "2020-01-01T00:00:00Z", accounts: [{ id: "x-zq9kk2", label: "x" }] });
    const r = await d.save("Nothing to act on.\n- BTC 47,250: flat\nzq9kk2 is quiet\nBalance 9,812.50");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ savedAt: "2026-12-24T12:00:00.000Z", lines: ["Nothing to act on.", "- BTC 47,250: flat"], withheld: 2 });
    expect(JSON.stringify(await d.kv.list(RUNS_KEY, 10))).not.toMatch(/9,812|zq9kk2/);
    expect((await d.get()).body.runs).toEqual([r.body]);
  });

  test("a retry is the same run; the same text later is a new one", async () => {
    const d = await desk();
    const a = (await d.save("Nothing to act on.")).body.id;
    d.at(T0 + MIN);
    expect((await d.save("Nothing to act on.")).body.id).toBe(a);
    d.at(T0 + 60 * MIN);
    expect((await d.save("Nothing to act on.")).body.id).not.toBe(a);
  });
});

describe("GET /api/public/relay", () => {
  test("no key, any origin, GET only", async () => {
    const d = await desk();
    const r = await d.get();
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.body).toMatchObject({ v: 1, cursor: null, runs: [], setups: [], live: [], market: null, missing: null });
    for (const method of ["POST", "PUT", "DELETE"]) expect((await d.app(new Request("http://x/api/public/relay", { method }))).status).toBe(405);
  });

  test("live setups by an allowlist of fields; nothing else of a setup gets out", async () => {
    const d = await desk({ setups: [setup("s1", T0), setup("s2", T0, { state: "closed" }), setup("s3", T0, { state: "open" }), setup("s4", T0, { coin: "my 10K acct" })] });
    const { body } = await d.get();
    expect(body.live).toEqual(["s1"]);
    expect(body.setups).toEqual([{ id: "s1", savedAt: "2026-12-24T12:00:00.000Z", createdAt: "2026-12-24T12:00:00.000Z", state: "armed", coin: "BTC", side: "short", orderType: "limit", entries: [48250], stop: 49700, targets: [44650], timeframe: "4h", trigger: { op: "above", level: 48000 }, invalidationLevel: 49800, timing: "armed", expiresAt: null }]);
    expect(JSON.stringify(body)).not.toMatch(/SECRET|0\.77/);
    expect(JSON.stringify(publicSetup({ ...setup("s", T0), balance: "SECRET" } as unknown as ManualSetup))).not.toContain("SECRET");
  });

  test("a run stored before a rule existed is cleaned again when read", async () => {
    const d = await desk();
    await d.kv.push(RUNS_KEY, { id: "run_x", savedAt: new Date(T0).toISOString(), lines: ["flat", "balance 9,000"], withheld: 1, raw: "SECRET" }, 50);
    expect((await d.get()).body.runs).toEqual([{ id: "run_x", savedAt: "2026-12-24T12:00:00.000Z", lines: ["flat"], withheld: 2 }]);
  });

  test("after: a run id, a setup id or the cursor gives only what is newer; live still names every setup", async () => {
    const d = await desk({ setups: [setup("old", T0 - MIN), setup("new", T0 + 5 * MIN)] });
    const a = (await d.save("first")).body;
    d.at(T0 + 10 * MIN);
    const b = (await d.save("second")).body;
    const q = async (after: string) => {
      const { body } = await d.get(`?after=${encodeURIComponent(after)}`);
      return { runs: body.runs.map((r: { id: string }) => r.id), setups: body.setups.map((s: { id: string }) => s.id), live: body.live };
    };
    expect(await q(a.id)).toEqual({ runs: [b.id], setups: ["new"], live: ["old", "new"] });
    expect(await q("new")).toEqual({ runs: [b.id], setups: [], live: ["old", "new"] });
    const { cursor } = (await d.get()).body;
    expect(cursor).toBe(b.savedAt);
    expect(await q(cursor)).toEqual({ runs: [], setups: [], live: ["old", "new"] });
    expect((await d.get(`?after=${cursor}`)).body.cursor).toBe(cursor);
    // A run id holds its time, so one no longer kept still works.
    expect((await q("run_20261224T115900000Z_abcdef")).runs).toEqual([b.id, a.id]);
    const bad = await d.get("?after=nope");
    expect([bad.status, bad.headers.get("cache-control")]).toEqual([400, "no-store"]);
  });

  test("market: the parts asked for; a dead source is null and named in missing, and the desk's part still answers", async () => {
    const d = await desk({ setups: [setup("s1", T0)] });
    const { status, body } = await d.get("?market=1&coins=BTC");
    expect(status).toBe(200);
    expect(body.live).toEqual(["s1"]);
    expect(Object.keys(body.market)).toEqual(["snapshot", "tape", "briefing"]);
    expect(body.market.tape).toBeNull();
    const fields = body.missing.map((m: { field: string }) => m.field);
    expect(fields).toContain("tape");
    expect(fields).toContain("snapshot.assets.BTC.price");
    expect(fields).toContain("snapshot.assets.BTC.oi.binanceUsdM");
    expect(body.missing.every((m: { why: string }) => m.why.length > 3)).toBe(true);
    expect((await d.get("?market=tape")).body.missing.map((m: { field: string }) => m.field)).toEqual(["tape"]);
    expect((await d.get("?market=accounts")).status).toBe(400);
  }, 20_000);

  test("missing names unknown coins, null fields, dead feeds, macro gaps and what is read by hand", () => {
    const val = (v: unknown, note?: string) => ({ v, src: "x", at: null, ...(note ? { note } : {}) });
    const m = {
      snapshot: { assets: [{ sym: "ETH", price: val(1), oi: { okxUsdM: val(null, "OKX down") }, volume: { spotUsdM: val({ h24: 1, d7: null }) } }], equities: [{ sym: "NVDA", price: 1, hi3m: null, at: null, note: "no candles" }], fearGreed: val(null, "off"), etf: val([]), byHand: ["heatmap"] },
      tape: { rows: [{ sym: "BTC", price: 1, funding8h: null }], missing: ["ZZZ"] },
      briefing: { feeds: [{ name: "FT", ok: false }, { name: "BLS", ok: true }], macro: { gaps: [{ source: "FRED", reason: "403" }] }, calendar: { note: "failed: x" } },
    } as unknown as Parameters<typeof missingOf>[0];
    expect(missingOf(m).map((x) => `${x.field} | ${x.why}`)).toEqual([
      "snapshot.assets.ETH.oi.okxUsdM | OKX down", "snapshot.assets.ETH.volume.spotUsdM.d7 | no value from the source", "snapshot.equities.NVDA.hi3m | no candles", "snapshot.fearGreed | off", "by hand: heatmap | no free API serves it",
      "tape.rows.ZZZ | not listed on Hyperliquid", "tape.rows.BTC.funding8h | no value from the source", "briefing.headlines from FT | the feed did not answer", "briefing.macro: FRED | 403", "briefing.calendar | failed: x",
    ]);
    expect(marketParts("briefing,tape")).toEqual(["tape", "briefing"]);
    expect(marketParts("0")).toBeNull();
  });
});

test("the summary format the prompt gives the routine is one the relay keeps", () => {
  const p = readFileSync(new URL("../prompts/routine.md", import.meta.url), "utf8");
  expect(p).toContain("POST /api/v1/relay");
  const block = p.slice(p.indexOf("## Summary")).split("```")[1]!;
  expect(publicLines(block).withheld).toBe(0);
});
