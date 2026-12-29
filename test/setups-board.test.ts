// Plans a view suggests and the Setups page's one read (docs/setups.md).
import { describe, expect, test } from "bun:test";
import { TOOLS, type ToolCtx } from "../src/agent/tools.ts";
import { AgentJournal } from "../src/core/journal.ts";
import { readBoard } from "../src/desk/board.ts";
import { draftToStart, readDrafts, takeOff } from "../src/desk/drafts.ts";
import { VIEW_CHARTS, viewOfChart } from "../src/desk/views.ts";
import { frameCadence, FRAMES } from "../src/desk/frames.ts";
import { readResearch } from "../src/desk/research.ts";
import { goalService } from "../src/goals/service.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { PAPER_ID, paperKv } from "../src/paper/kv.ts";
import { STANDING_KEY } from "../src/say/waiting.ts";
import { TIMEFRAMES } from "../src/timeframe.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Row = Record<string, any>;
const DAY = 86_400_000;
const NOW = Date.now();
const day = (n: number) => new Date(NOW + n * DAY).toISOString().slice(0, 10);
const MD = "No side.\n\n## Levels\n| Level | BTC | What happens |\n| --- | --- | --- |\n| range low | 1 | bounce |\n";
const draft = (o: Row = {}): Row => ({
  title: "Short the break", coin: "BTC", side: "short", timeframe: "1d", until: day(40), why: "Sellers defend the top of the range.",
  ends: [{ text: "Back over the 20-day high", check: { kind: "price_vs_live", asset: "BTC", op: ">", ref: "20d_high", close: "1d" } }],
  steps: [
    { title: "Start", do: { act: "open", risk_pct: 0.5, stop: { atr: 1.5 } }, waits: [{ text: "Closes under last week", check: { kind: "price_vs_live", asset: "BTC", op: "<", ref: "week_low", close: "1d" } }] },
    { title: "Protect", do: { act: "stop", stop: { at: "entry" } }, waits: [{ text: "5% up", check: { kind: "since_entry", op: ">=", pct: 5 } }] },
  ],
  ...o,
});

function desk() {
  const st = { now: NOW };
  const kv = new MemoryKv();
  const ctx = { env: {}, kv, journal: new AgentJournal(kv, null), caller: { keyId: "routine", name: "routine" }, now: () => st.now, fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch } as unknown as ToolCtx;
  const write = (drafts?: unknown, frame = "htf", over: Row = {}) => TOOLS.find((t) => t.name === "desk_frame_write")!.run({ frame, coin: "BTC", bias: "flat", markdown: MD, reason: "r", ...over, ...(drafts === undefined ? {} : { drafts }) }, ctx) as Promise<Row>;
  return { st, kv, ctx, write, stands: () => readDrafts(kv, st.now), board: () => readBoard(kv, frameCadence({}), st.now) };
}

describe("a setup's view", () => {
  test("every chart belongs to exactly one", () => {
    for (const tf of TIMEFRAMES) expect(FRAMES.filter((f) => VIEW_CHARTS[f].includes(tf))).toEqual([viewOfChart(tf)!]);
    expect(viewOfChart(null)).toBeNull();
  });
});

