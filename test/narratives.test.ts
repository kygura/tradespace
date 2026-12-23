import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { parseConfig } from "../src/watch/config.ts";
import { crowdOn, eventDirection, expectedMove, narrativeCandidates, nearing, parseNarrative, tagEvent, tagIdea, type Narrative } from "../src/watch/narratives.ts";
import { loadNarratives } from "../src/narratives-load.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zoneRead } from "../src/watch/measure.ts";
import type { CoinSnapshot, RadarEvent } from "../src/watch/types.ts";

const D = 86_400_000;
const T0 = Date.UTC(2026, 10, 23, 12, 0);

const nar = (over: Partial<Narrative> = {}): Narrative => ({
  slug: "fed-cut-dec",
  title: "Fed cuts 25bp in December",
  status: "open",
  outcome: "The Fed cuts 25bp at the December meeting",
  odds: 0.9,
  assets: [{ symbol: "BTC", ifYes: "up" }],
  expectedBy: new Date(T0 + 3 * D).toISOString().slice(0, 10),
  tells: ["Fed speakers pre-commit"],
  history: [],
  ...over,
});

const snap = (over: Partial<CoinSnapshot> = {}): CoinSnapshot => ({
  coin: "BTC",
  t: new Date(T0).toISOString(),
  mark: 61_600,
  chg: { m15: 0.1, h1: 0.5, h4: 1, h24: 2 },
  atrPct: { h1: 0.6, d1: 3 },
  z: { m15: 0.3, h1: 0.4 },
  funding: { hl: 5, binance: 4, bybit: 6, okx: 5, spread: 2 },
  oi: { hlCoins: 30_000, hlUsd: 1.8e9, hl: { h1: null, h4: null, h24: null }, cex: null, h1: 0.5, h4: 1, h24: 2 },
  longShort: { binanceAccounts: 1.2, binanceTop: 1.1, bybitAccounts: 1.3 },
  takerBuyPct: { h1: 50, h4: 50 },
  liq: null,
  clusters: { estimated: null },
  zones: [zoneRead({ id: "z", coin: "BTC", label: "z", lo: 62_000, hi: 63_000, side: "short" }, 61_600)],
  sweeps: [],
  levelSweep: null,
  ...over,
});

const ev = (over: Partial<RadarEvent>): RadarEvent => ({ id: "1", t: new Date(T0).toISOString(), coin: "BTC", kind: "edge", severity: "medium", text: "", facts: {}, ...over });

describe("parseNarrative", () => {
  test("keeps a valid file and takes the slug from the file name", () => {
    const { narrative } = parseNarrative(JSON.stringify({ title: "X", odds: 0.7, assets: [{ symbol: "nvda", ifYes: "up" }], expectedBy: "2026-12-01", tells: ["8-K"] }), "x");
    expect(narrative?.slug).toBe("x");
    expect(narrative?.status).toBe("open");
    expect(narrative?.assets).toEqual([{ symbol: "NVDA", ifYes: "up" }]);
  });

  test("keeps a long or short horizon and drops any other value", () => {
    const parse = (horizon: unknown) => parseNarrative(JSON.stringify({ odds: 0.6, assets: [{ symbol: "BTC", ifYes: "down" }], horizon }), "h").narrative;
    expect(parse("long")?.horizon).toBe("long");
    expect(parse("short")?.horizon).toBe("short");
    expect(parse("medium")?.horizon).toBeUndefined();
    expect(parse(undefined)?.horizon).toBeUndefined();
  });

  test("names what is wrong instead of throwing", () => {
    expect(parseNarrative("{", "a").problem).toBe("not JSON");
    expect(parseNarrative(JSON.stringify({ odds: 2, assets: [{ symbol: "BTC", ifYes: "up" }] }), "a").problem).toContain("odds");
    expect(parseNarrative(JSON.stringify({ odds: 0.6, assets: [{ symbol: "BTC" }] }), "a").problem).toContain("assets");
  });

  test("every file under narratives/ parses", () => {
    const files = readdirSync("narratives").filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(parseNarrative(readFileSync(`narratives/${f}`, "utf8"), f.replace(/\.json$/, "")).problem).toBeUndefined();
  });
});

