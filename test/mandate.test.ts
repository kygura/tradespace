// A mandate is what lets a routine plan arm itself: it must read as dead the moment anything about it is unsure.
import { describe, expect, test } from "bun:test";
import { cleanMandate, viewMandates, type Mandates } from "../src/desk/mandate.ts";

const NOW = Date.parse("2030-05-10T12:00:00Z");
const m = cleanMandate({ coins: "btc,eth", until: "2030-05-20", lossUsd: 200, maxRiskPct: 0.5, maxOpenTrades: 2 }, 10_000, NOW);
const all: Mandates = { "propr-a": m };
const account = (equity: number | null) => ({ id: "propr-a", enabled: true, equity, openPositions: 0, pendingTickets: 0 });
const view = (equity: number | null, o: Partial<{ now: number; at: string | null; stopped: string | null }> = {}) =>
  viewMandates(all, { "propr-a": "auto" }, [account(equity)], { now: NOW, at: new Date(NOW).toISOString(), stopped: null, ...o })[0]!;

describe("a mandate", () => {
  test("counts the loss from the equity it was written at, and gains add nothing", () => {
    expect(view(10_000).lossLeftUsd).toBe(200);
    expect(view(9_850).lossLeftUsd).toBe(50);
    expect(view(10_500).lossLeftUsd).toBe(200);
    expect(view(9_800)).toMatchObject({ live: false, over: true, lossLeftUsd: 0 });
  });

  test("is not live when ended, stopped or unreadable; only the first is for good", () => {
    expect(view(10_000, { now: NOW + 365 * 86_400_000, at: new Date(NOW + 365 * 86_400_000).toISOString() })).toMatchObject({ live: false, over: true });
    expect(view(10_000, { stopped: "the kill switch is on (PROPR_KILL)" })).toMatchObject({ live: false, over: false });
    expect(view(null)).toMatchObject({ live: false, over: false, lossLeftUsd: null });
    expect(view(10_000, { at: new Date(NOW - 3_600_000).toISOString() })).toMatchObject({ live: false, lossLeftUsd: null });
  });

  test("takes no default and no past day", () => {
    const ok = { coins: "BTC", until: "2030-05-20", lossUsd: 1, maxRiskPct: 1, maxOpenTrades: 1 };
    for (const k of Object.keys(ok)) expect(() => cleanMandate({ ...ok, [k]: undefined }, 10_000, NOW)).toThrow();
    expect(() => cleanMandate({ ...ok, until: "2030-05-09" }, 10_000, NOW)).toThrow();
    expect(() => cleanMandate(ok, 0, NOW)).toThrow();
  });
});

// ------------------------------------------------------------------ the desk's pass: arm, drop, send, ask back
import { runInbox } from "../src/desk/inbox-run.ts";
import { addSetup, newSetup, readInbox, setMode, type ManualSetup } from "../src/desk/inbox.ts";
import { MANDATES_KEY } from "../src/desk/mandate.ts";
import { cleanExitPolicy, EXITS_KEY } from "../src/desk/exit-policy.ts";
import { ROUTINE_KEY_ID } from "../src/agent/env-key.ts";
import { RESTING_KEY } from "../src/engine/expiry.ts";
import { deskFixture, T0 } from "./fixtures/mandate-desk.ts";

const PLAN = { coin: "BTC", side: "long", entries: [90_000], stop: 88_000, targets: [100_000], rationale: "value range", thesis_id: "t1", rest: true, invalidation_level: 89_000, arm: false };
async function filed(kv: Parameters<typeof addSetup>[0], call: "keep" | "drop") {
  const s = newSetup(PLAN, { now: T0, by: "routine", key: ROUTINE_KEY_ID, taken: new Set() });
  const checked: ManualSetup = { ...s, needsPreview: false, checkDue: null, timingState: { state: "triggered", at: new Date(T0).toISOString(), since: new Date(T0).toISOString(), reason: "", thesis: null, checks: [], forced: null }, check: { at: new Date(T0).toISOString(), by: "routine", call, objection: "thin", why: "w", past: "p", found: [], unknown: [], sources: [], dataAt: new Date(T0).toISOString(), on: s } };
  await addSetup(kv, T0, () => checked);
  return s.id;
}
const mandate = (over: Record<string, unknown> = {}) => ({ "propr-10k": { coins: ["BTC"], until: "2026-12-31", lossUsd: 300, maxRiskPct: 0.25, maxOpenTrades: 2, equityAtSet: 10_000, setAt: new Date(T0 - 1000).toISOString(), ...over } });
const one = async (kv: Parameters<typeof readInbox>[0], id: string) => (await readInbox(kv)).items.find((x) => x.id === id)!;

