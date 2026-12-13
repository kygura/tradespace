import { describe, expect, test } from "bun:test";
import type { RadarSignal, RadarSignalsView } from "./api";
import { foldLine, signalRows } from "./signals";

const sig = (id: string, o: Partial<RadarSignal> = {}): RadarSignal => ({ id, ts: "2026-12-13T10:00:00Z", severity: "medium", coin: "BTC", kind: "funding_extreme", text: id, blocked: false, reviewedAt: null, ...o });

describe("signalRows", () => {
  test("without a fold (an older server): unreviewed first, then reviewed", () => {
    const v = { items: [sig("a", { reviewedAt: "2026-12-13T11:00:00Z" }), sig("b")] };
    expect(signalRows(v).map((r) => r.id)).toEqual(["b", "a"]);
  });
  test("with a fold: stand-alone items and coin rows by severity, then the reviewed items", () => {
    const v: Pick<RadarSignalsView, "items" | "folded"> = {
      items: [sig("old", { reviewedAt: "2026-12-13T09:00:00Z" })],
      folded: {
        header: "2 listed · 1 weaker over cap", cap: 1, overCap: 1,
        own: [sig("order", { kind: "order_proposed", severity: "medium", coin: "" })],
        rows: [{ key: "2026-12-13|BTC", day: "2026-12-13", coin: "BTC", severity: "high", kinds: ["range_break", "funding_extreme"], parts: [sig("p1", { severity: "high", kind: "range_break" }), sig("p2", { repeats: 2 })], firstAt: "2026-12-13T09:00:00Z", lastAt: "2026-12-13T10:00:00Z", blocked: false }],
        over: [{ key: "2026-12-13|ETH", day: "2026-12-13", coin: "ETH", severity: "medium", kinds: ["oi_drop"], ids: ["e"], lastAt: "2026-12-13T10:00:00Z" }],
      },
    };
    const rows = signalRows(v);
    expect(rows.map((r) => r.id)).toEqual(["2026-12-13|BTC", "order", "old"]);
    expect(rows[0]).toMatchObject({ kinds: ["range_break", "funding_extreme"], count: 4, text: "p1", reviewedAt: null });
    expect(foldLine(v)).toBe("2 listed · 1 weaker over cap (ETH)");
  });
  test("no fold line without a fold or with nothing unreviewed", () => {
    expect(foldLine({})).toBeNull();
    expect(foldLine({ folded: { header: "0 listed", cap: 8, overCap: 0, own: [], rows: [], over: [] } })).toBeNull();
  });
});
