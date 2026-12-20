// Conditional GETs (src/journal/etag.ts): the helper, and the polled routes answering 304 from one small version read
// (signals, frames, proposals, theses) until something they depend on moves.
import { describe, expect, test } from "bun:test";
import { etag, nextAfter, notModified, queryPart, tagHash, withEtag } from "../src/journal/etag.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv, type Kv } from "../src/journal/store.ts";
import { emptyQueue, QUEUE_KEY, type QueuedSignal } from "../src/watch/queue.ts";
import { FRAMES_VER_KEY, framesDeadline, framesVersion, readFrames, SOURCE_STALE_MIN, writeEarly, writeFrame } from "../src/desk/frames.ts";
import { PROPOSALS_KEY } from "../src/exec/approvals.ts";
import { MIGRATED_KEY } from "../src/thesis/service.ts";

const MIN = 60_000;
const DOC = `## Bias
Neutral.

## Levels
| Level | Kind | What happens there |
| --- | --- | --- |
| 92,000 | resistance | the breakdown level |
`;

const req = (h?: string) => new Request("https://desk.example/x", { headers: h ? { "if-none-match": h } : {} });

describe("the helper", () => {
  test("a tag for the same parts matches, weak or strong, alone or in a list; other parts don't", () => {
    const t = etag(["a", 1]);
    expect(t).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(notModified(req(t), ["a", 1])!.status).toBe(304);
    expect(notModified(req(t.slice(2)), ["a", 1])!.status).toBe(304);
    expect(notModified(req(`W/"zzz", ${t}`), ["a", 1])!.status).toBe(304);
    expect(notModified(req(t), ["a", 2])).toBeNull();
    expect(notModified(req(), ["a", 1])).toBeNull();
    const r = notModified(req(t), ["a", 1])!;
    expect(r.headers.get("etag")).toBe(t);
    expect(r.headers.get("cache-control")).toBe("private, no-cache");
  });

  test("a tag with an `until` stops matching at that time", () => {
    const now = 1_000_000;
    const t = etag(["a"], now + MIN);
    expect(t).toContain(tagHash(["a"]) + ".");
    expect(notModified(req(t), ["a"], now)!.status).toBe(304);
    expect(notModified(req(t), ["a"], now + MIN - 1)!.status).toBe(304);
    expect(notModified(req(t), ["a"], now + MIN)).toBeNull();
  });

  test("withEtag tags a 200 as private revalidation and leaves errors alone; nextAfter and queryPart", async () => {
    const ok = withEtag(new Response("{}", { headers: { "cache-control": "no-store" } }), ["x"]);
    expect(ok.headers.get("etag")).toBe(etag(["x"]));
    expect(ok.headers.get("cache-control")).toBe("private, no-cache");
    const err = withEtag(new Response("{}", { status: 400, headers: { "cache-control": "no-store" } }), ["x"]);
    expect(err.headers.get("etag")).toBeNull();
    expect(err.headers.get("cache-control")).toBe("no-store");
    expect(nextAfter([5, null, 3, 10, 1], 2)).toBe(3);
    expect(nextAfter([1, 2], 2)).toBeNull();
    expect(queryPart("https://x/a?b=2&a=1&__path=z")).toEqual([["a", "1"], ["b", "2"]]);
    expect(queryPart("https://x/a?a=1&b=2")).toEqual(queryPart("https://x/a?b=2&a=1"));
  });
});

/** A MemoryKv that counts reads by method and key. */
function counted() {
  const kv = new MemoryKv();
  const reads: string[] = [];
  for (const m of ["get", "getVersioned", "version", "versions", "hmget"] as const) {
    const orig = (kv[m] as (...a: unknown[]) => Promise<unknown>).bind(kv);
    (kv as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
      reads.push(`${m} ${JSON.stringify(a[0])}`);
      return orig(...a);
    };
  }
  return { kv, reads };
}

const ENV = { APP_PASSWORD: "pw", GLASSNODE_REPORTS_DIR: "/nonexistent-reports-dir" };
const AUTH = "Basic " + Buffer.from("desk:pw").toString("base64");
const get = (app: ReturnType<typeof createApp>, path: string, tag?: string | null) =>
  app(new Request(`https://desk.example${path}`, { headers: { authorization: AUTH, ...(tag ? { "if-none-match": tag } : {}) } }));

const sig = (i: number): QueuedSignal =>
  ({ id: `s${i}`, kind: "move_2sigma", severity: "high", coin: "BTC", ts: new Date(Date.UTC(2026, 11, 20, 10, i)).toISOString(), text: `move ${i}`, reviewedAt: null }) as unknown as QueuedSignal;
