// One suite for the three stores behind Kv (src/journal/store.ts), so the lock behaves the same on each.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileKv, MemoryKv, REDIS_TIMEOUT_MS, RedisKv, type Kv } from "../src/journal/store.ts";

/** Upstash's REST API for the commands the store sends: one JSON array per POST, `{ result }` back. */
function fakeUpstash(clock: () => number) {
  const m = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = m.get(k);
    if (e && e.exp <= clock()) m.delete(k);
    return m.get(k);
  };
  const inits: RequestInit[] = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    inits.push(init);
    const [cmd, key, val, ...rest] = JSON.parse(String(init.body)) as string[];
    let result: unknown = null;
    if (cmd === "GET") result = live(key!)?.v ?? null;
    else if (cmd === "DEL") result = m.delete(key!) ? 1 : 0;
    else if (cmd === "SET") {
      const nx = rest.includes("NX");
      const px = rest.indexOf("PX");
      if (nx && live(key!)) result = null;
      else {
        m.set(key!, { v: val!, exp: px >= 0 ? clock() + Number(rest[px + 1]) : Infinity });
        result = "OK";
      }
    } else return new Response(JSON.stringify({ error: `ERR unknown command ${cmd}` }), { status: 400 });
    return new Response(JSON.stringify({ result }));
  }) as unknown as typeof fetch;
  return { f, inits };
}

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

describe("RedisKv", () => {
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
