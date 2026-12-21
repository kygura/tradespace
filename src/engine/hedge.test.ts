// The hedge ban across accounts: resting entries count, on every read path, and two processes take turns.
import { describe, expect, test } from "bun:test";
import { approveEngineProposal } from "./approve.ts";
import { ENTRY_LOCK_KEY } from "./entrylock.ts";
import { resolveAccounts } from "./fresh.ts";
import { runIntent } from "./run.ts";
import { A, B, BTC, LIVE, NOW, PA, PB, setup } from "./venue.fixture.ts";

const SHORT = { side: "short" as const, entry: 100_400, stop: 101_900, targets: [95_400] };
const two = (o: { delay?: number } = {}) => setup({ accounts: [[A, PA], [B, PB]], ...o });
const entriesOf = (t: Awaited<ReturnType<typeof two>>) => [t.v.entries(PA).length, t.v.entries(PB).length];

describe("the hedge ban counts resting entries on every account", () => {
  test("a long resting on one account refuses a short on another; the same side still goes", async () => {
    const t = await two();
    expect((await runIntent(BTC({ accounts: [A] }), t.deps))[0]!.result?.status).toBe("placed");
    const no = (await runIntent(BTC({ ...SHORT, accounts: [B] }), t.deps))[0]!;
    expect(no.rejected?.join()).toContain(`hedge ban: ${A} has a long BTC entry resting`);
    expect(entriesOf(t)).toEqual([1, 0]);
    expect((await runIntent(BTC({ accounts: [B] }), t.deps))[0]!.result?.status).toBe("placed");
  });

  test("without a long resting the short is accepted (the test above refuses for the hedge alone)", async () => {
    const t = await two();
    expect((await runIntent(BTC({ ...SHORT, accounts: [B] }), t.deps))[0]!.result?.status).toBe("placed");
  });

  test("an account whose read fails still shows what was just sent on it", async () => {
    const t = await two();
    await resolveAccounts(t.state, NOW); // the last good snapshots, before anything is out
    await runIntent(BTC({ accounts: [A] }), t.deps);
    t.v.down.add(PA);
    // Forget the snapshot a later good read may have left: A is judged on the empty one.
    const no = (await runIntent(BTC({ ...SHORT, accounts: [B] }), t.deps))[0]!;
    expect(no.rejected?.join()).toContain("hedge ban");
    expect(entriesOf(t)).toEqual([1, 0]);
  });

  test("an approval is refused when the opposite side came to rest on another account since", async () => {
    const t = await two();
    await runIntent(BTC({ accounts: [A] }), t.deps);
    const p = { id: "p1", source: "engine", accountId: B, coin: "BTC", side: "short", intent: BTC(SHORT) } as never;
    const a = await approveEngineProposal(p, { ...t.deps, mid: async () => 100_200 });
    expect(a.status).toBe("refused");
    expect(a.reasons.join()).toContain("hedge_ban");
    expect(entriesOf(t)).toEqual([1, 0]);
  });
});

describe("the entry lock is shared through the store", () => {
  const quick = { waitMs: 20, sleep: async () => {} };
  test("another process sending holds it: nothing is sent, and an approval stays pending", async () => {
    const t = await two();
    await t.kv.setNx(ENTRY_LOCK_KEY, { token: "other" }, 60_000);
    const out = await runIntent(BTC(), { ...t.deps, entryLock: quick });
    expect(out).toEqual([{ accountId: "*", rejected: [expect.stringContaining("another process has been sending an entry")] }]);
    const a = await approveEngineProposal({ id: "p1", source: "engine", accountId: B, coin: "BTC", side: "long", intent: BTC() } as never, { ...t.deps, entryLock: quick, mid: async () => 100_200 });
    expect([a.status, a.retryable]).toEqual(["refused", true]);
    expect(entriesOf(t)).toEqual([0, 0]);
    // A preview sends nothing, so it does not wait for it.
    expect((await runIntent(BTC(), { ...t.deps, entryLock: quick }, { preview: true })).every((o) => o.decision?.accepted)).toBe(true);
  });
  test("it is freed after a run, sent or refused", async () => {
    const t = await two();
    await runIntent(BTC(), t.deps);
    expect(await t.kv.get(ENTRY_LOCK_KEY)).toBeNull();
    await runIntent(BTC(), t.deps);
    expect(await t.kv.get(ENTRY_LOCK_KEY)).toBeNull();
  });
});