describe("the desk inside a mandate", () => {
  test("with none, a kept plan waits for the owner as before", async () => {
    const d = deskFixture();
    const id = await filed(d.kv, "keep");
    await runInbox(d.deps, d.mids);
    expect((await one(d.kv, id)).state).toBe("logged");
  });

  test("a dropped plan is cancelled; a kept one arms on the covered account only", async () => {
    const d = deskFixture();
    await d.kv.set(MANDATES_KEY, mandate());
    const gone = await filed(d.kv, "drop");
    await runInbox(d.deps, d.mids);
    expect((await one(d.kv, gone)).state).toBe("cancelled");
    const id = await filed(d.kv, "keep");
    await runInbox(d.deps, d.mids);
    expect(await one(d.kv, id)).toMatchObject({ state: "armed", mandate: true, accounts: ["propr-10k"] });
  });

  test("a held daily plan with no level to close on waits for the owner", async () => {
    const d = deskFixture();
    await d.kv.set(EXITS_KEY, cleanExitPolicy({ hold: "1d", close: "own", trail: "none", fallback: "none", until: "2026-12-31" }, T0));
    await d.kv.set(MANDATES_KEY, mandate());
    const s = newSetup({ ...PLAN, rest: false, invalidation_level: undefined, timeframe: "1d" }, { now: T0, by: "routine", key: ROUTINE_KEY_ID, taken: new Set() });
    await addSetup(d.kv, T0, () => ({ ...s, needsPreview: false, checkDue: null, check: { at: new Date(T0).toISOString(), by: "routine", call: "keep" as const, objection: "thin", why: "w", past: "p", found: [], unknown: [], sources: [], dataAt: new Date(T0).toISOString(), on: s } }));
    await runInbox(d.deps, d.mids);
    expect((await one(d.kv, s.id)).state).toBe("logged");
  });

  test("its resting order goes out at once and is asked back when its invalidation trades", async () => {
    const d = deskFixture();
    await d.kv.set(MANDATES_KEY, mandate());
    await setMode(d.kv, T0, "propr-10k", "approve");
    const id = await filed(d.kv, "keep");
    for (let i = 0; i < 3; i++) await runInbox(d.deps, d.mids); // arm, size, send
    expect((await one(d.kv, id)).state).toBe("fired");
    expect((await one(d.kv, id)).fired!.lines.join(" ")).not.toContain("REFUSED");
    await d.kv.set(RESTING_KEY, [{ accountId: "propr-10k", proprId: "p", coin: "BTC", side: "long", at: T0, until: T0 + 1e7, ids: ["a"], tag: `inbox_${id}` }]);
    await runInbox(d.deps, d.mids);
    expect((await one(d.kv, id)).withdrawn).toBeFalsy();
    await runInbox(d.deps, { BTC: 88_900 });
    expect((await one(d.kv, id)).withdrawn?.why).toContain("invalidation");
    expect(((await d.kv.get(RESTING_KEY)) as Array<{ until: number }>)[0]!.until).toBeLessThanOrEqual(T0);
  });

  test("a spent budget arms nothing; the kill switch stops arming", async () => {
    for (const [m, env] of [[mandate({ equityAtSet: 10_300 }), {}], [mandate(), { PROPR_KILL: "true" }]] as const) {
      const d = deskFixture();
      d.deps.env = env;
      await d.kv.set(MANDATES_KEY, m);
      const id = await filed(d.kv, "keep");
      await runInbox(d.deps, d.mids);
      expect((await one(d.kv, id)).state).toBe("logged");
    }
  });
});
