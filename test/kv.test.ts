// One suite for the four stores behind Kv (src/journal/store.ts), so the lock behaves the same on each.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAS_SCRIPT, FileKv, MemoryKv, REDIS_TIMEOUT_MS, RedisKv, TRIM_OLDER_SCRIPT, VERSIONS_SCRIPT, type Kv } from "../src/journal/store.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";
import { SqliteKv } from "../src/journal/sqlite-kv.ts";

const stores: Array<[string, (clock: () => number) => Kv]> = [
  ["memory", (clock) => new MemoryKv(clock)],
  ["file", (clock) => new FileKv(join(mkdtempSync(join(tmpdir(), "kv-")), "journal.json"), clock)],
  ["redis", (clock) => new RedisKv("https://x.upstash.io", "t", "p:", fakeUpstash(clock).f)],
  ["sqlite", (clock) => new SqliteKv(join(mkdtempSync(join(tmpdir(), "kv-sqlite-")), "kv.db"), clock)],
];

for (const [name, make] of stores)
  describe(`Kv lock (${name})`, () => {
    test("setNx sets once; the second caller is refused and the value stands", async () => {
      const kv = make(() => 1000);
      expect(await kv.setNx("lock", { by: "a" }, 60_000)).toBe(true);
      expect(await kv.setNx("lock", { by: "b" }, 60_000)).toBe(false);
      expect(await kv.get("lock")).toEqual({ by: "a" });
    });

    test("two callers at once: exactly one wins", async () => {
      const kv = make(() => 1000);
      const won = await Promise.all([kv.setNx("lock", 1, 60_000), kv.setNx("lock", 2, 60_000)]);
      expect(won.filter(Boolean).length).toBe(1);
    });

    test("the value is gone after its ttl, and the key can be taken again", async () => {
      let t = 1000;
      const kv = make(() => t);
      await kv.setNx("lock", "a", 60_000);
      t += 59_999;
      expect(await kv.get("lock")).toBe("a");
      expect(await kv.setNx("lock", "b", 60_000)).toBe(false);
      t += 1;
      expect(await kv.get("lock")).toBeNull();
      expect(await kv.setNx("lock", "b", 60_000)).toBe(true);
      expect(await kv.get("lock")).toBe("b");
    });

    test("renewIf and delIf act only while the key still holds the caller's value", async () => {
      let t = 1000;
      const kv = make(() => t);
      const mine = { token: "a", at: "x" };
      await kv.setNx("lock", mine, 60_000);
      t += 50_000;
      expect(await kv.renewIf("lock", mine, 60_000)).toBe(true);
      t += 50_000; // past the first expiry, inside the renewed one
      expect(await kv.get("lock")).toEqual(mine);
      expect(await kv.renewIf("lock", { token: "b", at: "x" }, 60_000)).toBe(false);
      expect(await kv.delIf("lock", { token: "b", at: "x" })).toBe(false);
      expect(await kv.get("lock")).toEqual(mine);
      t += 61_000; // expired: renewing a lease that lapsed does nothing
      expect(await kv.renewIf("lock", mine, 60_000)).toBe(false);
      expect(await kv.setNx("lock", { token: "c" }, 60_000)).toBe(true);
      expect(await kv.delIf("lock", mine)).toBe(false);
      expect(await kv.delIf("lock", { token: "c" })).toBe(true);
      expect(await kv.get("lock")).toBeNull();
    });

    test("del frees the key; a key set to null still exists; a plain set drops the expiry", async () => {
      let t = 1000;
      const kv = make(() => t);
      await kv.setNx("lock", "a", 60_000);
      await kv.del("lock");
      expect(await kv.get("lock")).toBeNull();
      await kv.del("lock");
      await kv.set("lock", null);
      expect(await kv.setNx("lock", "b", 60_000)).toBe(false);
      await kv.del("lock");
      expect(await kv.setNx("lock", "b", 60_000)).toBe(true);
      await kv.set("lock", "kept");
      t += 10 * 60_000;
      expect(await kv.get("lock")).toBe("kept");
    });
  });

