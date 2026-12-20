// The account lock across processes (src/exec/lock.ts): a lease in the shared store, held for the length of a run.
// Entries that cannot get it send nothing; cancels and closes go ahead without it.
import { describe, expect, test } from "bun:test";
import { MemoryKv, type Kv } from "../src/journal/store.ts";
import { accountLock, LockBusy } from "../src/exec/lock.ts";
import { PROPR_LIVE_URL } from "../src/exec/propr.ts";

const ENV = { PROPR_ACCOUNT_ID: "acc-1" };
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
    expect(await accountLock(ENV, async () => ((during = await kv.get(KEY)), "ok"), { kv })).toBe("ok");
    expect(during).toMatchObject({ token: expect.any(String) });
    expect(await kv.get(KEY)).toBeNull();
    await expect(accountLock(ENV, async () => { throw new Error("boom"); }, { kv })).rejects.toThrow("boom");
    expect(await kv.get(KEY)).toBeNull();
  });
  test("an entry finding the account busy elsewhere sends nothing; the other holder's lease is left", async () => {
    const kv = await heldElsewhere();
    let ran = false;
    await expect(accountLock(ENV, async () => void (ran = true), { kv, ...noWait })).rejects.toBeInstanceOf(LockBusy);
    expect(ran).toBe(false);
    expect(await kv.get(KEY)).toEqual({ token: "other" });
  });
  test("an entry waits for a lease that is freed, then runs", async () => {
    const kv = await heldElsewhere();
    let n = 0;
    const sleep = async () => void (++n === 2 && (await kv.del(KEY)));
    expect(await accountLock(ENV, async () => "ran", { kv, sleep, waitMs: 5000 })).toBe("ran");
  });
  test("a close or cancel goes ahead when the account is busy elsewhere or the store is down", async () => {
    const kv = await heldElsewhere();
    expect(await accountLock(ENV, async () => "closed", { kv, reduce: true, ...noWait })).toBe("closed");
    expect(await kv.get(KEY)).toEqual({ token: "other" });
    const down: Kv = new DownKv();
    expect(await accountLock(ENV, async () => "closed", { kv: down, reduce: true, ...noWait })).toBe("closed");
    await expect(accountLock(ENV, async () => "sent", { kv: down, ...noWait })).rejects.toThrow(/not answering .*: nothing sent/);
  });
  test("a lease that expired and was taken by another run is not freed by the late holder", async () => {
    let now = 0;
    const kv = new MemoryKv(() => now);
    await accountLock(ENV, async () => {
      now = 200_000; // past the TTL
      expect(await kv.setNx(KEY, { token: "next" }, 60_000)).toBe(true);
    }, { kv });
    expect(await kv.get(KEY)).toEqual({ token: "next" });
  });
  test("one key per account whether the API URL is unset or spelled out", async () => {
    const kv = await heldElsewhere();
    await expect(accountLock({ ...ENV, PROPR_API_URL: PROPR_LIVE_URL }, async () => 1, { kv, ...noWait })).rejects.toBeInstanceOf(LockBusy);
    expect(await accountLock({ PROPR_ACCOUNT_ID: "acc-2" }, async () => 2, { kv, ...noWait })).toBe(2);
  });
});
