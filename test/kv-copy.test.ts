// The store copy between Upstash and SQLite (src/server/kv-copy.ts), both ways, over the fake Upstash
// (test/fixtures/upstash.ts): what RedisKv wrote reads back the same through SqliteKv, and the other way round.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisKv, type Kv } from "../src/journal/store.ts";
import { SqliteKv } from "../src/journal/sqlite-kv.ts";
import { copyKv, formatReport, skipReason, UPSTASH_PREFIX } from "../src/server/kv-copy.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";

const URL = "https://x.upstash.io";
const file = () => join(mkdtempSync(join(tmpdir(), "kv-copy-")), "kv.db");

/** A small store as the app writes it, plus keys the copy must skip. */
async function seed(kv: Kv, raw: (cmd: string[]) => Promise<unknown>) {
  await kv.set("journal", { version: 1, trades: [{ id: "t1", px: 1.5 }], note: "ünïcode" });
  await kv.incr("journal:ver");
  await kv.incr("journal:ver");
  await kv.incrBy("llm:day", 7, 3_600_000);
  for (let i = 0; i < 5; i++) await kv.push("feed:runs", { i, at: `2026-12-0${i + 1}T00:00:00.000Z` }, 100);
  await kv.hset("signals:queue", { a: { x: 1 }, b: [2, 3], c: "three" });
  await kv.setIfVersion("thesis:BTC", 0, { side: "long" });
  await kv.setIfVersion("thesis:BTC", 1, { side: "short" });
  await kv.set("nothing", null);
  await kv.setNx("server:lease:desk", { host: "a" }, 60_000);
  await kv.set("server:file:state/watch.json", { at: 1, text: "{}" });
  await kv.setNx("scan:run-lock", "x", 60_000);
  await kv.set("intel:lock", "y");
  await raw(["SADD", `${UPSTASH_PREFIX}a-set`, "m1", "m2"]);
}

/** Everything the app reads, through the Kv interface. */
async function view(kv: Kv) {
  return {
    journal: await kv.get("journal"),
    ver: await kv.get("journal:ver"),
    llm: await kv.get("llm:day"),
    runs: await kv.list("feed:runs", 100),
    queueKeys: (await kv.hkeys("signals:queue")).sort(),
    queue: await kv.hmget("signals:queue", ["a", "b", "c", "none"]),
    thesis: await kv.getVersioned("thesis:BTC"),
    versions: await kv.versions(["thesis:BTC", "none"]),
    nothing: await kv.get("nothing"),
    nothingExists: !(await kv.setNx("nothing", 1, 1000)),
  };
}

function upstash(clock: () => number) {
  const fake = fakeUpstash(clock);
  const redis = new RedisKv(URL, "t", UPSTASH_PREFIX, fake.f);
  const raw = async (cmd: string[]) => (await (await fake.f(URL, { method: "POST", body: JSON.stringify(cmd) })).json() as { result: unknown }).result;
  return { fake, redis, raw, conn: { url: URL, token: "t", fetchFn: fake.f } };
}

