// A held daily or weekly trade ends by the owner's exit record and nothing else; targets fall back to it too.
import { describe, expect, test } from "bun:test";
import type { ConjectureDeps } from "../src/desk/conjecture-run.ts";
import { runExits } from "../src/desk/exit.ts";
import { cleanExitPolicy, EXITS_KEY, withFallbackTarget } from "../src/desk/exit-policy.ts";
import { addSetup, newSetup, readInbox, setMode, type ManualSetup } from "../src/desk/inbox.ts";
import { engineRequests } from "../src/engine/orders.ts";
import type { AcceptedDecision } from "../src/engine/types.ts";
import { MemoryKv } from "../src/journal/store.ts";

const DAY = 86_400_000, T0 = Date.UTC(2030, 4, 10);
const bar = (t: number, c: number, l = c - 500) => ({ t, o: c, h: c + 500, l, c, v: 1 });
const RECORD = { hold: "1d,1w", close: "own", trail: "1M", fallback: "1d:4", until: "2031-01-01" };

async function desk(o: { bars: ReturnType<typeof bar>[]; mode?: "auto" | "approve"; record?: Record<string, string> }) {
  const kv = new MemoryKv();
  const s = newSetup({ coin: "BTC", side: "long", entries: [90_000], stop: 86_000, targets: [100_000], timeframe: "1d", invalidation_level: 88_000, rationale: "r", arm: false }, { now: T0, by: "routine", taken: new Set() });
  const fired: ManualSetup = { ...s, state: "fired", mandate: true, held: true, accounts: ["a"], fired: { at: new Date(T0).toISOString(), lines: [] }, expiresAt: new Date(T0 + 30 * DAY).toISOString() };
  await addSetup(kv, T0, () => fired);
  await kv.set(EXITS_KEY, cleanExitPolicy(o.record ?? RECORD, T0));
  if (o.mode) await setMode(kv, T0, "a", o.mode);
  const calls: string[] = [], wakes: string[] = [];
  let now = T0 + 60_000, held = true;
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

describe("a held trade's exit", () => {
  test("closes on a close past the thesis level, not on a wick, and only sends on auto", async () => {
    const wick = await desk({ bars: [bar(T0, 91_000, 87_000)], mode: "auto" });
    wick.at(T0 + 2 * DAY);
    await runExits(wick.d, { BTC: 91_000 });
    expect(wick.calls).toEqual([]);
    for (const [mode, calls] of [["auto", ["reduce 1"]], ["approve", []]] as const) {
      const x = await desk({ bars: [bar(T0, 87_500)], mode });
      x.at(T0 + 2 * DAY);
      await runExits(x.d, { BTC: 87_500 });
      expect(x.calls).toEqual([...calls]);
      expect(x.wakes.length).toBe(mode === "auto" ? 0 : 1);
    }
    const off = await desk({ bars: [bar(T0, 87_500)], mode: "auto", record: { ...RECORD, close: "none", trail: "none" } });
    off.at(T0 + 2 * DAY);
    await runExits(off.d, { BTC: 87_500 });
    expect(off.calls).toEqual([]);
  });

  test("sells nothing at a target, trails monthly swings, and ends once the position is gone", async () => {
    // Months from June 2030: a swing low at 95,000 with two higher lows either side.
    const bars = [97_000, 97_000, 95_000, 98_000, 99_000].map((l, i) => bar(Date.UTC(2030, 5 + i, 1), l + 500, l));
    const x = await desk({ bars, mode: "auto" });
    await runExits(x.d, { BTC: 91_000 });
    x.at(Date.UTC(2030, 9, 15)); // the fifth month hasn't closed: no swing yet
    await runExits(x.d, { BTC: 120_000 });
    expect(x.calls).toEqual([]);
    x.at(Date.UTC(2030, 10, 2));
    await runExits(x.d, { BTC: 120_000 });
    expect(x.calls).toHaveLength(1);
    const to = Number(x.calls[0]!.split(" ")[1]);
    expect(to).toBeLessThan(95_000);
    expect(to).toBeGreaterThan(94_000);
    x.flat();
    await runExits(x.d, { BTC: 120_000 });
    expect((await x.setup()).runner?.done).toBeTruthy();
  });

  test("rests no take-profit", () => {
    const d = { coin: "BTC", side: "long", stop: 86_000, targets: [100_000], avgEntry: 90_000, legs: [{ price: 90_000, qty: 0.02 }] } as unknown as AcceptedDecision;
    expect(engineRequests(d, { orderType: "limit", exit: "hold" }, "p", T0)[0]!.orders.map((x) => x.type)).toEqual(["limit", "stop_market"]);
  });
});

describe("the fallback target", () => {
  const p = cleanExitPolicy(RECORD, T0);
  const raw = { side: "long", timeframe: "1d", entries: [90_000], stop: 88_000 };
  test("is the owner's multiple of the risk, only when the agent names none", () => {
    expect(withFallbackTarget(raw, p, T0).targets).toEqual([98_000]);
    expect(withFallbackTarget({ ...raw, side: "short", stop: 92_000 }, p, T0).targets).toEqual([82_000]);
    expect(withFallbackTarget({ ...raw, targets: [95_000] }, p, T0).targets).toEqual([95_000]);
    for (const [x, at] of [[{ ...raw, timeframe: "4h" }, T0], [raw, T0 + 900 * DAY], [{ ...raw, entries: [] }, T0]] as const) expect(withFallbackTarget(x, p, at).targets).toBeUndefined();
  });
  test("takes no default", () => {
    for (const k of Object.keys(RECORD)) expect(() => cleanExitPolicy(Object.fromEntries(Object.entries(RECORD).filter(([x]) => x !== k)), T0)).toThrow();
  });
});
