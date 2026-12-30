// Each asset's own research (src/desk/research.ts, docs/setups.md): the bias as a field, what is due and why, the routes the
// routine writes through, and what the desk's code reads out of it.
import { describe, expect, test } from "bun:test";
import { frameCadence, framesVersion, FRAME_HISTORY_KEY, readFrames, writeFrame } from "../src/desk/frames.ts";
import { parseBias, thesisLevels } from "../src/desk/levels.ts";
import { readBoard } from "../src/desk/board.ts";
import { askEarly, biasOf, checkAnswer, checkResearch, readResearch, researchDeadline, researchDocs, researchDue, researchRules, researchShort, researchText, researchView, writeResearch, type DueIn } from "../src/desk/research.ts";
import { MemoryKv } from "../src/journal/store.ts";
import type { Narrative } from "../src/watch/narratives.ts";

const NOW = Date.UTC(2030, 5, 12, 12);
const H = 3_600_000, DAY = 24 * H;
const RULES = researchRules({});
const COINS = ["BTC", "ETH", "SOL"];
const MD = "Holding its range.\n\n## Levels\n| Level | Price | What happens |\n| --- | --- | --- |\n| Low | 95 | bounces |\n| High | 105-106 | sellers |\n";
const put = (kv: MemoryKv, coin: string, frame: string, bias: string, at = NOW, o: { md?: string; px?: number; atr?: number } = {}) =>
  writeResearch(kv, checkResearch({ frame, coin, bias, markdown: o.md ?? MD, reason: "r" }, COINS), "routine", at, { px: o.px ?? 100, atr: o.atr ?? 1 });
const same = (kv: MemoryKv, coin: string, frame: string, at: number, px: number | null = 100) => writeResearch(kv, checkResearch({ frame, coin, same: true }, COINS), "routine", at, { px, atr: px && 1 });
const story = (over: Partial<Narrative>): Narrative => ({ slug: "s", title: "S", status: "open", outcome: "o", odds: 0.5, assets: [{ symbol: "ETH", ifYes: "up" }], tells: [], history: [], ...over });

