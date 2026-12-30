// The Glassnode read from its one Notion page (src/desk/glassnode.ts, frames.ts): code reads the week, date, call and levels out of
// the text, the same words change nothing, and a page that can't be read shows as old or missing. The page here is made up.
import { describe, expect, test } from "bun:test";
import { readBoard } from "../src/desk/board.ts";
import { frameCadence, lookDue, readFrames, readSource, SOURCE_KEY, sourceText, writeFrame, writeSource } from "../src/desk/frames.ts";
import { pageId, parsePage } from "../src/desk/glassnode.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { GLASSNODE_PAGE as PAGE } from "./glassnode-page.ts";

const NOW = Date.UTC(2030, 1, 13, 9), MIN = 60_000, DAY = 86_400_000;
const EDITED = "2030-02-12T20:01:02.345Z", ID = "0123456789abcdef0123456789abcdef";
const send = (kv: MemoryKv, page = PAGE, edited = EDITED, now = NOW) => writeSource(kv, { page, edited }, "agent", now, ID);

describe("reading the page", () => {
  test("week, title, date, call, link, levels with their own week, and the running read", () => {
    const p = parsePage(PAGE, NOW);
    expect(p).toMatchObject({ week: "Week 7, 2030", title: "Two Steps, One Range", url: "https://research.glassnode.com/the-week-onchain-week-7-2030/", dataAsOf: "2030-02-12T00:00:00.000Z", call: "Neutral while BTC holds 90K to 110K.", skipped: [] });
    expect(p.levels).toEqual([
      { label: "Realized Price, range top", price: 110_000, week: 7, date: "2030-02-12" },
      { label: "Long-term holders' cost", price: 81_500, week: 5, date: "2030-01-29" },
      { label: "Buy orders", price: 90_000, hi: 92_500, week: 7, date: "2030-02-12" },
    ]);
    expect(p.read).toBe("Spot buyers took $449M of the dip.\n\n- Break up: Closes over 110K (wk 7)".replace("\n\n", "\n"));
    expect([p.held, p.changed]).toEqual(["- Its levels beat its leans (wk 2 to 7)", "- 2030-02-12: Same range (wk 7)"]);
    // The table of every report is for people: sent along, it changes nothing.
    expect(parsePage(`${PAGE}\n## Every report\n| Week | Date |\n| --- | --- |\n| 7 | x |\n`, NOW)).toEqual(p);
  });
  test("a level that doesn't read is left out and named; what the read stands on refuses the whole text", () => {
    const p = parsePage(PAGE.replace("| 90K to 92.5K |", "| about 90K |").replace("| 81.5K | 5 | 2030-01-29 |", "| 81.5K | 5 | 2030-03-29 |"), NOW);
    expect([p.levels.length, p.skipped]).toEqual([1, ["Long-term holders' cost | 81.5K | 5 | 2030-03-29", "Buy orders | about 90K | 7 | 2030-02-12"]]);
    for (const [was, is, why] of [
      ["Week 7, Two", "Two", /callout must read/], ['start="2030-02-12"', 'start="2030-02-30"', /not a date/], ['start="2030-02-12"', 'start="2030-04-12"', /future/],
      ["Week 7, Two", "Week 8, Two", /week 8 and the link is week 7/], ["research.glassnode.com", "glassnode.example.com", /must link/], ["## The newest report", "## Newest", /needs "## The newest report"/],
      ["| Level | Price | Week | Date |", "| Level | Price |", /must be a table/], ["110K |", "x |", null],
    ] as const) {
      const text = PAGE.replaceAll(was, is);
      if (why) expect(() => parsePage(text, NOW)).toThrow(why);
      else expect(parsePage(text, NOW).skipped).toHaveLength(1);
    }
    for (const x of [undefined, "", 7, "x".repeat(20_001)]) expect(() => parsePage(x, NOW)).toThrow();
  });
  test("the setting takes an id, a dashed id or a link, and nothing else", () => {
    const dashed = "01234567-89ab-cdef-0123-456789abcdef";
    for (const v of [ID, dashed, `https://app.notion.com/p/Some-Page-${ID}?pvs=4`]) expect(pageId({ GLASSNODE_NOTION_PAGE: v })).toBe(ID);
    for (const v of [undefined, "", "the page", ID.slice(1)]) expect(pageId({ GLASSNODE_NOTION_PAGE: v })).toBeNull();
  });
});

