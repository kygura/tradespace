import { describe, expect, test } from "bun:test";
import { evidenceLine, tagVolatility, VOL, volRead, readVolatility, withEvidence } from "../src/volatility.ts";
import { ideaAlert } from "../src/format.ts";
import type { Bar, Idea } from "../src/types.ts";

const H4 = 4 * 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

/** 4h bars per segment: "walk" is a random walk with moves of `vol`, "range" holds around the segment's first price
 * (a quiet, mean-reverting range), "trend" climbs `vol` a bar. Deterministic noise. */
type Seg = [n: number, vol: number, mode?: "walk" | "range" | "trend"];
function bars(segments: Seg[], start = 100): Bar[] {
  const out: Bar[] = [];
  let px = start;
  let s = 11;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32 - 0.5) * 2;
  for (const [n, vol, mode = "walk"] of segments) {
    const center = px;
    for (let k = 0; k < n; k++) {
      const o = px;
      px = mode === "range" ? center * Math.exp(vol * rnd()) : mode === "trend" ? px * Math.exp(vol * (1 + 0.2 * rnd())) : px * Math.exp(vol * rnd());
      out.push({ t: T0 + out.length * H4, o, h: Math.max(o, px) * (1 + vol / 3), l: Math.min(o, px) * (1 - vol / 3), c: px, v: 1 });
    }
  }
  return out;
}

const QUIET: Seg[] = [[260, 0.02], [40, 0.002, "range"]];

const NEED = VOL.length + VOL.lookback + 1;

describe("volatility compression (4h)", () => {
  test("too little history reads nothing", () => {
    expect(volRead("BTC", bars([[NEED - 1, 0.01]]))).toBeNull();
  });

  test("a long quiet stretch after normal trading reads compressed, with the range edges", () => {
    const r = volRead("BTC", bars(QUIET))!;
    expect(r.state).toBe("compressed");
    expect(r.bbwp).toBeLessThanOrEqual(VOL.bbwpMax);
    expect(r.hvp).toBeLessThanOrEqual(VOL.hvpMax);
    expect(["high", "mid"]).toContain(r.squeeze);
    expect(r.range.hi).toBeGreaterThan(r.range.lo);
    expect(r.tf).toBe("4h");
    expect(r.note).toContain("side open");
  });

  test("a burst out of the quiet stretch reads fired, and says how many bars ago", () => {
    const r = volRead("BTC", bars([...QUIET, [2, 0.02, "trend"]]))!;
    expect(r.state).toBe("fired");
    expect(r.firedBarsAgo).not.toBeNull();
    expect(r.firedBarsAgo!).toBeLessThan(VOL.fireFresh);
  });

  test("a volatility spike reads stretched", () => {
    const r = volRead("ETH", bars([[280, 0.01], [25, 0.06]]))!;
    expect(r.state).toBe("stretched");
    expect(Math.max(r.bbwp, r.hvp)).toBeGreaterThanOrEqual(VOL.stretched);
  });

  test("steady trading reads normal", () => {
    expect(volRead("ETH", bars([[320, 0.015]]))!.state).toBe("normal");
  });

  test("an idea is annotated, never rescored or resized", () => {
    const r = volRead("BTC", bars(QUIET))!;
    const idea: Idea = { coin: "BTC", side: "long", setup: "short_squeeze_loading", thesis: "", entry: 100, stop: 99, target: 103, rr: 3, invalidation: "", signals: [], score: 2 };
    const tagged = tagVolatility(idea, { BTC: r });
    expect(tagged.volatility?.state).toBe("compressed");
    expect({ ...tagged, volatility: undefined }).toEqual({ ...idea, volatility: undefined });
    expect(ideaAlert(tagged)).toContain("compressed");
    // a normal read adds nothing
    const n = volRead("BTC", bars([[320, 0.015]]))!;
    expect(tagVolatility(idea, { BTC: n }).volatility).toBeUndefined();
  });

  test("readVolatility drops the open bar, reports the venue and never throws", async () => {
    const b = bars(QUIET);
    const now = b.at(-1)!.t + H4 + 60_000;
    const open = { ...b.at(-1)!, t: b.at(-1)!.t + H4, c: b.at(-1)!.c * 1.2 };
    const rows = [...b, open].map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: "1" }));
    const seen: string[] = [];
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      seen.push(`${body.req.coin}:${body.req.interval}`);
      if (body.req.coin === "ETH") return new Response("down", { status: 500 });
      return new Response(JSON.stringify(rows), { status: 200 });
    }) as typeof fetch;
    const venues: Record<string, string> = {};
    const out = await readVolatility(["BTC", "ETH"], f, now, venues);
    expect(new Set(seen)).toEqual(new Set(["BTC:4h", "ETH:4h"]));
    expect(out.BTC!.at).toBe(b.at(-1)!.t);
    expect(out.ETH).toBeUndefined();
    expect(venues.volatility).toContain("partial");
  });

  test("the evidence line carries squeeze, live OI, funding and spot vs perp volume, and changes nothing else", () => {
    const r = { ...volRead("BTC", bars(QUIET))!, volume: { spotZ6h: 2.1, perpZ6h: 0.4, gap: 1.7 } };
    const f = { oiChg4h: 0.031, oiChg24h: -0.052, oiUsd: 2.4e9, oiSource: "binance" as const, fundingApr: 18, fundingSpreadApr: 9 };
    const line = evidenceLine(r, f);
    expect(line).toContain("squeeze 4h compressed");
    expect(line).toContain("OI 4h +3.1%, 24h -5.2% (binance), $2.40B");
    expect(line).toContain("funding +18% APR on Hyperliquid, spread 9% across venues");
    expect(line).toContain("volume 6h z spot 2.1 vs perp 0.4 (gap +1.70)");
    const unread = evidenceLine({ ...r, volume: undefined }, { ...f, oiChg4h: null, oiChg24h: null, oiSource: null, fundingSpreadApr: null });
    expect(unread).toContain("OI change unread");
    expect(unread).toContain("spot/perp volume unread");
    const idea: Idea = { coin: "BTC", side: "short", setup: "fade_extension", thesis: "", entry: 100, stop: 101, target: 97, rr: 3, invalidation: "", signals: [], score: 2 };
    const out = withEvidence(idea, { BTC: r }, f as never);
    expect(out.evidence).toBe(line);
    expect({ ...out, evidence: undefined, volatility: undefined }).toEqual({ ...idea, evidence: undefined, volatility: undefined });
    expect(withEvidence({ ...idea, coin: "SOL" }, { BTC: r }, f as never).evidence).toBeUndefined();
  });
});