async function writeQueue(kv: Kv, items: QueuedSignal[]) {
  const { version } = await kv.getVersioned(QUEUE_KEY);
  expect(await kv.setIfVersion(QUEUE_KEY, version, { ...emptyQueue(), items })).toBe(true);
}

describe("GET /api/signals", () => {
  test("an unchanged queue answers 304 from one version read; a write, another query or another stale line answers 200", async () => {
    const { kv, reads } = counted();
    await writeQueue(kv, [sig(0)]);
    let stale: string | null = null;
    const app = createApp({ env: ENV, journal: new Journal(kv), server: { stale: () => stale } });
    const path = "/api/signals?brief=1&byCoin=1&limit=50";
    const a = await get(app, path);
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("private, no-cache");
    const tag = a.headers.get("etag")!;
    expect(tag).toBeTruthy();
    expect(((await a.json()) as { items: unknown[] }).items).toHaveLength(1);

    reads.length = 0;
    const b = await get(app, path, tag);
    expect(b.status).toBe(304);
    expect(await b.text()).toBe("");
    expect(reads).toEqual([`version "${QUEUE_KEY}"`]);

    // The same query in another order is the same tag.
    expect((await get(app, "/api/signals?limit=50&byCoin=1&brief=1", tag)).status).toBe(304);
    expect((await get(app, "/api/signals?brief=1&limit=50", tag)).status).toBe(200);

    stale = "watch 14m old";
    expect((await get(app, path, tag)).status).toBe(200);
    stale = null;

    await writeQueue(kv, [sig(1), sig(0)]);
    const c = await get(app, path, tag);
    expect(c.status).toBe(200);
    expect(c.headers.get("etag")).not.toBe(tag);
    expect(((await c.json()) as { items: unknown[] }).items).toHaveLength(2);
    expect((await get(app, path, c.headers.get("etag"))).status).toBe(304);
  });
});

describe("GET /api/frames", () => {
  test("every frame, source or early write bumps desk:frames:ver, after the write", async () => {
    const kv = new MemoryKv();
    const now = Date.now();
    expect(await framesVersion(kv)).toBe(0);
    await writeFrame(kv, { frame: "ltf", markdown: DOC, reason: "first" }, "routine", now);
    expect(await framesVersion(kv)).toBe(1);
    await writeEarly(kv, "ltf", { at: new Date(now + 1).toISOString(), id: "a1", reason: "on-chain" });
    expect(await kv.get(FRAMES_VER_KEY)).toBe(2);
  });

  test("an unchanged store answers 304 from one small read; a rewrite or an early request answers 200", async () => {
    const { kv, reads } = counted();
    await writeFrame(kv, { frame: "ltf", markdown: DOC, reason: "first" }, "routine", Date.now());
    const app = createApp({ env: ENV, journal: new Journal(kv) });
    const a = await get(app, "/api/frames");
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("private, no-cache");
    const tag = a.headers.get("etag")!;
    // The LTF document comes due by time alone: the tag says when.
    expect(tag).toContain(".");

    reads.length = 0;
    const b = await get(app, "/api/frames", tag);
    expect(b.status).toBe(304);
    expect(reads).toEqual([`get "${FRAMES_VER_KEY}"`]);

    await writeFrame(kv, { frame: "ltf", markdown: DOC, reason: "second" }, "routine", Date.now());
    const c = await get(app, "/api/frames", tag);
    expect(c.status).toBe(200);
    const body = (await c.json()) as { frames: Array<{ frame: string; doc: { reason: string } | null }> };
    expect(body.frames.find((f) => f.frame === "ltf")!.doc!.reason).toBe("second");
    const tag2 = c.headers.get("etag")!;
    expect((await get(app, "/api/frames", tag2)).status).toBe(304);

    await writeEarly(kv, "ltf", { at: new Date(Date.now() + 1000).toISOString(), id: "a1", reason: "on-chain" });
    const d = await get(app, "/api/frames", tag2);
    expect(d.status).toBe(200);
    expect(((await d.json()) as { frames: Array<{ frame: string; due: boolean }> }).frames.find((f) => f.frame === "ltf")!.due).toBe(true);
  });

  test("the deadline is the first time a frame comes due or a source goes stale, rounded as ageMin rounds", async () => {
    const kv = new MemoryKv();
    const t0 = Date.UTC(2026, 11, 20, 12);
    await writeFrame(kv, { frame: "ltf", markdown: DOC, reason: "x" }, "routine", t0);
    await writeFrame(kv, { frame: "htf", markdown: DOC, reason: "x" }, "routine", t0 - 30 * MIN);
    const cadence = { htf: 240, ltf: 60 };
    const now = t0 + 5 * MIN;
    const frames = await readFrames(kv, cadence, now);
    const src = [{ source: "glassnode" as const, doc: { dataAsOf: new Date(t0).toISOString() } as never, ageMin: 5, stale: false }];
    const dl = framesDeadline(frames, cadence, src, now)!;
    expect(dl).toBe(t0 + 59.5 * MIN);
    // Just before the deadline it is not due; at the deadline it is.
    expect((await readFrames(kv, cadence, dl - 1)).find((f) => f.frame === "ltf")!.due).toBe(false);
    expect((await readFrames(kv, cadence, dl)).find((f) => f.frame === "ltf")!.due).toBe(true);
    // With both frames due, only the source's staleness is left.
    const late = t0 + 300 * MIN;
    expect(framesDeadline(await readFrames(kv, cadence, late), cadence, src, late)).toBe(t0 + (SOURCE_STALE_MIN + 0.5) * MIN);
  });
});