for (const [name, make] of stores)
  describe(`Kv incrBy (${name})`, () => {
    test("counts from 0, returns the new total, and the key expires after its ttl", async () => {
      let t = 1000;
      const kv = make(() => t);
      expect(await kv.incrBy("n", 1, 60_000)).toBe(1);
      expect(await kv.incrBy("n", 1, 60_000)).toBe(2);
      expect(await kv.incrBy("n", 5, 60_000)).toBe(7);
      expect(await kv.get("n")).toBe(7);
      t += 60_001;
      expect(await kv.get("n")).toBeNull();
      expect(await kv.incrBy("n", 1, 60_000)).toBe(1);
    });

    test("concurrent increments are not lost", async () => {
      const kv = make(() => 1000);
      await Promise.all(Array.from({ length: 10 }, () => kv.incrBy("n", 1, 60_000)));
      expect(await kv.get("n")).toBe(10);
    });
  });

for (const [name, make] of stores)
  describe(`Kv incr (${name})`, () => {
    test("counts from 0, returns the new total, reads back with get(), never expires", async () => {
      let t = 1000;
      const kv = make(() => t);
      expect(await kv.incr("v")).toBe(1);
      expect(await kv.incr("v")).toBe(2);
      expect(await kv.get("v")).toBe(2);
      t += 365 * 86_400_000;
      expect(await kv.get("v")).toBe(2);
    });

    test("concurrent increments are not lost", async () => {
      const kv = make(() => 1000);
      await Promise.all(Array.from({ length: 10 }, () => kv.incr("v")));
      expect(await kv.get("v")).toBe(10);
    });
  });

for (const [name, make] of stores)
  describe(`Kv compare-and-set (${name})`, () => {
    test("an absent key is version 0; each write moves the version by one; a stale version is refused", async () => {
      const kv = make(() => 1000);
      expect(await kv.getVersioned("doc")).toEqual({ value: null, version: 0 });
      expect(await kv.setIfVersion("doc", 0, { n: 1 })).toBe(true);
      expect(await kv.getVersioned("doc")).toEqual({ value: { n: 1 }, version: 1 });
      expect(await kv.setIfVersion("doc", 0, { n: 9 })).toBe(false);
      expect(await kv.setIfVersion("doc", 1, { n: 2 })).toBe(true);
      expect(await kv.getVersioned("doc")).toEqual({ value: { n: 2 }, version: 2 });
    });

    test("version reads only the version: 0 when absent, then each write's", async () => {
      const kv = make(() => 1000);
      expect(await kv.version("doc")).toBe(0);
      await kv.setIfVersion("doc", 0, { n: 1 });
      await kv.setIfVersion("doc", 1, { n: 2 });
      expect(await kv.version("doc")).toBe(2);
    });

    test("versions reads several keys' versions at once: 0 for an absent key", async () => {
      const kv = make(() => 1000);
      await kv.setIfVersion("a", 0, { n: 1 });
      await kv.setIfVersion("a", 1, { n: 2 });
      await kv.setIfVersion("b", 0, { n: 1 });
      expect(await kv.versions(["a", "none", "b"])).toEqual([2, 0, 1]);
      expect(await kv.versions([])).toEqual([]);
    });

    test("two writers from the same version: exactly one wins", async () => {
      const kv = make(() => 1000);
      await kv.setIfVersion("doc", 0, { n: 0 });
      const won = await Promise.all([kv.setIfVersion("doc", 1, { by: "a" }), kv.setIfVersion("doc", 1, { by: "b" })]);
      expect(won.filter(Boolean).length).toBe(1);
      expect((await kv.getVersioned("doc")).version).toBe(2);
    });
  });