describe("plans a view suggests", () => {
  test("come with the view, start nothing, and aren't goals", async () => {
    const d = desk();
    const r = await d.write([draft()]);
    expect(r.drafts.new).toHaveLength(1);
    const [x] = await d.stands();
    expect(x).toMatchObject({ frame: "htf", goal: { plan: { coin: "BTC", side: "short", view: { frame: "htf" } } } });
    expect(x!.goal.plain!.does.n2).toContain("Sell BTC, risking 0.5%");
    expect(await goalService(d.kv).list()).toEqual([]);
  });

  test("the same one stays as it was, a changed one is new, one left out goes, and saying nothing changes nothing", async () => {
    const d = desk();
    await d.write([draft()]);
    const first = (await d.stands())[0]!;
    d.st.now += 4 * 3_600_000;
    // New words and a later day are the same plan.
    expect((await d.write([draft({ why: "Said another way.", until: day(41) })])).drafts).toEqual({ new: [], same: [first.id], withdrawn: [], dropped: [] });
    expect((await d.stands())[0]).toMatchObject({ id: first.id, at: first.at });
    await d.write();
    expect(await d.stands()).toHaveLength(1);
    const changed = (await d.write([draft({ side: "long", title: "Long", ends: [{ text: "x", check: { kind: "price_vs_live", asset: "BTC", op: "<", ref: "20d_low" } }] })])).drafts;
    expect(changed).toMatchObject({ withdrawn: [first.id], same: [] });
    expect(changed.new).toHaveLength(1);
    await d.write([]);
    expect(await d.stands()).toEqual([]);
  });

  test("one the owner dropped stays off while the view repeats it", async () => {
    const d = desk();
    await d.write([draft()]);
    const { id } = (await d.stands())[0]!;
    await takeOff(d.kv, id);
    expect((await d.write([draft({ title: "Reworded" })])).drafts.dropped).toEqual([id]);
    expect(await d.stands()).toEqual([]);
    // Left out once, then back: the view changed its mind, so it may ask again.
    await d.write([]);
    await d.write([draft()]);
    expect(await d.stands()).toHaveLength(1);
  });

  test("a bad one refuses the write, and the view and its drafts stay", async () => {
    const d = desk();
    await d.write([draft()]);
    const bad: Array<[Row, RegExp]> = [
      [draft({ timeframe: "1h" }), /drafts\[1\].*(target_r|covers)/],
      [draft({ coin: "ETH" }), /this is BTC's research/],
      [draft({ why: "It breaks at 91,500." }), /no price/],
      [draft({ why: "70% chance it works." }), /no probability/],
      [draft({ said: "I want it" }), /said: leave it out/],
      [draft({ account: "propr-1" }), /account: leave it out/],
      [draft({ thesis_ref: "asset:BTC" }), /no open thesis/],
      [draft({ until: day(-2) }), /until/],
    ];
    for (const [x, why] of bad) await expect(d.write([draft(), x], "htf", { markdown: MD + "\nnew" })).rejects.toThrow(why);
    expect((await readResearch(d.kv)).BTC!.htf!.markdown).not.toContain("new");
    expect(await d.stands()).toHaveLength(1);
    const fast = draft({ timeframe: "1h", steps: [{ title: "Start", do: { act: "open", risk_pct: 0.5, stop: { atr: 1.5 }, target_r: 2 } }] });
    await expect(d.write([fast], "htf")).rejects.toThrow(/HTF view covers 1w, 1d, 4h/);
    await d.write([fast], "ltf");
    expect((await d.stands()).map((x) => x.frame)).toEqual(["htf", "ltf"]);
  });

  test("goes when its last day passes, and can come back with a later one", async () => {
    const d = desk();
    await d.write([draft()]);
    d.st.now += 365 * DAY;
    expect(await d.stands()).toEqual([]);
    expect((await d.write([draft({ until: new Date(d.st.now + 20 * DAY).toISOString().slice(0, 10) })])).drafts.new).toHaveLength(1);
    expect(await d.stands()).toHaveLength(1);
  });

  test("each coin's stand by themselves: another coin's list, or its dropped one, leaves them", async () => {
    const d = desk();
    const eth = draft({ coin: "ETH", ends: [{ text: "x", check: { kind: "price_vs_live", asset: "ETH", op: ">", ref: "20d_high" } }], steps: [draft().steps[0], draft().steps[1]].map((x: Row) => JSON.parse(JSON.stringify(x).replaceAll('"BTC"', '"ETH"'))) });
    await d.write([draft()]);
    await d.write([eth], "htf", { coin: "ETH" });
    expect((await d.stands()).map((x) => x.goal.plan!.coin)).toEqual(["BTC", "ETH"]);
    await takeOff(d.kv, (await d.stands())[0]!.id);
    await d.write([], "htf", { coin: "ETH" });
    expect(await d.stands()).toEqual([]);
    expect((await d.write([draft()])).drafts.dropped).toHaveLength(1);
  });

  test("the routine reads back what it sent", async () => {
    const d = desk();
    await d.write([draft()]);
    const r = (await TOOLS.find((t) => t.name === "desk_frames_read")!.run({ coin: "BTC" }, d.ctx)) as Row;
    expect(r.htf.drafts[0].plan).toEqual(draft());
    expect((await d.write([r.htf.drafts[0].plan])).drafts.same).toHaveLength(1);
  });

});

describe("the page's one read", () => {
  test("puts both views, setups, plans, suggestions and waiting instructions together", async () => {
    const d = desk();
    await d.write([draft()]);
    const { plan, view } = await draftToStart(d.kv, (await d.stands())[0]!.id);
    const doc = await goalService(d.kv).createPlan(plan, "operator", { account: PAPER_ID, open: null, view });
    await goalService(d.kv).create({ title: "Not a plan", statement: "" }, "operator");
    const w = { id: "w1", created: day(0), expires: day(9), account: PAPER_ID, text: "t", words: "Close it", when: "it falls", coin: "BTC", positionId: "p", saw: null, state: "watching", action: {}, check: {} };
    await paperKv(d.kv, PAPER_ID).setIfVersion(STANDING_KEY, 0, [w]);
    const b = await d.board();
    expect(b.views.map((v) => v.frame)).toEqual(["htf", "ltf"]);
    expect(b.plans.map((p) => p.goal.id)).toEqual([doc.goal.id]);
    expect(b.plans[0]!.goal.statement).toMatch(/^Suggested by the HTF view on .*You started it\.$/);
    expect(b.drafts).toHaveLength(1);
    expect(b.waiting).toEqual([expect.objectContaining({ id: "w1", positionId: "p" })]);
    expect(b.waiting[0]).not.toHaveProperty("action");
  });
});

describe("the tree: coin, view, narratives, setups (docs/setups.md)", () => {
  const story = (slug: string, over: Row = {}) => ({ slug, title: `Story ${slug}`, status: "open", assets: [{ symbol: "BTC", ifYes: "down" }], expectedBy: day(9), ...over });
  const told = (list: Row[]) => {
    const dir = mkdtempSync(join(tmpdir(), "stories-"));
    for (const n of list) writeFileSync(join(dir, `${n.slug}.json`), JSON.stringify({ ...n, category: "macro", question: "Does it happen?", odds: 0.5, horizon: "days", oddsHistory: [{ at: new Date(NOW - DAY).toISOString(), odds: 0.5, note: "opened" }], updatedAt: new Date(NOW - DAY).toISOString(), openedAt: new Date(NOW - DAY).toISOString() }));
    return dir;
  };
  const with_ = (list: Row[]) => {
    const d = desk();
    (d.ctx as { env: Row }).env = { RADAR_NARRATIVES_DIR: told(list) };
    const run = (name: string, a: Row) => TOOLS.find((t) => t.name === name)!.run(a, d.ctx) as Promise<Row>;
    return { ...d, run, coin: async (c: string) => ((await run("setups_board", {})).assets as Row[]).find((x) => x.coin === c) };
  };
  const SETUP = { coin: "BTC", side: "long", entries: [100], stop: 90, targets: [130], rationale: "r", invalidation: "i" };

  test("one coin holds setups and plans of both sides, on both views, each with the narratives it comes from", async () => {
    const d = with_([story("a-hike"), story("b-flow"), story("c-other", { assets: [{ symbol: "SOL", ifYes: "up" }] })]);
    await d.write([draft({ narratives: ["a-hike"] })], "htf", { bias: "short" });
    await d.run("setup_submit", { ...SETUP, timeframe: "1h", narratives: ["b-flow"] });
    await d.run("setup_submit", { ...SETUP, timeframe: "4h" });
    const btc = (await d.coin("BTC"))!;
    expect(btc.htf.bias).toBe("short");
    expect(btc.htf.setups.map((x: Row) => [x.kind, x.side, x.from ?? null]).sort()).toEqual([["setup", "long", null], ["suggestion", "short", ["a-hike"]]]);
    expect(btc.ltf.setups.map((x: Row) => [x.kind, x.side, x.from])).toEqual([["setup", "long", ["b-flow"]]]);
    expect(btc.narratives.map((n: Row) => n.slug).sort()).toEqual(["a-hike", "b-flow"]);
    expect((await d.coin("SOL"))!).toMatchObject({ narratives: [{ slug: "c-other", ifYes: "up", open: true }], htf: { setups: [] } });
    // A story's odds are for the page that tracks it. They never sit beside a setup.
    expect(JSON.stringify(btc)).not.toContain("odds");
  });
  test("a narrative has to be open on the coin when it is named, on every way in", async () => {
    const d = with_([story("a-hike"), story("done", { status: "resolved", outcome: "yes" }), story("sol", { assets: [{ symbol: "SOL", ifYes: "up" }] })]);
    for (const slug of ["done", "sol", "made-up"]) {
      await expect(d.run("setup_submit", { ...SETUP, narratives: [slug] })).rejects.toThrow(/open narrative on BTC\. Open on it: a-hike/);
      await expect(d.write([draft({ narratives: [slug] })])).rejects.toThrow(/open narrative on BTC/);
      await expect(d.run("timeframe_write", { timeframe: "4h", note: "n", ideas: [{ coin: "BTC", narratives: [slug] }] })).rejects.toThrow(/open narrative on BTC/);
    }
  });
  test("a narrative that is over leaves what came from it standing, and still has its name", async () => {
    const d = with_([story("a-hike")]);
    await d.write([draft({ narratives: ["a-hike"] })]);
    (d.ctx as { env: Row }).env = { RADAR_NARRATIVES_DIR: told([story("a-hike", { status: "resolved", outcome: "no" }), story("old", { status: "resolved", outcome: "no" })]) };
    const btc = (await d.coin("BTC"))!;
    expect(btc.htf.setups).toHaveLength(1);
    expect(btc.narratives).toMatchObject([{ slug: "a-hike", open: false }]);
  });
  test("the same draft with other narratives keeps its id and date; what was stored before has none and still shows", async () => {
    const d = with_([story("a-hike")]);
    await d.write([draft()]);
    const [was] = await d.stands();
    expect((await d.coin("BTC"))!.htf.setups[0].from).toBeUndefined();
    d.st.now += DAY / 24;
    const r = await d.write([draft({ narratives: ["a-hike"] })]);
    const [is] = await d.stands();
    expect([r.drafts.same, is!.id, is!.at, is!.goal.plan!.narratives]).toEqual([[was!.id], was!.id, was!.at, ["a-hike"]]);
  });
  test("a chart's read names them too: only they change on the same idea, and a read that names none leaves them", async () => {
    const d = with_([story("a-hike"), story("b-flow")]);
    const idea = { coin: "BTC", side: "short", setup: "range edge", state: "waiting", condition: "Price comes back.", trigger: null, entry: 100, stop: 110, target: 80, kills: "A close over it.", why: "It stalled." };
    const read = async (narratives?: string[]) => {
      const r = await d.run("timeframe_write", { timeframe: "4h", note: "n", ideas: [{ ...idea, ...(narratives ? { narratives } : {}) }] });
      return [r.plans[0].is, (await d.coin("BTC"))!.htf.setups[0].from];
    };
    expect([await read(["a-hike"]), await read(["b-flow"]), await read()]).toEqual([["new", ["a-hike"]], ["same", ["b-flow"]], ["same", ["b-flow"]]]);
  });
  test("a plan's narratives can be changed later, to open ones only", async () => {
    const d = with_([story("a-hike")]);
    const g = await goalService(d.kv, () => NOW).createPlan({ ...draft(), said: "short it" }, "agent", { account: PAPER_ID, open: null });
    const name = (slug: string) => d.run("goal_revise", { id: g.goal.id, reason: "r", ops: [{ op: "update_plan", narratives: [slug] }] });
    await expect(name("nope")).rejects.toThrow(/not an open narrative/);
    expect(((await name("a-hike")).changes as string[]).join()).toContain("comes from a-hike");
    expect((await d.coin("BTC"))!.htf.setups[0]).toMatchObject({ kind: "plan", from: ["a-hike"] });
  });
  test("the prompt's example is one the desk takes", async () => {
    const md = readFileSync(new URL("../prompts/routine/api.md", import.meta.url), "utf8");
    const x = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(md.slice(md.indexOf("### Drafts")))![1]!.replaceAll("<YYYY-MM-DD>", day(30)).replaceAll("<slug>", "a-hike")) as Row;
    expect((await with_([story("a-hike")]).write(x.drafts)).drafts.new).toHaveLength(1);
  });
});