describe("GET /api/propr/proposals", () => {
  test("304 while the queue and the trade mode stay put, until the next pending proposal expires", async () => {
    const kv = new MemoryKv();
    const now = Date.now();
    const expires = new Date(now + 10 * MIN).toISOString();
    expect(await kv.setIfVersion(PROPOSALS_KEY, 0, [{ id: "p1", source: "agent", status: "pending", created: new Date(now).toISOString(), expires, decidedAt: null, reasons: [] }])).toBe(true);
    const app = createApp({ env: { ...ENV, PROPR_ACCOUNT_ID: "acct-1" }, journal: new Journal(kv) });
    const a = await get(app, "/api/propr/proposals");
    expect(a.status).toBe(200);
    const tag = a.headers.get("etag")!;
    expect((await get(app, "/api/propr/proposals", tag)).status).toBe(304);
    // The tag carries the expiry: past it, the same versions no longer match.
    const r = new Request("https://x", { headers: { "if-none-match": tag } });
    expect(notModified(r, ["proposals", 1, "approval", null, "b"], Date.parse(expires))).toBeNull();
    expect(tag).toContain("." + Date.parse(expires).toString(36));
    // A settings change that moves the trade mode is a new tag.
    await kv.set("desk:settings", { settings: { tradeMode: "auto", tradeModeAccount: "acct-1" }, updatedAt: new Date(now).toISOString() });
    const b = await get(app, "/api/propr/proposals", tag);
    expect(b.status).toBe(200);
    expect(((await b.json()) as { tradeMode: string }).tradeMode).toBe("auto");
  });
});

describe("GET /api/thesis", () => {
  test("the migration reads the journal only when it moved; an unchanged ledger answers 304", async () => {
    const { kv, reads } = counted();
    const journal = new Journal(kv);
    const app = createApp({ env: ENV, journal });
    const a = await get(app, "/api/thesis?status=open");
    expect(a.status).toBe(200);
    expect(((await a.json()) as { items: unknown[] }).items).toHaveLength(0);
    expect(await kv.get(MIGRATED_KEY)).toBe(0);
    const tag = a.headers.get("etag")!;

    reads.length = 0;
    expect((await get(app, "/api/thesis?status=open", tag)).status).toBe(304);
    expect(reads.some((r) => r.startsWith('get "journal"'))).toBe(false);
    // A miss with the journal unmoved does not read the journal either.
    reads.length = 0;
    expect((await get(app, "/api/thesis?status=open")).status).toBe(200);
    expect(reads.some((r) => r.startsWith('get "journal"'))).toBe(false);

    // An old per-coin thesis saved in the journal: the version moves, the next read migrates it.
    await journal.update((d) => void d.theses.push({ coin: "ETH", bias: "long", text: "reclaim", invalidation: 3000, review_by: null, updated: new Date().toISOString() }));
    const b = await get(app, "/api/thesis?status=open", tag);
    expect(b.status).toBe(200);
    expect(((await b.json()) as { items: Array<{ thesis: { subject: { key: string } } }> }).items.map((i) => i.thesis.subject.key)).toEqual(["ETH"]);
    const tag2 = b.headers.get("etag")!;
    // The migration wrote after the tag's versions were read: one more full answer, then 304s.
    const c = await get(app, "/api/thesis?status=open", tag2);
    const tag3 = c.status === 304 ? tag2 : c.headers.get("etag")!;
    expect((await get(app, "/api/thesis?status=open", tag3)).status).toBe(304);

    const d = await get(app, "/api/thesis/asset/ETH");
    expect(d.status).toBe(200);
    expect((await get(app, "/api/thesis/asset/ETH", d.headers.get("etag"))).status).toBe(304);
  });
});