describe("RedisKv", () => {
  test("compare-and-set is one EVAL of the store's script; the read is one HMGET", async () => {
    const { f, inits } = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", f);
    await kv.setIfVersion("doc", 0, { a: 1 });
    await kv.getVersioned("doc");
    expect(JSON.parse(String(inits[0]!.body))).toEqual(["EVAL", CAS_SCRIPT, "1", "p:doc", "0", "1", '{"a":1}']);
    expect(JSON.parse(String(inits[1]!.body))).toEqual(["HMGET", "p:doc", "v", "doc"]);
  });

  // The fake (test/fixtures/upstash.ts) re-implements this script in JS, so the Lua itself is pinned here: an edit to it
  // fails this test until the reviewed semantics below are re-checked (and the fake with them). Reviewed semantics:
  // HGET of a missing hash or field is nil (false in Lua), read as version '0'; a stored version is compared as a string
  // to ARGV[1]; on a match one HSET writes v = ARGV[2] and doc = ARGV[3]; returns integer 1 (written) or 0 (refused).
  // Redis runs a script atomically, and Upstash's REST API takes it as one JSON array:
  // ["EVAL", script, numkeys "1", KEYS[1], ARGV[1] expected version, ARGV[2] next version, ARGV[3] the JSON document].
  test("the CAS script text and its REST body are pinned", async () => {
    expect(CAS_SCRIPT).toBe("local cur = redis.call('HGET', KEYS[1], 'v') if (cur or '0') ~= ARGV[1] then return 0 end redis.call('HSET', KEYS[1], 'v', ARGV[2], 'doc', ARGV[3]) return 1");
    const { f, inits } = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", f);
    expect(await kv.setIfVersion("doc", 0, { a: 1 })).toBe(true);
    expect(await kv.setIfVersion("doc", 0, { a: 2 })).toBe(false);
    expect(await kv.setIfVersion("doc", 1, { a: 3 })).toBe(true);
    expect(inits.map((i) => JSON.parse(String(i.body)))).toEqual([
      ["EVAL", CAS_SCRIPT, "1", "p:doc", "0", "1", '{"a":1}'],
      ["EVAL", CAS_SCRIPT, "1", "p:doc", "0", "1", '{"a":2}'],
      ["EVAL", CAS_SCRIPT, "1", "p:doc", "1", "2", '{"a":3}'],
    ]);
    expect(await kv.getVersioned("doc")).toEqual({ value: { a: 3 }, version: 2 });
  });

  // The real script on a real Redis, when one is installed (CI may not have it): the same calls the fake answers.
  test.skipIf(!Bun.which("redis-server") || !Bun.which("redis-cli"))("the CAS script on a local redis-server behaves as the fake does", async () => {
    const port = String(20_000 + Math.floor(Math.random() * 20_000));
    const server = Bun.spawn(["redis-server", "--port", port, "--save", "", "--appendonly", "no"], { stdout: "ignore", stderr: "ignore" });
    const cli = async (...args: string[]) => {
      const p = Bun.spawn(["redis-cli", "-p", port, "--no-raw", ...args], { stdout: "pipe", stderr: "pipe" });
      return (await new Response(p.stdout).text()).trim();
    };
    try {
      for (let i = 0; i < 50 && (await cli("PING")) !== "PONG"; i++) await Bun.sleep(50);
      const evalCas = (expected: string, next: string, doc: string) => cli("EVAL", CAS_SCRIPT, "1", "p:doc", expected, next, doc);
      expect(await evalCas("0", "1", '{"a":1}')).toBe("(integer) 1");
      expect(await evalCas("0", "1", '{"a":2}')).toBe("(integer) 0");
      expect(await evalCas("2", "3", '{"a":2}')).toBe("(integer) 0");
      expect(await evalCas("1", "2", '{"a":3}')).toBe("(integer) 1");
      expect(await cli("--raw", "HMGET", "p:doc", "v", "doc")).toBe('2\n{"a":3}');
    } finally {
      server.kill();
      await server.exited;
    }
  });

  // Pinned like the CAS script: a nil HGET (missing key or field) becomes '0' so the reply array keeps its length.
  test("versions is one EVAL of the store's version script, whatever the number of keys", async () => {
    expect(VERSIONS_SCRIPT).toBe("local r = {} for i, k in ipairs(KEYS) do r[i] = redis.call('HGET', k, 'v') or '0' end return r");
    const { f, inits } = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", f);
    await kv.setIfVersion("a", 0, 1);
    inits.length = 0;
    expect(await kv.versions(["a", "b"])).toEqual([1, 0]);
    expect(inits.map((i) => JSON.parse(String(i.body)))).toEqual([["EVAL", VERSIONS_SCRIPT, "2", "p:a", "p:b"]]);
  });

  test("the lock is one SET NX PX, and every call carries a timeout", async () => {
    const { f, inits } = fakeUpstash(() => 0);
    const kv = new RedisKv("https://x.upstash.io", "t", "p:", f);
    await kv.setNx("lock", { a: 1 }, 360_000);
    await kv.get("lock");
    expect(JSON.parse(String(inits[0]!.body))).toEqual(["SET", "p:lock", '{"a":1}', "NX", "PX", "360000"]);
    expect(inits.length).toBe(2);
    for (const i of inits) expect(i.signal).toBeInstanceOf(AbortSignal);
    expect(REDIS_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });
});

describe("FileKv compare-and-set across processes", () => {
  test("a held lock: an empty or fresh one is left alone (a lost race); only a stamp older than the window is cleared", async () => {
    let t = 100_000;
    const path = join(mkdtempSync(join(tmpdir(), "kv-lock-")), "journal.json");
    const kv = new FileKv(path, () => t);
    const lock = path.replace(/\.json$/, ".doc.json.lock");
    writeFileSync(lock, "");
    expect(await kv.setIfVersion("doc", 0, 1)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    writeFileSync(lock, String(t - 5_000));
    expect(await kv.setIfVersion("doc", 0, 1)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    t += 10_000;
    expect(await kv.setIfVersion("doc", 0, 1)).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expect(await kv.setIfVersion("doc", 0, 1)).toBe(true);
  });

  test("three processes racing: the final version is every write that landed, n matches it, and nothing throws", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "kv-procs-")), "journal.json");
    const worker = join(import.meta.dir, "fixtures", "file-cas-worker.ts");
    const runs = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const p = Bun.spawn([process.execPath, worker, path, "1500"], { stdout: "pipe", stderr: "inherit" });
        const out = await new Response(p.stdout).text();
        expect(await p.exited).toBe(0);
        return JSON.parse(out) as { wins: number; errors: string[]; errorCount: number };
      }),
    );
    expect(runs.flatMap((r) => r.errors)).toEqual([]);
    const wins = runs.reduce((s, r) => s + r.wins, 0);
    const { value, version } = await new FileKv(path).getVersioned("doc");
    expect(version).toBe(wins);
    expect(value).toEqual({ n: wins });
  }, 60_000);
});

