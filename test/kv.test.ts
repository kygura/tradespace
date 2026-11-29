// One suite for the three stores behind Kv (src/journal/store.ts), so the lock behaves the same on each.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAS_SCRIPT, FileKv, MemoryKv, REDIS_TIMEOUT_MS, RedisKv, type Kv } from "../src/journal/store.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";

const stores: Array<[string, (clock: () => number) => Kv]> = [
  ["memory", (clock) => new MemoryKv(clock)],
  ["file", (clock) => new FileKv(join(mkdtempSync(join(tmpdir(), "kv-")), "journal.json"), clock)],
  ["redis", (clock) => new RedisKv("https://x.upstash.io", "t", "p:", fakeUpstash(clock).f)],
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