describe("what is stored", () => {
  test("each asset and view has its own bias; none is read out of the shared documents", async () => {
    const kv = new MemoryKv();
    await writeFrame(kv, { frame: "htf", markdown: "BTC: BIAS long\nA daily close under 47,668 makes the bias short.", reason: "r" }, "routine", NOW);
    await put(kv, "ETH", "htf", "short");
    const at = async (coin: string) => (await readBoard(kv, frameCadence({}), NOW)).assets.find((a) => a.coin === coin);
    expect((await at("ETH"))!.views).toEqual({ htf: "short", ltf: null });
    expect(await at("BTC")).toBeUndefined();
    expect(biasOf(await readResearch(kv), "BTC", "htf", RULES, NOW)).toBeNull();
  });

  test("the bias is a field: missing, unknown or repeated in the text is refused, and so is an asset with no research", () => {
    const x = { frame: "htf", coin: "eth", bias: "long", markdown: MD, reason: "r" };
    expect(checkResearch(x, COINS)).toMatchObject({ coin: "ETH", text: { bias: "long" } });
    for (const [o, why] of [
      [{ bias: undefined }, /bias is required/], [{ bias: "up" }, /bias is required/], [{ coin: "NOPE" }, /NOPE gets no research/], [{ frame: "weekly" }, /frame must be/],
      [{ markdown: `ETH: BIAS short\n${MD}` }, /take the BIAS line out/], [{ markdown: `**BIAS** long\n${MD}` }, /take the BIAS line out/], [{ markdown: "No table." }, /Levels/], [{ markdown: MD + "x".repeat(2500) }, /over 2500/], [{ reason: " " }, /reason/], [{ same: true }, /still holds/],
    ] as const) expect(() => checkResearch({ ...x, ...o }, COINS)).toThrow(why);
    expect(() => checkResearch({ ...x, markdown: `${MD}\n## Flips it\nA close under the low makes the bias short.\n` }, COINS)).not.toThrow();
  });

  test("a check with no news moves only the checked date: no new text, no history line", async () => {
    const kv = new MemoryKv();
    await expect(same(kv, "ETH", "htf", NOW)).rejects.toThrow(/nothing to keep/);
    await put(kv, "ETH", "htf", "long");
    const ver = await framesVersion(kv);
    expect(await same(kv, "ETH", "htf", NOW + H, null)).toMatchObject({ changed: false, at: new Date(NOW).toISOString(), checked: new Date(NOW + H).toISOString(), px: 100, atr: 1 });
    // The very same words sent whole are no news either.
    expect(await put(kv, "ETH", "htf", "long", NOW + 2 * H)).toMatchObject({ changed: false, at: new Date(NOW).toISOString() });
    expect(await kv.list(FRAME_HISTORY_KEY, 9)).toHaveLength(1);
    expect(await framesVersion(kv)).toBeGreaterThan(ver);
    expect(await put(kv, "ETH", "htf", "short", NOW + 3 * H)).toMatchObject({ changed: true });
    expect(await kv.list(FRAME_HISTORY_KEY, 9)).toHaveLength(2);
  });

  test("a text built from an older report ages from its data, comes due sooner, and never replaces a later check", async () => {
    const kv = new MemoryKv();
    const from = (daysAgo: number, over = {}) => ({ frame: "htf", coin: "BTC", bias: "long", markdown: MD, reason: "r", data_as_of: new Date(NOW - daysAgo * DAY).toISOString(), ...over });
    const seed = (n: number) => writeResearch(kv, checkResearch(from(n), COINS, NOW), "seed", NOW, { px: 100, atr: 1 });
    expect(await seed(8)).toMatchObject({ at: new Date(NOW).toISOString(), checked: new Date(NOW - 8 * DAY).toISOString(), asOf: new Date(NOW - 8 * DAY).toISOString() });
    const d = await readResearch(kv);
    expect([biasOf(d, "BTC", "htf", RULES, NOW), biasOf(d, "BTC", "htf", RULES, NOW + 6 * DAY)]).toEqual(["long", null]);
    expect(researchDue({ doc: d, coins: ["BTC"], live: new Set(), marks: { BTC: 100 }, narratives: [], rules: RULES, now: NOW }).due.map((x) => x.frame)).toEqual(["ltf", "htf"]);
    await same(kv, "BTC", "htf", NOW);
    await expect(seed(1)).rejects.toThrow(/already has HTF research checked after that/);
    for (const bad of ["last week", new Date(NOW + DAY).toISOString(), 5]) expect(() => checkResearch(from(0, { data_as_of: bad }), COINS, NOW)).toThrow(/data_as_of/);
    const doc = await writeFrame(kv, { frame: "htf", markdown: "Facts.", reason: "r", data_as_of: from(2).data_as_of }, "seed", NOW);
    expect([doc.asOf, (await readFrames(kv, frameCadence({}), NOW))[0]!.due]).toEqual([from(2).data_as_of, true]);
  });

  test("two writes at once both land", async () => {
    const kv = new MemoryKv();
    await Promise.all([put(kv, "BTC", "htf", "long"), put(kv, "ETH", "ltf", "short"), put(kv, "SOL", "htf", "flat")]);
    expect(Object.keys(await readResearch(kv)).sort()).toEqual(COINS);
  });

  test("a bias nobody has checked for a while stops counting, and the page's answer ends then", async () => {
    const kv = new MemoryKv();
    await put(kv, "ETH", "ltf", "long");
    const d = await readResearch(kv), end = researchDeadline(d, RULES, NOW)!;
    expect(end).toBe(NOW + 2 * DAY);
    expect([biasOf(d, "ETH", "ltf", RULES, end - 1), biasOf(d, "ETH", "ltf", RULES, end)]).toEqual(["long", null]);
    expect(researchDocs(d, RULES, end)).toEqual([]);
    expect((await readBoard(kv, frameCadence({}), NOW + 365 * DAY)).assets[0]).toMatchObject({ coin: "ETH", views: { ltf: null }, research: { ltf: { counts: false } } });
  });

  test("the desk's code reads the levels under their own asset and the bias from the field, LTF first", async () => {
    const kv = new MemoryKv();
    await put(kv, "ETH", "htf", "long");
    await put(kv, "ETH", "ltf", "flat");
    await put(kv, "SOL", "htf", "short");
    const docs = researchDocs(await readResearch(kv), RULES, NOW);
    expect([parseBias(docs, "ETH"), parseBias(docs, "SOL"), parseBias(docs, "BTC")]).toEqual(["flat", "short", null]);
    const levels = thesisLevels(docs.join("\n\n"), { BTC: 100, ETH: 100, SOL: 100 });
    expect([...new Set(levels.map((l) => `${l.coin} ${l.px}`))].sort()).toEqual(["ETH 105", "ETH 106", "ETH 95", "SOL 105", "SOL 106", "SOL 95"]);
    expect(researchText(await readResearch(kv), RULES, NOW)).toBe("Bias from each asset's own research: ETH HTF long, LTF flat; SOL HTF short");
  });
});