describe("kv-copy", () => {
  test("skips leases, locks and the file mirror", () => {
    expect(skipReason("server:lease:watch")).toBe("lease");
    expect(skipReason("server:file:state/watch.json")).toBe("file mirror");
    expect(skipReason("scan:run-lock")).toBe("lock");
    expect(skipReason("intel:lock")).toBe("lock");
    expect(skipReason("journal")).toBeNull();
  });

  test("Upstash to SQLite: every key reads back the same through SqliteKv, with expiries kept; the source is only read", async () => {
    let t = 1_000_000;
    const src = upstash(() => t);
    await seed(src.redis, src.raw);
    const before = await view(src.redis);
    const sent = src.fake.inits.length;

    const dest = new SqliteKv(file(), () => t);
    const r = await copyKv({ from: "upstash", to: "sqlite", upstash: src.conn, sqlite: dest, now: t });
    expect(r.counts).toEqual({ string: 4, list: 1, hash: 1, versioned: 1 });
    expect(r.skipped.map((s) => `${s.key} ${s.why}`).sort()).toEqual(["a-set unsupported type set", "intel:lock lock", "scan:run-lock lock", "server:file:state/watch.json file mirror", "server:lease:desk lease"]);
    expect(r.bytes).toBeGreaterThan(100);
    expect(formatReport(r)).toContain("copied 7 keys upstash -> sqlite");

    // Only reads went to the source, as pipelines.
    const cmds = src.fake.inits.slice(sent).flatMap((i) => JSON.parse(String(i.body)) as string[][]).map((c) => c[0]);
    expect(new Set(cmds)).toEqual(new Set(["SCAN", "TYPE", "GET", "PTTL", "LRANGE", "HGETALL"]));
    expect(src.fake.urls.slice(sent).every((u) => u.endsWith("/pipeline"))).toBe(true);
    expect(r.requests).toBe(3);
    expect(await view(src.redis)).toEqual(before);

    expect(await dest.get("scan:run-lock")).toBeNull();
    const fresh = upstash(() => t);
    await seed(fresh.redis, fresh.raw);
    expect(await view(dest)).toEqual(await view(fresh.redis));
    expect(dest.listRaw().find((e) => e.key === "llm:day")?.expiresAt).toBe(t + 3_600_000);
    t += 3_600_000;
    expect(await dest.get("llm:day")).toBeNull();
  });

  test("copying twice gives the same store, both ways", async () => {
    const t = 1_000_000;
    const src = upstash(() => t);
    await seed(src.redis, src.raw);
    const dest = new SqliteKv(file(), () => t);
    await copyKv({ from: "upstash", to: "sqlite", upstash: src.conn, sqlite: dest, now: t });
    const once = dest.listRaw();
    await copyKv({ from: "upstash", to: "sqlite", upstash: src.conn, sqlite: dest, now: t });
    expect(dest.listRaw()).toEqual(once);

    const back = upstash(() => t);
    await copyKv({ from: "sqlite", to: "upstash", upstash: back.conn, sqlite: dest, now: t });
    const first = await view(back.redis);
    await copyKv({ from: "sqlite", to: "upstash", upstash: back.conn, sqlite: dest, now: t });
    expect(await view(back.redis)).toEqual(first);
    expect((await back.redis.list("feed:runs", 100)).length).toBe(5);
  });

  test("SQLite to Upstash: RedisKv reads what SqliteKv wrote, versioned values as RedisKv's hash at the same version", async () => {
    // The copy opens the file itself, with the real clock: seed it at the real time.
    const t = Date.now();
    const path = file();
    const src = new SqliteKv(path, () => t);
    await seed(src, async () => null);
    const before = await view(src);

    const dest = upstash(() => t);
    const r = await copyKv({ from: "sqlite", to: "upstash", upstash: dest.conn, sqlite: path, now: t });
    expect(r.counts).toEqual({ string: 4, list: 1, hash: 1, versioned: 1 });
    expect(r.skipped.map((s) => s.key).sort()).toEqual(["intel:lock", "scan:run-lock", "server:file:state/watch.json", "server:lease:desk"]);
    expect(await view(dest.redis)).toEqual(before);
    expect(await dest.raw(["HMGET", `${UPSTASH_PREFIX}thesis:BTC`, "v", "doc"])).toEqual(["2", '{"side":"short"}']);
    expect(await dest.redis.setIfVersion("thesis:BTC", 2, { side: "flat" })).toBe(true);
    expect(Number(await dest.raw(["PTTL", `${UPSTASH_PREFIX}llm:day`]))).toBe(3_600_000);
    expect(await dest.redis.get("server:lease:desk")).toBeNull();
    // The source is untouched.
    expect(await view(src)).toEqual(before);
  });

  test("a dry run reads and reports but writes nothing", async () => {
    const t = 1_000_000;
    const src = upstash(() => t);
    await seed(src.redis, src.raw);
    const path = file();
    const r = await copyKv({ from: "upstash", to: "sqlite", upstash: src.conn, sqlite: path, dryRun: true, now: t });
    expect(r.keys).toBe(7);
    expect(formatReport(r)).toStartWith("dry run: would copy 7 keys");
    expect(existsSync(path)).toBe(false);

    const sq = new SqliteKv(file(), () => t);
    await sq.set("k", 1);
    const dest = upstash(() => t);
    await copyKv({ from: "sqlite", to: "upstash", upstash: dest.conn, sqlite: sq, dryRun: true, now: t });
    expect(dest.fake.inits.length).toBe(0);
  });

  test("refuses a copy to the same side or with no SQLite source file", async () => {
    const conn = { url: URL, token: "t", fetchFn: fakeUpstash().f };
    await expect(copyKv({ from: "sqlite", to: "sqlite", upstash: conn, sqlite: file() })).rejects.toThrow("both sqlite");
    await expect(copyKv({ from: "sqlite", to: "upstash", upstash: conn, sqlite: file() })).rejects.toThrow("No SQLite file");
  });
});