for (const [name, make] of stores)
  describe(`Kv hash (${name})`, () => {
    test("hset, hmget, hdel and hkeys keep JSON values per field; a missing field reads null", async () => {
      const kv = make(() => 1000);
      await kv.hset("h", { a: { x: 1 }, b: [2] });
      await kv.hset("h", { c: "three" });
      expect(await kv.hmget("h", ["a", "c", "nope"])).toEqual([{ x: 1 }, "three", null]);
      expect((await kv.hkeys("h")).sort()).toEqual(["a", "b", "c"]);
      await kv.hdel("h", ["a", "nope"]);
      expect((await kv.hkeys("h")).sort()).toEqual(["b", "c"]);
      expect(await kv.hmget("empty", ["a"])).toEqual([null]);
    });

    test("more fields than one call carries go in several", async () => {
      const kv = make(() => 1000);
      const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${i}`, i]));
      await kv.hset("h", many);
      const got = await kv.hmget("h", Object.keys(many));
      expect(got).toEqual(Object.values(many));
    });
  });

test("RedisKv counts the bytes it sends and receives; storeBytes reports them since a mark", async () => {
  const { storeBytes } = await import("../src/journal/store.ts");
  const out0 = RedisKv.bytesOut, in0 = RedisKv.bytesIn;
  RedisKv.byKey.clear();
  const kv = new RedisKv("https://x.upstash.io", "t", "p:", fakeUpstash(() => 1000).f);
  await kv.set("k", "x".repeat(1000));
  await kv.get("k");
  expect(RedisKv.bytesOut - out0).toBeGreaterThan(1000);
  expect(RedisKv.bytesIn - in0).toBeGreaterThan(1000);
  expect(storeBytes(out0, in0)).toMatch(/^store \d+\.\d+ MB out, \d+\.\d+ MB in \(top: k \d+\.\d+ MB\)$/);
  expect(storeBytes(RedisKv.bytesOut, RedisKv.bytesIn)).toBe("");
});

test("storeBytes names the keys that moved the most bytes (an EVAL under its first key), then starts over", async () => {
  const { storeBytes } = await import("../src/journal/store.ts");
  const out0 = RedisKv.bytesOut, in0 = RedisKv.bytesIn;
  RedisKv.byKey.clear();
  const kv = new RedisKv("https://x.upstash.io", "t", "p:", fakeUpstash(() => 1000).f);
  await kv.set("small", "x");
  await kv.setIfVersion("big", 0, "y".repeat(5000));
  await kv.set("mid", "z".repeat(2000));
  const line = storeBytes(out0, in0);
  expect(line).toContain("(top: big ");
  expect(line.indexOf("big")).toBeLessThan(line.indexOf("mid"));
  expect(line.indexOf("mid")).toBeLessThan(line.indexOf("small"));
  expect(RedisKv.byKey.size).toBe(0);
});

for (const [name, make] of stores)
  describe(`Kv trimListOlder (${name})`, () => {
    test("drops only the old end, oldest first, and stops at the first newer item", async () => {
      const kv = make(() => 1000);
      for (const at of ["2026-12-01T00:00:00.000Z", "2026-12-08T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "2026-12-10T00:00:00.000Z"]) await kv.push("log", { at, tool: "x" }, 100);
      // Newest first: 12-10, 12-02, 12-08, 12-01. Only 12-01 goes: 12-08 is newer, so the 12-02 row behind it stays.
      expect(await kv.trimListOlder("log", "at", "2026-12-06T00:00:00.000Z")).toBe(1);
      expect((await kv.list("log", 10)).map((r) => (r as { at: string }).at)).toEqual(["2026-12-10T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "2026-12-08T00:00:00.000Z"]);
      expect(await kv.trimListOlder("log", "at", "2026-12-01T00:00:00.000Z")).toBe(0);
      expect(await kv.trimListOlder("missing", "at", "2026-12-06T00:00:00.000Z")).toBe(0);
    });

    test("an item without the field stops the trim", async () => {
      const kv = make(() => 1000);
      await kv.push("log", { tool: "no time" }, 100);
      await kv.push("log", { at: "2026-12-01T00:00:00.000Z" }, 100);
      expect(await kv.trimListOlder("log", "at", "2026-12-06T00:00:00.000Z")).toBe(0);
      expect((await kv.list("log", 10)).length).toBe(2);
    });
  });

test("the Redis trim script pops the tail by its JSON field and refuses a field that isn't a plain name", async () => {
  const { f, inits } = fakeUpstash();
  const kv = new RedisKv("https://x.upstash.io", "t", "p:", f);
  await kv.push("log", { at: "2026-12-01T00:00:00.000Z" }, 10);
  expect(await kv.trimListOlder("log", "at", "2026-12-02T00:00:00.000Z")).toBe(1);
  const sent = JSON.parse(String(inits.at(-1)!.body)) as string[];
  expect(sent.slice(0, 3)).toEqual(["EVAL", TRIM_OLDER_SCRIPT, "1"]);
  expect(sent.slice(3)).toEqual(["p:log", "at", "2026-12-02T00:00:00.000Z"]);
  expect(TRIM_OLDER_SCRIPT).toContain("RPOP");
  await expect(kv.trimListOlder("log", 'at"', "x")).rejects.toThrow("plain name");
});

describe("SqliteKv", () => {
  const file = () => join(mkdtempSync(join(tmpdir(), "kv-sqlite-")), "kv.db");

  test("concurrent hset and push from many async callers lose nothing", async () => {
    const kv = new SqliteKv(file());
    await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => kv.hset("h", { [`f${i}`]: i })),
      ...Array.from({ length: 50 }, (_, i) => kv.push("log", { i }, 1000)),
      ...Array.from({ length: 20 }, (_, i) => kv.hdel("h", [`missing${i}`])),
    ]);
    expect((await kv.hkeys("h")).length).toBe(50);
    expect(await kv.hmget("h", ["f0", "f49"])).toEqual([0, 49]);
    const items = (await kv.list("log", 1000)) as { i: number }[];
    expect(items.length).toBe(50);
    expect(new Set(items.map((x) => x.i)).size).toBe(50);
  });

  test("push keeps the newest max items, newest first; list reads the newest n", async () => {
    const kv = new SqliteKv(file());
    for (let i = 0; i < 10; i++) await kv.push("log", i, 4);
    expect(await kv.list("log", 10)).toEqual([9, 8, 7, 6]);
    expect(await kv.list("log", 2)).toEqual([9, 8]);
    expect(await kv.get("log")).toEqual([9, 8, 7, 6]);
  });

  test("two instances on one file: a write in one is seen by the other, and only one compare-and-set from a version wins", async () => {
    const path = file();
    const a = new SqliteKv(path), b = new SqliteKv(path);
    let wins = 0;
    for (let i = 0; i < 50; i++) {
      const [va, vb] = [(await a.getVersioned("doc")).version, (await b.getVersioned("doc")).version];
      expect(va).toBe(vb);
      const won = await Promise.all([a.setIfVersion("doc", va, { by: "a", i }), b.setIfVersion("doc", vb, { by: "b", i })]);
      expect(won.filter(Boolean).length).toBe(1);
      wins++;
    }
    expect(await a.version("doc")).toBe(wins);
    expect(await b.versions(["doc", "none"])).toEqual([wins, 0]);
    a.close();
    b.close();
  });

  test("three processes racing compare-and-set on one file: every landed write counts, nothing throws", async () => {
    const path = file();
    new SqliteKv(path).close();
    const worker = join(import.meta.dir, "fixtures", "sqlite-cas-worker.ts");
    const runs = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const p = Bun.spawn([process.execPath, worker, path, "500"], { stdout: "pipe", stderr: "inherit" });
        const out = await new Response(p.stdout).text();
        expect(await p.exited).toBe(0);
        return JSON.parse(out) as { wins: number; pushes: number; errors: string[] };
      }),
    );
    expect(runs.flatMap((r) => r.errors)).toEqual([]);
    const wins = runs.reduce((s, r) => s + r.wins, 0);
    const kv = new SqliteKv(path);
    expect(await kv.getVersioned("doc")).toEqual({ value: { n: wins }, version: wins });
    expect((await kv.list("log", 10_000)).length).toBe(runs.reduce((s, r) => s + r.pushes, 0));
    expect(await kv.get("n")).toBe(runs.reduce((s, r) => s + r.pushes, 0));
  }, 60_000);

  test("an expired key reads absent everywhere and is cleared by the next write; types replace each other", async () => {
    let t = 1000;
    const path = file();
    const kv = new SqliteKv(path, () => t);
    await kv.incrBy("n", 3, 60_000);
    t += 60_000;
    expect(await kv.get("n")).toBeNull();
    expect(kv.listRaw().map((e) => e.key)).toEqual([]);
    t += SWEEP;
    await kv.set("other", 1);
    expect((kv.db.query("SELECT COUNT(*) AS c FROM kv WHERE key = 'n'").get() as { c: number }).c).toBe(0);
    await kv.push("x", 1, 10);
    await kv.hset("x", { a: 1 });
    expect(await kv.list("x", 10)).toEqual([]);
    expect(await kv.hmget("x", ["a"])).toEqual([1]);
    await kv.set("x", "s");
    expect(await kv.hkeys("x")).toEqual([]);
    expect(await kv.get("x")).toBe("s");
    await kv.hdel("x", ["a"]);
    expect(await kv.get("x")).toBe("s");
  });

  test("raw dump and import round-trip every type, and importing twice changes nothing", async () => {
    let t = 1000;
    const kv = new SqliteKv(file(), () => t);
    await kv.set("s", { a: 1 });
    await kv.setNx("ttl", "x", 60_000);
    await kv.push("l", 1, 10);
    await kv.push("l", 2, 10);
    await kv.hset("h", { f: [1], g: "two" });
    await kv.setIfVersion("v", 0, { n: 1 });
    await kv.setIfVersion("v", 1, { n: 2 });
    const dump = kv.listRaw();
    expect(dump).toEqual([
      { key: "h", type: "hash", value: { f: "[1]", g: '"two"' }, expiresAt: null },
      { key: "l", type: "list", value: ["2", "1"], expiresAt: null },
      { key: "s", type: "string", value: '{"a":1}', expiresAt: null },
      { key: "ttl", type: "string", value: '"x"', expiresAt: 61_000 },
      { key: "v", type: "versioned", value: '{"n":2}', version: 2, expiresAt: null },
    ]);
    const copy = new SqliteKv(file(), () => t);
    copy.importMany(dump);
    copy.importMany(dump);
    expect(copy.listRaw()).toEqual(dump);
    expect(await copy.list("l", 10)).toEqual([2, 1]);
    expect(await copy.getVersioned("v")).toEqual({ value: { n: 2 }, version: 2 });
    expect(await copy.setIfVersion("v", 2, { n: 3 })).toBe(true);
    await copy.push("l", 3, 10);
    expect(await copy.list("l", 10)).toEqual([3, 2, 1]);
  });
});

const SWEEP = 60_000;

describe("kvFromEnv", () => {
  test("KV_SQLITE wins over a leftover Upstash env; on Vercel it is refused; Redis, then files, otherwise", async () => {
    const { kvFromEnv } = await import("../src/journal/store.ts");
    const path = join(mkdtempSync(join(tmpdir(), "kv-env-")), "kv.db");
    const up = { KV_REST_API_URL: "https://x.upstash.io", KV_REST_API_TOKEN: "t" };
    const kv = kvFromEnv({ ...up, KV_SQLITE: ` ${path} ` });
    expect(kv.kind).toBe("sqlite");
    expect(await kv.incr("n")).toBe(1);
    expect(() => kvFromEnv({ ...up, KV_SQLITE: path, VERCEL: "1" })).toThrow("KV_SQLITE");
    expect(kvFromEnv(up).kind).toBe("redis");
    expect(kvFromEnv({ KV_SQLITE: " " }).kind).toBe("file");
  });
});
