// The account lock across processes (src/exec/lock.ts): a lease in the shared store, held for the length of a run.
// Entries that cannot get it send nothing; cancels and closes go ahead without it.
import { describe, expect, test } from "bun:test";
import { MemoryKv, type Kv } from "../src/journal/store.ts";
import { accountLock, LockBusy } from "../src/exec/lock.ts";
import { PROPR_LIVE_URL } from "../src/exec/propr.ts";

const ENV = {};
const ID = { accountId: "acc-1" };
const KEY = `lock:propr:${PROPR_LIVE_URL}|acc-1`;
const noWait = { sleep: async () => {}, waitMs: 1000 };
/** Another process holds the account. */
const heldElsewhere = async () => {
  const kv = new MemoryKv();
  await kv.setNx(KEY, { token: "other" }, 60_000);
  return kv;
};
class DownKv extends MemoryKv {
  override async setNx(): Promise<boolean> {
    throw new Error("Storage error: 503");
  }
}

describe("accountLock across processes", () => {
  test("holds the lease for the run and frees it after, also when the run throws", async () => {
    const kv = new MemoryKv();
    let during: unknown = null;
    expect(await accountLock(ENV, async () => ((during = await kv.get(KEY)), "ok"), { ...ID, kv })).toBe("ok");
    expect(during).toMatchObject({ token: expect.any(String) });
    expect(await kv.get(KEY)).toBeNull();
    await expect(accountLock(ENV, async () => { throw new Error("boom"); }, { ...ID, kv })).rejects.toThrow("boom");
    expect(await kv.get(KEY)).toBeNull();
  });
  test("an entry finding the account busy elsewhere sends nothing; the other holder's lease is left", async () => {
    const kv = await heldElsewhere();
    let ran = false;
    await expect(accountLock(ENV, async () => void (ran = true), { ...ID, kv, ...noWait })).rejects.toBeInstanceOf(LockBusy);
    expect(ran).toBe(false);
    expect(await kv.get(KEY)).toEqual({ token: "other" });
  });
  test("an entry waits for a lease that is freed, then runs", async () => {
    const kv = await heldElsewhere();
    let n = 0;
    const sleep = async () => void (++n === 2 && (await kv.del(KEY)));
    expect(await accountLock(ENV, async () => "ran", { ...ID, kv, sleep, waitMs: 5000 })).toBe("ran");
  });
  test("a close or cancel goes ahead when the account is busy elsewhere or the store is down", async () => {
    const kv = await heldElsewhere();
    expect(await accountLock(ENV, async () => "closed", { ...ID, kv, reduce: true, ...noWait })).toBe("closed");
    expect(await kv.get(KEY)).toEqual({ token: "other" });
    const down: Kv = new DownKv();
    expect(await accountLock(ENV, async () => "closed", { ...ID, kv: down, reduce: true, ...noWait })).toBe("closed");
    await expect(accountLock(ENV, async () => "sent", { ...ID, kv: down, ...noWait })).rejects.toThrow(/not answering .*: nothing sent/);
  });
  test("a lease that expired and was taken by another run is not freed by the late holder", async () => {
    let now = 0;
    const kv = new MemoryKv(() => now);
    await accountLock(ENV, async () => {
      now = 200_000; // past the TTL
      expect(await kv.setNx(KEY, { token: "next" }, 60_000)).toBe(true);
    }, { ...ID, kv });
    expect(await kv.get(KEY)).toEqual({ token: "next" });
  });
  test("a run longer than the lease keeps it: it is renewed while the run holds it, then freed", async () => {
    let now = 0;
    const kv = new MemoryKv(() => now);
    const out = await accountLock(ENV, async () => {
      for (let i = 0; i < 5; i++) {
        now += 40; // past the 100 ms TTL by the end; the renewal every 20 ms keeps it
        await new Promise((r) => setTimeout(r, 30));
      }
      return kv.get(KEY);
    }, { ...ID, kv, ttlMs: 100, renewEveryMs: 20 });
    expect(out).toMatchObject({ token: expect.any(String) });
    expect(await kv.get(KEY)).toBeNull();
  });
  test("a lease lost mid-run is not renewed for its new holder and is logged", async () => {
    const kv = new MemoryKv();
    const logs: string[] = [];
    await accountLock(ENV, async () => {
      await kv.del(KEY);
      await kv.setNx(KEY, { token: "other" }, 60_000);
      await new Promise((r) => setTimeout(r, 40));
    }, { ...ID, kv, renewEveryMs: 10, log: (m) => logs.push(m) });
    expect(logs.join()).toMatch(/lease was lost/);
    expect(await kv.get(KEY)).toEqual({ token: "other" });
  });
  test("one key per account whether the API URL is unset or spelled out", async () => {
    const kv = await heldElsewhere();
    await expect(accountLock({ ...ENV, PROPR_API_URL: PROPR_LIVE_URL }, async () => 1, { ...ID, kv, ...noWait })).rejects.toBeInstanceOf(LockBusy);
    expect(await accountLock({}, async () => 2, { kv, accountId: "acc-2", ...noWait })).toBe(2);
  });
});
