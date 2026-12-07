// The two watch triggers ported from propr-desk: the 24h range break on a closed 1h bar (agent/src/vol.ts's other half)
// and the wire shock headline (agent/src/rss.ts, retuned for crypto). Plus the wake rule that lets the desk's own high
// wake and a wire shock past the floor. No network.
import { describe, expect, test } from "bun:test";
import type { Bar } from "../src/types.ts";
import { deskItem } from "../src/watch/queue.ts";
import { rangeBreakCandidates, RANGE_BARS } from "../src/watch/triggers.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";
import { emptyWire, fetchFeeds, isShock, parseFeed, wireItems, WIRE_GAP_MS, type FeedItem } from "../src/watch/wire.ts";

const H = 3_600_000, M = 60_000;
const NOW = Date.UTC(2026, 11, 7, 14, 5);
const bars = (lastClose: number): Bar[] =>
  Array.from({ length: RANGE_BARS + 1 }, (_, i) => {
    const t = Date.UTC(2026, 11, 7, 14) - (RANGE_BARS + 1 - i) * H;
    return i === RANGE_BARS ? { t, o: 100, h: Math.max(101, lastClose), l: Math.min(99, lastClose), c: lastClose, v: 1 } : { t, o: 100, h: 102, l: 98, c: 100, v: 1 };
  });

describe("range break", () => {
  test("a closed 1h bar outside the prior 24h range fires once, with the break's side", () => {
    const up = rangeBreakCandidates("BTC", bars(103), NOW);
    expect(up.map((c) => [c.kind, c.side, c.severity])).toEqual([["range_break", "long", "medium"]]);
    expect(rangeBreakCandidates("BTC", bars(97), NOW)[0]!.side).toBe("short");
    expect(up[0]!.key).toBe(`BTC|range_break|${Date.UTC(2026, 11, 7, 13)}`);
  });
  test("inside the range, a stale close or too little history: nothing", () => {
    expect(rangeBreakCandidates("BTC", bars(101), NOW)).toEqual([]);
    expect(rangeBreakCandidates("BTC", bars(103), NOW + 40 * M)).toEqual([]);
    expect(rangeBreakCandidates("BTC", bars(103).slice(-10), NOW)).toEqual([]);
  });
});

describe("wire shocks", () => {
  test("the shock words, and quantum only with cryptography", () => {
    expect(isShock("Major exchange hacked, withdrawals halted")).toBe(true);
    expect(isShock("USDe depegs as redemptions pile up")).toBe(true);
    expect(isShock("NSA warns quantum computers could break bitcoin encryption")).toBe(true);
    expect(isShock("New quantum chip sets a coherence record")).toBe(false);
    expect(isShock("Bitcoin plunges 5% as stocks slide")).toBe(false);
  });

  test("RSS and Atom parse, entities decoded", () => {
    const xml = `<rss><item><title><![CDATA[Exchange &amp;#x2019;s wallet drained]]></title><pubDate>Mon, 07 Dec 2026 13:50:00 GMT</pubDate></item><entry><title>Atom one</title><updated>2026-12-07T13:40:00Z</updated></entry><item><title>no date</title></item></rss>`;
    expect(parseFeed(xml, "x.com").map((x) => x.title)).toEqual(["Exchange ’s wallet drained", "Atom one"]);
  });

  test("the first read learns; a new shock then queues one high item; the gap holds the next", () => {
    const old: FeedItem = { title: "Exchange hacked overnight", source: "a", at: NOW - 20 * M };
    const s1 = wireItems([old], emptyWire(), NOW);
    expect(s1.items).toEqual([]);
    const fresh: FeedItem = { title: "Stablecoin issuer halts trading after depeg", source: "b", at: NOW + 4 * M };
    const s2 = wireItems([fresh, old], s1.state, NOW + 5 * M);
    expect(s2.items.map((x) => [x.kind, x.severity])).toEqual([["wire_shock", "high"]]);
    expect(s2.items[0]!.text).toContain("halts trading");
    const again: FeedItem = { title: "Second chain halts trading", source: "c", at: NOW + 9 * M };
    expect(wireItems([again, fresh, old], s2.state, NOW + 10 * M).items).toEqual([]);
    expect(wireItems([again, fresh, old], s2.state, NOW + 5 * M + WIRE_GAP_MS).items.length).toBe(1);
  });

  test("a feed that fails is skipped and named", async () => {
    const f = (async (url: string) => (String(url).includes("good") ? new Response(`<rss><item><title>t</title><pubDate>${new Date(NOW).toUTCString()}</pubDate></item></rss>`) : new Response("", { status: 500 }))) as typeof fetch;
    const r = await fetchFeeds(["https://good.example/rss", "https://bad.example/rss"], f);
    expect(r.items.length).toBe(1);
    expect(r.failed).toEqual(["bad.example"]);
  });
});

describe("wake: desk_wake and wire_shock pass the floor", () => {
  const item = (kind: "desk_wake" | "wire_shock", severity: "high" | "medium") => deskItem({ kind, severity, coin: "", text: kind, at: new Date(NOW).toISOString(), detail: {} });
  const cfg = wakeConfig({ RADAR_WAKE_MIN_GAP_MIN: "60" });
  test("a high one wakes 10 min after the last wake, under the hour gap", () => {
    expect(queueWake([item("wire_shock", "high")], NOW + M, NOW - 15 * M, cfg)).toMatchObject({ wake: true, reason: "wire shock" });
    expect(queueWake([item("desk_wake", "high")], NOW + M, NOW - 15 * M, cfg)).toMatchObject({ wake: true, reason: "desk wake" });
  });
  test("under the floor, or a medium desk wake: no", () => {
    expect(queueWake([item("desk_wake", "high")], NOW + M, NOW - 5 * M, cfg).wake).toBe(false);
    expect(queueWake([item("desk_wake", "medium")], NOW + M, NOW - 15 * M, cfg).wake).toBe(false);
  });
});