describe("the stored copy", () => {
  test("a new report asks for the shared HTF once; the same words change nothing; a correction keeps the report's time", async () => {
    const kv = new MemoryKv(), cad = frameCadence({}), due = async (t: number) => (await readFrames(kv, cad, t))[0]!.due;
    await writeFrame(kv, { frame: "htf", markdown: "Facts.", reason: "r" }, "agent", NOW - 10 * MIN);
    expect(await send(kv)).toEqual({ changed: true, new_report: true, week: "Week 7, 2030" });
    expect(await due(NOW + MIN)).toBe(true);
    await writeFrame(kv, { frame: "htf", markdown: "Facts.", reason: "r" }, "agent", NOW + 2 * MIN);
    const was = await kv.get(SOURCE_KEY);
    expect(await writeSource(kv, { seen: EDITED }, "agent", NOW + 3 * MIN)).toMatchObject({ changed: false, new_report: false });
    expect(await kv.get(SOURCE_KEY)).toEqual(was);
    expect(await send(kv, PAGE, "2030-02-13T08:00:00Z", NOW + 4 * MIN)).toMatchObject({ changed: false });
    expect(await kv.get(SOURCE_KEY)).toEqual({ ...(was as object), edited: "2030-02-13T08:00:00.000Z" });
    expect(await send(kv, PAGE.replace("449M", "448M"), "2030-02-13T08:05:00Z", NOW + 5 * MIN)).toMatchObject({ changed: true, new_report: false });
    expect((await readSource(kv, NOW)).doc).toMatchObject({ at: new Date(NOW).toISOString(), read: expect.stringContaining("$448M") });
    expect(await due(NOW + 6 * MIN)).toBe(false);
    await expect(writeSource(kv, { seen: EDITED }, "agent", NOW + 7 * MIN)).rejects.toThrow("another edit");
    await expect(send(kv, PAGE.replaceAll("2030-02-12", "2030-02-05").replaceAll("eek 7", "eek 6").replaceAll("week-7", "week-6"))).rejects.toThrow("newer report");
  });
  test("a page that can't be opened or read keeps the last copy, says since when, and never holds the page's id", async () => {
    const kv = new MemoryKv();
    expect(sourceText(await readSource(kv, NOW))).toBe("glassnode: missing, never read.");
    await writeSource(kv, { failed: `no Notion connector for ${ID}` }, "agent", NOW, ID);
    expect(await readSource(kv, NOW)).toMatchObject({ doc: null, stale: true, unread: { why: "no Notion connector for the page", since: new Date(NOW).toISOString() } });
    await writeSource(kv, { failed: "404 on 01234567-89ab-cdef-0123-456789abcdef" }, "agent", NOW + DAY, ID);
    expect((await readSource(kv, NOW + DAY)).unread).toEqual({ why: "404 on the page", since: new Date(NOW).toISOString() });
    await send(kv);
    expect((await readSource(kv, NOW)).unread).toBeNull();
    await expect(send(kv, "gone", EDITED, NOW + DAY)).rejects.toThrow("callout");
    const v = await readSource(kv, NOW + DAY);
    expect([v.doc!.week, v.unread!.why]).toEqual(["Week 7, 2030", expect.stringContaining("the text didn't read: the callout")]);
    expect(sourceText(v)).toContain("this is the last copy");
    const b = await readBoard(kv, frameCadence({}), NOW + 365 * DAY);
    expect(b.glassnode).toMatchObject({ stale: true, doc: { week: "Week 7, 2030" }, unread: { since: new Date(NOW + DAY).toISOString() } });
  });
  test("the snapshot gives the call, and each level with its week", async () => {
    const kv = new MemoryKv();
    await send(kv);
    const t = sourceText(await readSource(kv, NOW));
    expect(t).toStartWith("glassnode Week 7, 2030 (https://research.glassnode.com/the-week-onchain-week-7-2030/, dated 2030-02-12): Neutral while BTC holds 90K to 110K.\nlevels: Realized Price, range top 110,000 (wk 7); Long-term holders' cost 81,500 (wk 5); Buy orders 90,000-92,500 (wk 7)");
    expect(sourceText(await readSource(kv, NOW + 9 * DAY))).toContain("STALE");
  });
  test("one answer a try, opened at most every 4 hours, and a copy from before the page isn't read", async () => {
    const kv = new MemoryKv();
    for (const a of [{}, { seen: EDITED, failed: "x" }, { failed: " " }, { page: PAGE }, { page: PAGE, edited: "2031-01-01" }]) await expect(writeSource(kv, a, "agent", NOW)).rejects.toThrow();
    expect(lookDue(await readSource(kv, NOW), NOW)).toBe(true);
    await writeSource(kv, { failed: "x" }, "agent", NOW);
    const v = await readSource(kv, NOW);
    expect([NOW, NOW + 4 * 60 * MIN - 1, NOW + 4 * 60 * MIN, NOW - DAY].map((t) => lookDue(v, t))).toEqual([false, false, true, true]);
    await kv.set(SOURCE_KEY, { source: "glassnode", week: "Week 6, 2030", dataAsOf: "2030-02-05T00:00:00Z", levels: [], stance: "neutral" });
    expect((await readSource(kv, NOW)).doc).toBeNull();
  });
});

describe("the route", async () => {
  const { createApp } = await import("../src/journal/app.ts");
  const { Journal } = await import("../src/journal/store.ts");
  const KEY = "k".repeat(16) + "0123456789abcdef";
  const make = (env: Record<string, string>) => {
    const kv = new MemoryKv();
    let now = NOW;
    const app = createApp({ env: { AGENT_KEY: KEY, ...env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, now: () => now, fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch } });
    const call = async (path: string, json?: unknown) => {
      const r = await app(new Request(`https://desk.example/api/v1/frames${path}`, { method: json ? "PUT" : "GET", headers: { authorization: `Bearer ${KEY}` }, body: json ? JSON.stringify(json) : undefined }));
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    return { call, later: (ms: number) => void (now += ms) };
  };
  test("the run is given the page when it is time, stores it, and isn't given it again for 4 hours", async () => {
    const { call, later } = make({ GLASSNODE_NOTION_PAGE: ID });
    expect((await call("")).body.glassnode).toEqual({ open: ID, edited: null });
    expect((await call("/glassnode", { page: PAGE, edited: EDITED })).body).toMatchObject({ new_report: true });
    const b = (await call("")).body;
    expect([b.glassnode, b.sources[0].doc.week]).toEqual([{ open: null }, "Week 7, 2030"]);
    expect(JSON.stringify(b)).not.toContain(ID);
    later(4 * 60 * MIN);
    expect((await call("")).body.glassnode).toEqual({ open: ID, edited: EDITED });
    expect((await call("/glassnode", { page: "nothing", edited: EDITED })).status).toBe(400);
  });
  test("with no setting the run still gets its answer, and is told", async () => {
    const r = await make({}).call("");
    expect([r.status, r.body.glassnode]).toEqual([200, { open: null, why: "GLASSNODE_NOTION_PAGE holds no page id" }]);
  });
});
