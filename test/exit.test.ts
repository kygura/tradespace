// The exit rule of a daily or weekly mandate trade: half at the first target, out on a close past the thesis level, and
// the rest behind the swings.
import { describe, expect, test } from "bun:test";
import type { ConjectureDeps } from "../src/desk/conjecture-run.ts";
import { runExits } from "../src/desk/exit.ts";
import { addSetup, newSetup, readInbox, setMode, type ManualSetup } from "../src/desk/inbox.ts";
import { engineRequests } from "../src/engine/orders.ts";
import type { AcceptedDecision } from "../src/engine/types.ts";
import { MemoryKv } from "../src/journal/store.ts";

const DAY = 86_400_000, T0 = Date.UTC(2030, 4, 10);
const bar = (i: number, c: number, l = c - 500) => ({ t: T0 + i * DAY, o: c, h: c + 500, l, c, v: 1 });

async function desk(o: { bars: ReturnType<typeof bar>[]; mode?: "auto" | "approve"; held?: boolean }) {
  const kv = new MemoryKv();
  const s = newSetup({ coin: "BTC", side: "long", entries: [90_000], stop: 86_000, targets: [100_000], timeframe: "1d", invalidation_level: 88_000, rationale: "r", arm: false }, { now: T0, by: "routine", taken: new Set() });
  const fired: ManualSetup = { ...s, state: "fired", mandate: true, accounts: ["a"], fired: { at: new Date(T0).toISOString(), lines: [] }, expiresAt: new Date(T0 + 30 * DAY).toISOString() };
  await addSetup(kv, T0, () => fired);
  if (o.mode) await setMode(kv, T0, "a", o.mode);
  const calls: string[] = [], wakes: string[] = [];
  let now = T0 + 60_000, held = o.held ?? true;
  const d = {
    kv,
    ctx: { accounts: [{ id: "a", proprAccountId: "p" }], dry: false, now: () => now, market: { candles: async () => o.bars } },
    positions: {
      read: async () => (held ? { pos: { stop: 86_000 }, stops: [] } : null),
      reduce: async (_: string, __: unknown, frac: number) => (calls.push(`reduce ${frac}`), "closed"),
      tighten: async (_: string, __: unknown, ___: unknown, to: number) => (calls.push(`stop ${to}`), "moved"),
    },
    wake: async (w: { text: string }) => (wakes.push(w.text), true),
  } as unknown as ConjectureDeps;
  return { d, calls, wakes, at: (t: number) => (now = t), flat: () => (held = false), setup: async () => (await readInbox(kv)).items[0]! };
}

describe("a daily trade's exit", () => {
  test("closes on a daily close past the thesis level, not on a wick, and only sends on auto", async () => {
    const wick = await desk({ bars: [bar(0, 91_000, 87_000)], mode: "auto" });
    wick.at(T0 + 2 * DAY);
    await runExits(wick.d, { BTC: 91_000 });
    expect(wick.calls).toEqual([]);
    for (const [mode, calls] of [["auto", ["reduce 1"]], ["approve", []]] as const) {
      const x = await desk({ bars: [bar(0, 87_500)], mode });
      x.at(T0 + 2 * DAY);
      await runExits(x.d, { BTC: 87_500 });
      expect(x.calls).toEqual([...calls]);
      expect(x.wakes.length).toBe(mode === "auto" ? 0 : 1);
    }
  });

  test("trails only after the first target trades, and ends once the position is gone", async () => {
    // A swing low at 95,000 two bars in, with two higher lows either side.
    const bars = [bar(1, 97_000), bar(2, 97_000), bar(3, 97_000, 95_000), bar(4, 98_000), bar(5, 99_000)];
    const x = await desk({ bars, mode: "auto" });
    await runExits(x.d, { BTC: 91_000 });
    x.at(T0 + 7 * DAY);
    await runExits(x.d, { BTC: 99_000 });
    expect(x.calls).toEqual([]);
    await runExits(x.d, { BTC: 100_100 });
    expect(x.calls).toHaveLength(1);
    expect(Number(x.calls[0]!.split(" ")[1])).toBeLessThan(95_000);
    expect(Number(x.calls[0]!.split(" ")[1])).toBeGreaterThan(94_000);
    x.flat();
    await runExits(x.d, { BTC: 100_100 });
    expect((await x.setup()).runner?.done).toBeTruthy();
  });

  test("rests a take-profit for half and none for the rest", () => {
    const d = { coin: "BTC", side: "long", stop: 86_000, targets: [100_000, 110_000], avgEntry: 90_000, legs: [{ price: 90_000, qty: 0.02 }] } as unknown as AcceptedDecision;
    const tps = engineRequests(d, { orderType: "limit", exit: "trail" }, "p", T0)[0]!.orders.filter((x) => x.type === "take_profit_market");
    expect(tps.map((x) => [x.triggerPrice, x.quantity])).toEqual([["100000", "0.01"]]);
  });
});