describe("direction and alignment", () => {
  test("expected move follows the odds", () => {
    expect(expectedMove(nar({ odds: 0.8 }), "BTC")).toBe("up");
    expect(expectedMove(nar({ odds: 0.2 }), "BTC")).toBe("down");
    expect(expectedMove(nar({ odds: 0.5 }), "BTC")).toBeNull();
    expect(expectedMove(nar(), "ETH")).toBeNull();
  });

  test("event directions: sides, moves and lines; positioning has none", () => {
    expect(eventDirection(ev({ kind: "edge", side: "long" }))).toBe("up");
    expect(eventDirection(ev({ kind: "sweep_abc", side: "short" }))).toBe("down");
    expect(eventDirection(ev({ kind: "move_2sigma", facts: { z: -2.4 } }))).toBe("down");
    expect(eventDirection(ev({ kind: "line_close", facts: { line: { when: "close_above" } } }))).toBe("up");
    expect(eventDirection(ev({ kind: "funding_extreme", side: "long" }))).toBeNull();
  });

  test("tags an event with the open narratives on its asset", () => {
    const ns = [nar(), nar({ slug: "old", status: "resolved" }), nar({ slug: "eth-only", assets: [{ symbol: "ETH", ifYes: "up" }] })];
    const t = tagEvent(ev({ side: "short" }), ns);
    expect(t.narratives.map((n) => n.slug)).toEqual(["fed-cut-dec"]);
    expect(t.alignment).toBe("against");
    expect(tagEvent(ev({ side: "long" }), ns).alignment).toBe("with");
    expect(tagEvent(ev({ kind: "oi_drop" }), ns).alignment).toBe("none");
    expect(tagEvent(ev({ coin: "SOL", side: "long" }), ns)).toMatchObject({ narratives: [], alignment: "none" });
  });

  test("narratives that disagree leave the flag at none", () => {
    const ns = [nar(), nar({ slug: "b", assets: [{ symbol: "BTC", ifYes: "down" }] })];
    const t = tagEvent(ev({ side: "long" }), ns);
    expect(t.alignment).toBe("none");
    expect(t.narratives.map((n) => n.alignment)).toEqual(["with", "against"]);
  });
});

describe("narrative_crowded", () => {
  test("nearing: by date, overdue, or flagged by research", () => {
    expect(nearing(nar(), T0).near).toBe(true);
    expect(nearing(nar({ expectedBy: "2027-03-01" }), T0).near).toBe(false);
    expect(nearing(nar({ expectedBy: "2026-11-01" }), T0).near).toBe(true);
    expect(nearing(nar({ expectedBy: undefined, nearing: true }), T0).near).toBe(true);
    expect(nearing(nar({ expectedBy: undefined }), T0).near).toBe(false);
  });

  test("fires when shorts are crowded into an expected rise", () => {
    const s = snap({ funding: { hl: -12, binance: -8, bybit: -9, okx: -10, spread: 4 }, longShort: { binanceAccounts: 0.8, binanceTop: 0.9, bybitAccounts: 0.85 }, longShortZ: -2.5 });
    const c = narrativeCandidates(s, [nar({ expectedBy: new Date(T0 + 1 * D).toISOString() })], T0);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: "narrative_crowded", side: "long", severity: "high" });
    expect(c[0]!.text).toContain("shorts crowded");
  });

  test("medium on one crowding measure, nothing when positioning agrees or it is far off", () => {
    const shortFunding = snap({ funding: { hl: -12, binance: null, bybit: null, okx: null, spread: null } });
    expect(narrativeCandidates(shortFunding, [nar()], T0)[0]?.severity).toBe("medium");
    expect(narrativeCandidates(snap(), [nar()], T0)).toEqual([]);
    expect(narrativeCandidates(shortFunding, [nar({ expectedBy: "2027-03-01" })], T0)).toEqual([]);
  });

  test("an expected fall with longs crowded fires short", () => {
    const s = snap({ funding: { hl: 60, binance: 30, bybit: 30, okx: 30, spread: 5 } });
    const c = narrativeCandidates(s, [nar({ odds: 0.2 })], T0);
    expect(c[0]).toMatchObject({ side: "short" });
  });

  test("thresholds come from radar/config.json under narratives", () => {
    const { config, dropped } = parseConfig(JSON.stringify({ narratives: { nearDays: 14, crowdLsZ: 50 } }));
    expect(config.narratives.nearDays).toBe(14);
    expect(dropped).toEqual(["narratives.crowdLsZ"]);
  });
});