describe("what is due", () => {
  const rules = { ...RULES, perRun: 20 };
  const full = async () => {
    const kv = new MemoryKv();
    for (const c of COINS) for (const f of ["htf", "ltf"]) await put(kv, c, f, "flat");
    return kv;
  };
  const due = async (kv: MemoryKv, o: Partial<DueIn> = {}) => researchDue({ doc: await readResearch(kv), coins: COINS, live: new Set(), marks: { BTC: 100, ETH: 100, SOL: 100 }, narratives: [], rules, now: NOW + H, ...o });
  const which = (r: Awaited<ReturnType<typeof due>>) => r.due.map((d) => `${d.coin} ${d.frame}`);

  test("nothing while nothing changed, also when a price can't be read", async () => {
    expect(await due(await full())).toEqual({ due: [], waiting: 0 });
    expect(which(await due(await full(), { marks: { BTC: null } }))).toEqual([]);
  });
  test("only the asset that moved, up or down alike, and measured from the last check", async () => {
    const kv = await full();
    for (const px of [102, 98]) expect(which(await due(kv, { marks: { BTC: 100, ETH: px, SOL: 100 } }))).toEqual(["ETH htf"]);
    for (const px of [103, 97]) expect(which(await due(kv, { marks: { BTC: 100, ETH: px, SOL: 100 } }))).toEqual(["ETH htf", "ETH ltf"]);
    await same(kv, "ETH", "htf", NOW + H, 103);
    expect(which(await due(kv, { marks: { BTC: 100, ETH: 103, SOL: 100 } }))).toEqual(["ETH ltf"]);
  });
  test("a narrative that opened or ended on it, a new report for Bitcoin, an alert, and time", async () => {
    const kv = await full(), after = new Date(NOW + 1000).toISOString(), before = new Date(NOW - DAY).toISOString();
    expect(which(await due(kv, { narratives: [story({ history: [{ at: after, odds: 0.5, note: "" }] })] }))).toEqual(["ETH htf", "ETH ltf"]);
    expect(which(await due(kv, { narratives: [story({ history: [{ at: before, odds: 0.5, note: "" }, { at: after, odds: 0.6, note: "" }] })] }))).toEqual([]);
    expect(which(await due(kv, { narratives: [story({ status: "resolved", resolvedAt: after, history: [{ at: before, odds: 0.5, note: "" }] })] }))).toEqual(["ETH htf", "ETH ltf"]);
    expect(which(await due(kv, { report: after }))).toEqual(["BTC htf"]);
    await askEarly(kv, "SOL", "ltf", { at: after, id: "x", reason: "an alert" });
    expect((await due(kv, { report: after })).due.map((d) => [d.coin, d.why])).toEqual([["SOL", "an alert"], ["BTC", "a new on-chain report"]]);
    expect(which(await due(await full(), { now: NOW + DAY }))).toEqual(["BTC ltf", "ETH ltf", "SOL ltf"]);
    expect(which(await due(await full(), { now: NOW + 365 * DAY }))).toHaveLength(6);
  });
  test("a few a run, with something live first, and the rest wait their turn", async () => {
    const r = await due(new MemoryKv(), { rules: { ...RULES, perRun: 3 }, live: new Set(["SOL"]) });
    expect([which(r), r.waiting]).toEqual([["BTC htf", "BTC ltf", "SOL htf"], 3]);
  });
  test("the limit is for old and missing ones: every text where something happened is due now", async () => {
    const kv = await full(), marks = { BTC: 110, ETH: 90, SOL: 110 };
    expect(await due(kv, { marks, rules: { ...RULES, perRun: 1 } })).toMatchObject({ due: { length: 6 }, waiting: 0 });
    const old = await due(kv, { marks: { BTC: 100, ETH: 90, SOL: 100 }, rules: { ...RULES, perRun: 1 }, now: NOW + DAY });
    expect([which(old), old.waiting]).toEqual([["BTC ltf", "ETH htf", "ETH ltf"], 1]);
  });
  test("a rewritten Bitcoin view is due for a crypto asset with something live, on the same view, until it is checked", async () => {
    const kv = await full(), o = { crypto: new Set(["BTC", "ETH", "SOL"]), live: new Set(["BTC", "ETH"]) };
    await same(kv, "BTC", "htf", NOW + 1000);
    expect(which(await due(kv, o))).toEqual([]);
    await put(kv, "BTC", "htf", "short", NOW + 2000);
    expect((await due(kv, o)).due.map((d) => [d.coin, d.frame, d.why])).toEqual([["ETH", "htf", "Bitcoin's HTF view was rewritten"]]);
    expect(which(await due(kv, { ...o, crypto: new Set(["BTC", "SOL"]) }))).toEqual([]);
    // Bitcoin's bias stays Bitcoin's.
    expect(biasOf(await readResearch(kv), "ETH", "htf", RULES, NOW + H)).toBe("flat");
    await same(kv, "ETH", "htf", NOW + 3000);
    expect(which(await due(kv, o))).toEqual([]);
  });
  test("settings outside their range keep the default", () => {
    expect(researchRules({ DESK_RESEARCH_PER_RUN: "0", DESK_ASSET_LTF_EVERY: "soon" })).toEqual(RULES);
    expect(researchRules({ DESK_RESEARCH_PER_RUN: "2", DESK_ASSET_LTF_EVERY: "12h" })).toMatchObject({ perRun: 2, every: { ltf: 720 } });
  });
});

