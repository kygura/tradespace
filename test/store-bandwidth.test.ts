// What keeps the desk's store (Upstash, billed by the byte, 10 GB a month free) small: reviewed queue items leave the
// document REVIEWED_KEEP after their review (their ids kept SEEN_KEEP so nothing is queued twice), the verdict record's
// crowd readings sit in a hash beside it, and the desk's 1m inbox pass reads the inbox only when it moved.
import { describe, expect, test } from "bun:test";
import { MemoryKv, type Kv } from "../src/journal/store.ts";
import { parseTimeframe } from "../src/timeframe.ts";
import { VERDICT_KEY, VERDICT_SRC_KEY, VERDICT_TAKES_KEY, hydrateVerdicts, readVerdicts, recordVerdicts, slimVerdict, type VerdictRecord } from "../src/verdicts/record.ts";
import { PAYLOAD_KEY, REVIEWED_KEEP, SEEN_KEEP, ackSignals, appendSignals, deskItem, emptyQueue, pruneReviewed, readQueue, updateQueue, writeQueue, type QueuedSignal } from "../src/watch/queue.ts";
import { INBOX_KEY, readInboxIfMoved } from "../src/desk/inbox-store.ts";

const H = 3_600_000;
const NOW = Date.parse("2026-12-16T12:00:00Z");
const keepMs = parseTimeframe(REVIEWED_KEEP)! * 60_000;
const seenMs = parseTimeframe(SEEN_KEEP)! * 60_000;
const item = (id: string, at: number, reviewedAt: number | null, big = false): QueuedSignal => ({
  ...deskItem({ id, kind: "desk_wake", severity: "medium", coin: "", text: id, at: new Date(at).toISOString(), detail: big ? { blob: "x".repeat(600) } : null }),
  reviewedAt: reviewedAt == null ? null : new Date(reviewedAt).toISOString(),
});

describe("signal queue retention", () => {
  test("reviewed items leave REVIEWED_KEEP after review; unreviewed ones stay however old; ids are remembered", () => {
    const q = { ...emptyQueue(), items: [item("fresh", NOW - H, NOW - H), item("old-reviewed", NOW - 10 * H, NOW - keepMs - 60_000), item("old-unreviewed", NOW - 30 * H, null)] };
    const p = pruneReviewed(q, NOW);
    expect(p.items.map((x) => x.id)).toEqual(["fresh", "old-unreviewed"]);
    expect(p.seen).toEqual({ "old-reviewed": NOW - 10 * H });
    expect(pruneReviewed(p, NOW)).toBe(p);
    // Past SEEN_KEEP the id is forgotten (and by then "fresh" has left the document in its turn).
    expect(pruneReviewed(p, NOW - 10 * H + seenMs + 60_000).seen).toEqual({ fresh: NOW - H });
  });

  test("an id that left the document is not queued again and acks as already reviewed", () => {
    const q = pruneReviewed({ ...emptyQueue(), items: [item("halt-of-the-day", NOW - 8 * H, NOW - 7 * H)] }, NOW);
    expect(q.items).toEqual([]);
    const again = appendSignals(q, [item("halt-of-the-day", NOW, null)], { regime: null, profiles: null, at: new Date(NOW).toISOString() });
    expect(again.items).toEqual([]);
    expect(ackSignals(q, ["halt-of-the-day", "nope"], new Date(NOW).toISOString())).toMatchObject({ acked: [], already: ["halt-of-the-day"], unknown: ["nope"] });
  });

  test("every write prunes, and the pruned items' payloads leave the hash", async () => {
    const kv = new MemoryKv();
    const start = { ...emptyQueue(), items: [item("a", NOW - 9 * H, null, true), item("b", NOW - H, null, true)] };
    const w = await writeQueue(kv, 0, start, null, NOW - 9 * H);
    expect(Object.keys((await kv.hmget(PAYLOAD_KEY, ["a", "b"])).filter(Boolean))).toHaveLength(2);
    // "a" reviewed 8h ago; the ack of "b" now writes, and "a" goes with its payload.
    const reviewed = { ...w!, items: w!.items.map((x) => (x.id === "a" ? { ...x, reviewedAt: new Date(NOW - 8 * H).toISOString() } : x)) };
    await writeQueue(kv, 1, reviewed, w, NOW - 8 * H);
    await updateQueue(kv, (q) => ({ queue: ackSignals(q, ["b"], new Date(NOW).toISOString()).queue, value: null }), NOW);
    const { queue } = await readQueue(kv);
    expect(queue.items.map((x) => [x.id, !!x.reviewedAt])).toEqual([["b", true]]);
    expect(await kv.hmget(PAYLOAD_KEY, ["a", "b"])).toEqual([null, expect.anything()]);
  });
});