describe("scanner ideas", () => {
  test("tagIdea: with or against each open narrative on the coin, with odds; null when none touches it", () => {
    const long = tagIdea({ coin: "BTC", side: "long" }, [nar()], 0);
    expect(long?.alignment).toBe("with");
    expect(long?.tags[0]).toMatchObject({ slug: "fed-cut-dec", odds: 0.9, expected: "up", alignment: "with", crowd: null });
    expect(long?.note).toContain('with "Fed cuts 25bp in December" (90%, expects up');
    expect(tagIdea({ coin: "BTC", side: "short" }, [nar()], 0)?.alignment).toBe("against");
    expect(tagIdea({ coin: "ETH", side: "long" }, [nar()], 0)).toBeNull();
    expect(tagIdea({ coin: "BTC", side: "long" }, [nar({ status: "resolved" })], 0)).toBeNull();
  });

  test("tagIdea: odds under 50% flip the expected move; split narratives give no overall stance", () => {
    expect(tagIdea({ coin: "BTC", side: "short" }, [nar({ odds: 0.3 })], 0)?.alignment).toBe("with");
    const split = tagIdea({ coin: "BTC", side: "long" }, [nar(), nar({ slug: "b", assets: [{ symbol: "BTC", ifYes: "down" }] })], 0);
    expect(split?.tags.map((t) => t.alignment)).toEqual(["with", "against"]);
    expect(split?.alignment).toBe("none");
    expect(tagIdea({ coin: "BTC", side: "long" }, [nar({ odds: 0.5 })], 0)?.tags[0]?.alignment).toBe("none");
  });

  test("tagIdea and tagEvent carry the horizon, and the note names it", () => {
    const idea = tagIdea({ coin: "BTC", side: "short" }, [nar({ horizon: "long", assets: [{ symbol: "BTC", ifYes: "down" }] })], 0);
    expect(idea?.tags[0]?.horizon).toBe("long");
    expect(idea?.note).toContain('with long-term "');
    expect(tagIdea({ coin: "BTC", side: "long" }, [nar()], 0)?.tags[0]?.horizon).toBeNull();
    expect(tagEvent(ev({ coin: "BTC", side: "long" }), [nar({ horizon: "short" })]).narratives[0]?.horizon).toBe("short");
  });

  test("crowdOn: funding past the narrative_crowded thresholds, read against the expected move", () => {
    expect(crowdOn("up", 0.02)).toBe("with");
    expect(crowdOn("up", -0.02)).toBe("against");
    expect(crowdOn("down", -0.02)).toBe("with");
    expect(crowdOn("down", 0.02)).toBe("against");
    expect(crowdOn("up", 0.01)).toBeNull();
    expect(crowdOn(null, 0.02)).toBeNull();
    const t = tagIdea({ coin: "BTC", side: "long" }, [nar()], 0.02)!;
    expect(t.tags[0]?.crowd).toBe("with");
    expect(t.note).toContain("crowd already long for it");
  });
});

describe("loadNarratives", () => {
  test("reads narratives/*.json from a folder without a token and names the files it skipped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    writeFileSync(join(dir, "fed-cut-dec.json"), JSON.stringify(nar()));
    writeFileSync(join(dir, "broken.json"), "{");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const r = await loadNarratives({ RADAR_NARRATIVES_DIR: dir });
    expect(r.list.map((n) => n.slug)).toEqual(["fed-cut-dec"]);
    expect(r.note).toBe("1 open of 1 (deployed copy); skipped not JSON");
  });

  test("with RADAR_GITHUB_TOKEN reads them from GitHub's default branch", async () => {
    const seen: string[] = [];
    const f = (async (u: RequestInfo | URL) => {
      const url = String(u);
      seen.push(url);
      if (url.includes("/contents/narratives?")) return Response.json([{ name: "fed-cut-dec.json", path: "narratives/fed-cut-dec.json", sha: "a", type: "file" }]);
      if (url.includes("/contents/narratives/fed-cut-dec.json")) return new Response(JSON.stringify(nar()));
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
    const r = await loadNarratives({ RADAR_GITHUB_TOKEN: "t", RADAR_NARRATIVES_DIR: "/nonexistent" }, f);
    expect(r.list.map((n) => n.slug)).toEqual(["fed-cut-dec"]);
    expect(r.note).toBe("1 open of 1 (github main)");
    expect(seen.every((u) => u.includes("ref=main"))).toBe(true);
  });

  test("a GitHub failure falls back to the deployed copy", async () => {
    const f = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
    const r = await loadNarratives({ RADAR_GITHUB_TOKEN: "t", RADAR_NARRATIVES_DIR: "/nonexistent" }, f);
    expect(r.list).toEqual([]);
    expect(r.note).toContain("none read");
    expect(r.note).toContain("github 500");
  });
});