describe("one run's answer on every asset", () => {
  test("a text in short: its bias, first sentence, levels and what flips it, and whether it still counts", async () => {
    const kv = new MemoryKv();
    await put(kv, "ETH", "htf", "long", NOW, { md: `# ETH\n- Holding 1.5 above its range. More words.\n${MD}\n## Flips it\nAn hourly close over 106.5 makes it short.\n` });
    const at = async (now: number) => researchShort(researchView((await readResearch(kv)).ETH!.htf, "htf", RULES, now)!);
    expect(await at(NOW)).toBe("long, checked 2030-06-12T12:00Z. Holding 1.5 above its range. Levels: Low 95 bounces; High 105-106 sellers. Flips it: An hourly close over 106.5 makes it short.");
    expect(await at(NOW + 365 * DAY)).toStartWith("long (too old to count), checked");
  });
  test("what flips a text comes whole, on both views, and a text without it adds nothing", async () => {
    const kv = new MemoryKv();
    const short = async (md: string, f: "htf" | "ltf" = "ltf") => {
      await put(kv, "ETH", f, "flat", NOW, { md: `Quiet.\n${MD}\n${md}` });
      return researchShort(researchView((await readResearch(kv)).ETH![f], f, RULES, NOW)!).split(" Flips it: ")[1];
    };
    // Far past where the first sentence and a level row stop: the last price and its condition are still there.
    const long = `${"A daily close over 106.25 with open interest rising makes it long. ".repeat(12)}Two 4h closes under 94.75 make it short.`;
    for (const f of ["htf", "ltf"] as const) expect(await short(`## Flips it\n${long}\n`, f)).toBe(long);
    expect(await short("## Flips it\n- Long: a 1h close over 106.5\n- Short: a 1h close under 94.5\n\n## Notes\nMore 1.\n")).toBe("Long: a 1h close over 106.5; Short: a 1h close under 94.5");
    expect(await short("## Flips it\n### Long\nA 1h close over 106.5.\n### Short\n| under | 94.5 |\n| --- | --- |\n")).toBe("Long; A 1h close over 106.5. Short; under 94.5");
    expect(await short("## Flips it\n- A 1h close over\n  106.5 makes it long\n- A 1h close under 94.5, twice,\n  makes it short\n")).toBe("A 1h close over 106.5 makes it long; A 1h close under 94.5, twice, makes it short");
    expect(await short("## Flips it\n\n## Notes\nMore 1.\n")).toBeUndefined();
    expect(await short("## Plan\nNone.\n")).toBeUndefined();
  });
  test("what it left out is named, and a change needs its reason", async () => {
    const kv = new MemoryKv();
    for (const c of ["BTC", "ETH"]) await put(kv, c, "htf", "flat");
    const d = await readResearch(kv);
    expect(checkAnswer({ same: ["btc"] }, COINS, d)).toEqual({ same: ["BTC"], changed: [], missing: ["ETH"] });
    expect(checkAnswer({ same: ["BTC"], changed: [{ coin: "ETH", frame: "ltf", why: " funding  turned " }] }, COINS, d)).toEqual({ same: ["BTC"], changed: [{ coin: "ETH", frame: "ltf", why: "funding turned" }], missing: [] });
    for (const [a, why] of [[{ same: "BTC" }, /same must be a list/], [{ same: ["NOPE"] }, /NOPE gets no research/], [{ changed: {} }, /changed must be a list/], [{ changed: [{ coin: "ETH", why: "x" }] }, /frame must be/], [{ changed: [{ coin: "ETH", frame: "htf" }] }, /why is required/]] as const) expect(() => checkAnswer(a, COINS, d)).toThrow(why);
  });
});