describe("verdict record", () => {
  const rec = (id: string, at: number): VerdictRecord => ({
    id, coin: "BTC", kind: "move_2sigma", severity: "high", ts: new Date(at).toISOString(), px: 1, signalSide: "long", verdict: "pass", side: "long", kill: null, target: null, reason: "r", at: new Date(at).toISOString(), mark: 1, v: 3,
    crowd: { coin: "BTC", crowdSide: "long", crowding: 0.4, against: false, breaking: false, at: new Date(at).toISOString(), src: [{ source: "funding", venue: "hyperliquid", at: new Date(at).toISOString(), raw: 10 }], proof: [] },
  } as VerdictRecord);

  test("the document keeps the crowd's conclusion, the readings go to the hash, and an older doc is split on its next write", async () => {
    const kv = new MemoryKv();
    // A document written before the split: readings on every record.
    await kv.setIfVersion(VERDICT_KEY, 0, { items: [rec("old", NOW - H)], updatedAt: null });
    await recordVerdicts(kv, [rec("new", NOW)], new Date(NOW).toISOString());
    const doc = await readVerdicts(kv);
    expect(doc.items.map((x) => [x.id, x.crowdStored, x.crowd?.src.length, x.crowd?.crowdSide])).toEqual([["new", true, 0, "long"], ["old", true, 0, "long"]]);
    const full = await hydrateVerdicts(kv, doc.items);
    expect(full.map((x) => [x.id, x.crowdStored, x.crowd?.src[0]?.raw])).toEqual([["new", undefined, 10], ["old", undefined, 10]]);
    expect(JSON.stringify(slimVerdict(rec("x", NOW)).slim).length).toBeLessThan(JSON.stringify(rec("x", NOW)).length);
    expect((await kv.hkeys(VERDICT_SRC_KEY)).sort()).toEqual(["new", "old"]);
  });

  test("only a recorded take moves the takes marker the desk watches", async () => {
    const kv = new MemoryKv();
    await recordVerdicts(kv, [rec("p1", NOW)], new Date(NOW).toISOString());
    expect(await kv.version(VERDICT_TAKES_KEY)).toBe(0);
    await recordVerdicts(kv, [{ ...rec("t1", NOW), verdict: "take", kill: 0.9, target: 1.2 }], new Date(NOW).toISOString());
    expect(await kv.version(VERDICT_TAKES_KEY)).toBe(1);
    await recordVerdicts(kv, [{ ...rec("t1", NOW), verdict: "take" }], new Date(NOW).toISOString());
    expect(await kv.version(VERDICT_TAKES_KEY)).toBe(1);
  });
});

describe("inbox poll", () => {
  test("reads the whole inbox only when its version moved", async () => {
    const kv = new MemoryKv();
    await kv.setIfVersion(INBOX_KEY, 0, { items: [], modes: {}, updatedAt: null });
    let full = 0;
    const counted = new Proxy(kv, { get: (t, p, r) => (p === "getVersioned" ? (k: string) => (full++, t.getVersioned(k)) : Reflect.get(t, p, r)) }) as Kv;
    await readInboxIfMoved(counted);
    await readInboxIfMoved(counted);
    expect(full).toBe(1);
    await kv.setIfVersion(INBOX_KEY, 1, { items: [], modes: {}, updatedAt: "moved" });
    expect((await readInboxIfMoved(counted)).updatedAt).toBe("moved");
    expect(full).toBe(2);
  });
});