describe("the routes", async () => {
  const { createApp } = await import("../src/journal/app.ts");
  const { Journal } = await import("../src/journal/store.ts");
  const KEY = "k".repeat(16) + "0123456789abcdef";
  const kv = new MemoryKv();
  const bars = Array.from({ length: 20 }, (_, i) => ({ t: NOW - (20 - i) * H, T: NOW - (19 - i) * H, o: "100", h: "101", l: "99", c: "100", v: "1", n: 1 }));
  const market = (async (_u: unknown, init?: RequestInit) => {
    const type = init?.body ? (JSON.parse(String(init.body)) as { type?: string }).type : "";
    if (type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC", maxLeverage: 5 }, { name: "ETH", maxLeverage: 5 }] }, Array(2).fill({ markPx: "100", oraclePx: "100", funding: "0", openInterest: "10", dayNtlVlm: "1", prevDayPx: "100" })]);
    return new Response(JSON.stringify(type === "allMids" ? { BTC: "100", ETH: "100" } : type === "candleSnapshot" ? bars : {}), { status: type === "allMids" || type === "candleSnapshot" ? 200 : 500 });
  }) as unknown as typeof fetch;
  const app = createApp({ env: { AGENT_KEY: KEY }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW, fetch: market } });
  const call = async (path: string, json?: unknown) => {
    const r = await app(new Request(`https://desk.example/api/v1/frames${path}`, { method: json ? "PUT" : "GET", headers: { authorization: `Bearer ${KEY}` }, body: json ? JSON.stringify(json) : undefined }));
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };

  test("the routine reads what is due, writes one asset, and it is no longer due", async () => {
    const a = (await call("")).body;
    expect(a.due).toHaveLength(4);
    expect(a.due[0]).toMatchObject({ why: "never written", was: null, drafts: [] });
    expect(a.assets.length).toBeGreaterThan(4);
    const { coin, frame } = a.due[0];
    const w = await call(`/${frame}/${coin.toLowerCase()}`, { bias: "flat", markdown: MD, reason: "first read" });
    expect([w.status, w.body]).toMatchObject([200, { coin, frame, bias: "flat", changed: true }]);
    expect((await readResearch(kv))[coin]![frame as "htf"]).toMatchObject({ px: 100, atr: 2 });
    const b = (await call("")).body;
    expect(b.waiting).toBe(a.waiting - 1);
    expect([coin, b.bitcoin[frame]]).toMatchObject(["BTC", { bias: "flat", counts: true, markdown: MD }]);
    expect(b.assets[0]).toMatchObject({ coin: "BTC", data: expect.stringContaining("price 100") });
    expect(b.assets.find((x: { coin: string }) => x.coin === "NVDA")).toMatchObject({ reads_bitcoin: false, htf: null, ltf: null });
    expect(b.assets.find((x: { coin: string }) => x.coin === "ETH").reads_bitcoin).toBeUndefined();
    expect((await call(`?coin=${coin}`)).body[frame].research.markdown).toBe(MD);
    expect((await call(`/${frame}/${coin}`, { same: true })).body.changed).toBe(false);
    // A first text written from outside the routine, on a report's data.
    const seed = await call("/htf/XPL", { bias: "short", markdown: MD, reason: "from a report", data_as_of: new Date(NOW - 3 * DAY).toISOString() });
    expect([seed.status, seed.body]).toMatchObject([200, { coin: "XPL", asOf: new Date(NOW - 3 * DAY).toISOString() }]);
    expect((await readResearch(kv)).XPL!.htf).toMatchObject({ px: 100, atr: 2 });
  });
  test("the check gives back what it changes in full, keeps the time, and moves no text and no date a bias runs out by", async () => {
    const was = await readResearch(kv);
    const r = await call("/check", { same: ["BTC"], changed: [{ coin: "XPL", frame: "htf", why: "it broke the low" }] });
    expect([r.status, r.body]).toMatchObject([200, { missing: [], write: [{ coin: "XPL", frame: "htf", why: "it broke the low", was: { bias: "short", markdown: MD }, drafts: [] }] }]);
    expect(await readResearch(kv)).toEqual(was);
    expect(await kv.get("desk:looked")).toEqual({ BTC: new Date(NOW).toISOString(), XPL: new Date(NOW).toISOString() });
    expect((await call("/check", { same: [] })).body.missing).toEqual(["BTC", "XPL"]);
    expect((await call("/check", { same: ["NOPE"] })).status).toBe(400);
  });
  test("a bad one is a 400 that names the field; the shared documents take no bias, no drafts and need no levels", async () => {
    expect(await call("/htf/BTC", { markdown: MD, reason: "r" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("bias") } });
    expect(await call("/htf", { markdown: "Facts.", reason: "r", bias: "long" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Name the coin") } });
    expect((await call("/htf", { markdown: "Facts.", reason: "r", drafts: [] })).status).toBe(400);
    expect((await call("/htf", { markdown: "Facts.", reason: "r" })).status).toBe(200);
  });
});
