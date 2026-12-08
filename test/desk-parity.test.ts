// The rest of the propr-desk parity port: breakeven plans, the liquidation buffer in sizing, typed cancel grounds, margin
// reclaim, chase entries, decline-required duties, narrative flips and the order-flow helpers. Pure, plus fakes.
import { describe, expect, test } from "bun:test";
import { atR, breakevenError, breakevenStore, evalBreakevens, planForPosition, planForTicket, runBreakevens } from "../src/desk/breakeven.ts";
import { verifyGrounds, parseVerdict, type CancelCtx } from "../src/desk/cancel.ts";
import { chaseConfig, chasePrice, chaseStep, chaseStore, runChases, DEFAULT_CHASE, type ChaseJob } from "../src/desk/chase.ts";
import { dutiesOf, dutyRun } from "../src/desk/duties.ts";
import { depth, fundingTrend, imbalance, oiChange, oiLabel } from "../src/desk/flow.ts";
import { planReclaim } from "../src/desk/reclaim.ts";
import { liquidationStopError, maxLeverageForStop, sizeOpen } from "../src/desk/risk.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, cancelWithGrounds, declineDuty, proposeOpen, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import { narrativeFlips, narrativeView } from "../src/desk/wakes.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import type { DeskAccount, Intent, OpenPosition, Ticket } from "../src/desk/types.ts";
import type { Narrative } from "../src/watch/narratives.ts";

const NOW = Date.UTC(2026, 11, 8, 12);
const MIN = 60_000;
const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 3, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const acct = (id: string, platform: "breakout" | "propr" = "breakout"): DeskAccount => parseAccount({ id, label: id, platform, broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy });
const state = (a: { id: string; size: number }, over: Partial<LedgerState> = {}): LedgerState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [], ...over });
const pos = (over: Partial<OpenPosition> = {}): OpenPosition => ({ id: "P1", accountId: "a", coin: "BTC", side: "long", qty: 0.01, entry: 90_000, stop: 88_000, target: 95_000, openedAt: "", ...over });
const ticket = (id: string, coin: string, side: "long" | "short", entry: number, over: Partial<Ticket> = {}): Ticket => ({ id, accountId: "a", intent: { kind: "open", coin, side, orderType: "limit", entry, stop: side === "long" ? entry * 0.98 : entry * 1.02, targets: [entry * (side === "long" ? 1.06 : 0.94)], reason: "t" }, notionalUsd: 2_000, leverage: 5, checks: [], warnings: [], createdAt: "", expiresAt: "", status: "sent", ...over });

describe("breakeven", () => {
  test("the price must sit on the profit side and not be crossed yet", () => {
    expect(breakevenError("long", 90_000, 92_000, 91_000)).toBeNull();
    expect(breakevenError("long", 90_000, 89_000)).toContain("above");
    expect(breakevenError("short", 90_000, 88_000, 87_500)).toContain("already crossed");
    expect(atR("long", 90_000, 88_000, 1.5)).toBe(93_000);
    expect(atR("short", 90_000, 92_000, 1)).toBe(88_000);
  });

  test("a ticket's plan waits, attaches to the position it filled into, and is due once price crosses", () => {
    const plan = planForTicket({ id: "T1" }, "BTC", "long", 92_000);
    const waiting = evalBreakevens({ [plan.id]: plan }, [state({ id: "a", size: 1 }, { pending: [ticket("T1", "BTC", "long", 90_000)] })], { BTC: 93_000 }, NOW);
    expect(waiting.due).toHaveLength(0);
    expect(waiting.next[plan.id]).toBeDefined();
    const filled = [state({ id: "a", size: 1 }, { positions: [pos({ ticketId: "T1" })] })];
    expect(evalBreakevens({ [plan.id]: plan }, filled, { BTC: 91_000 }, NOW).next[plan.id]!.positionId).toBe("P1");
    expect(evalBreakevens({ [plan.id]: plan }, filled, { BTC: 92_500 }, NOW).due[0]!.position.id).toBe("P1");
    const gone = evalBreakevens({ [plan.id]: plan }, [state({ id: "a", size: 1 })], { BTC: 93_000 }, NOW);
    expect(gone.dropped[0]!.why).toContain("ticket is gone");
  });

  test("a position by coin and side alone is never inherited, and a stop already at entry drops the plan", () => {
    const plan = planForTicket({ id: "T9" }, "BTC", "long", 92_000);
    const other = [state({ id: "a", size: 1 }, { positions: [pos()] })];
    expect(evalBreakevens({ [plan.id]: plan }, other, { BTC: 93_000 }, NOW).dropped).toHaveLength(1);
    const p = planForPosition(pos(), 92_000);
    const atEntry = [state({ id: "a", size: 1 }, { positions: [pos({ stop: 90_000 })] })];
    expect(evalBreakevens({ [p.id]: p }, atEntry, { BTC: 93_000 }, NOW).dropped[0]!.why).toContain("already at or past");
  });

  test("a move goes through manage; a refusal backs off 1, 2, 5, 10 minutes, then gives up", async () => {
    const store = breakevenStore(null);
    store.add(planForPosition(pos(), 92_000));
    const states = [state({ id: "a", size: 1 }, { positions: [pos()] })];
    const lines: string[] = [];
    const sent: Intent[] = [];
    let now = NOW;
    const deps = { store, manage: async (i: Intent) => { sent.push(i); return "REFUSED: broker down"; }, journal: (l: string) => lines.push(l), now: () => now };
    expect(await runBreakevens(deps, states, { BTC: 93_000 })).toBe(0);
    expect(Object.values(store.all())[0]!.nextTryAt).toBe(NOW + MIN);
    expect(await runBreakevens(deps, states, { BTC: 93_000 })).toBe(0); // still backing off
    expect(sent).toHaveLength(1);
    for (const wait of [1, 2, 5, 10]) { now += wait * MIN; await runBreakevens(deps, states, { BTC: 93_000 }); }
    expect(sent).toHaveLength(5);
    expect(Object.keys(store.all())).toHaveLength(0);
    expect(lines.at(-1)).toContain("gave up");
    store.add(planForPosition(pos(), 92_000));
    const ok = { ...deps, manage: async (i: Intent) => { sent.push(i); return "ok"; } };
    expect(await runBreakevens(ok, states, { BTC: 93_000 })).toBe(1);
    expect(sent.at(-1)).toMatchObject({ kind: "move_stop", positionId: "P1", stop: 90_000 });
  });
});

describe("liquidation buffer in sizing", () => {
  const open = (stop: number): Extract<Intent, { kind: "open" }> => ({ kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90_000, stop, targets: [90_000 + (90_000 - stop) * 3], reason: "t" });
  test("the cap follows the stop distance", () => {
    expect(maxLeverageForStop(90_000, 88_000)).toBe(17); // exactly 18 sits on the line, so one less
    expect(maxLeverageForStop(90_000, 80_000)).toBe(3);
    expect(liquidationStopError("long", 90_000, 80_000, 10)).toContain("too close to the estimated liquidation");
    expect(liquidationStopError("long", 90_000, 88_000, 10)).toBeNull();
  });
  test("a fixed leverage over the cap refuses; a chosen one is capped", () => {
    const b = acct("b", "breakout"), p = acct("p", "propr");
    const fixedLev = b.rules.leverage.byCoin.BTC ?? b.rules.leverage.default;
    const wide = 90_000 - Math.ceil((90_000 * 0.4) / (fixedLev - 0.5)); // a stop wide enough that the fixed leverage is over the cap
    const r = sizeOpen(b, state(b), open(wide));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("liquidation");
    const q = sizeOpen(p, state(p), open(80_000));
    if (q.ok) expect(q.leverage).toBeLessThanOrEqual(3);
    else expect(q.reason).not.toContain("liquidation");
  });
});

describe("cancel grounds", () => {
  const nar = (over: Partial<Narrative> = {}): Narrative => ({ slug: "fed-cut", title: "Fed cuts", status: "open", outcome: "cut", odds: 0.3, assets: [{ symbol: "BTC", ifYes: "up" }], tells: [], history: [], ...over });
  const c = (over: Partial<CancelCtx> = {}): CancelCtx => ({ ticket: { coin: "BTC", side: "long", entry: 89_000, rung: 2 }, mid: 87_500, maxAwayPct: 3, thesis: "| Support | 88,000 |", narratives: [nar()], ...over });
  test("code verifies what it can", () => {
    expect(verifyGrounds({ kind: "invalidation_hit", level: 88_000 }, c()).verified).toBe(true);
    expect(verifyGrounds({ kind: "invalidation_hit", level: 86_000 }, c()).verified).toBe(false);
    expect(verifyGrounds({ kind: "stale_distance" }, c({ mid: 95_000 })).verified).toBe(true);
    expect(verifyGrounds({ kind: "stale_distance" }, c()).verified).toBe(false);
    expect(verifyGrounds({ kind: "narrative_flip", slug: "fed-cut" }, c()).verified).toBe(true); // odds 30% on an up-if-yes: expects down
    expect(verifyGrounds({ kind: "narrative_flip", slug: "fed-cut" }, c({ narratives: [nar({ odds: 0.8 })] })).verified).toBe(false);
    expect(verifyGrounds({ kind: "higher_rung_setup", coin: "ETH", rung: 4 }, c()).verified).toBe(false);
    expect(verifyGrounds({ kind: "other", text: "feels off" }, c()).verified).toBe(false);
    expect(parseVerdict('ok {"verdict":"invalid","objection":"vague"}')).toEqual({ verdict: "invalid", objection: "vague" });
    expect(parseVerdict("nope")).toBeNull();
  });

  const ctxWith = (reviewCancel?: (input: string) => Promise<string>) => {
    const a = acct("a");
    const st = state(a, { pending: [ticket("T1", "BTC", "long", 89_000, { rung: 2 })] });
    const lines: string[] = [];
    const ctx = {
      accounts: [a], book: { states: () => [st], has: () => false, record: () => {} },
      broker: () => ({ kind: "manual", send: async (t: Ticket) => ({ status: "sent", detail: t.id }) }),
      market: { mids: async () => ({ BTC: 89_500 }), candles: async () => [], radar: async () => ({ at: NOW, universe: [], ideas: [], features: {}, signals: [] }) },
      guards: DEFAULT_GUARDS, entries: { today: () => 0, reserve: () => true, release: () => {} }, journal: (l: string) => lines.push(l),
      thesisFile: "/tmp/none/THESIS.md", now: () => NOW, thesisDocs: () => ["| Support | 88,000 |"], reviewCancel,
    } as unknown as DeskCtx;
    return { ctx, lines, st };
  };
  test("unverified grounds with no reviewer are refused and the ticket stays", async () => {
    const { ctx, st } = ctxWith();
    const out = await cancelWithGrounds(ctx, "T1", { kind: "other", text: "feels off" }, "meh");
    expect(out).toStartWith("REFUSED: the ticket stays");
    expect(st.pending).toHaveLength(1);
  });
  test("the reviewer's verdict decides unverified grounds", async () => {
    const no = await cancelWithGrounds(ctxWith(async () => '{"verdict":"invalid","objection":"no level named"}').ctx, "T1", { kind: "other", text: "x" }, "x");
    expect(no).toContain("no level named");
    const yes = await cancelWithGrounds(ctxWith(async () => '{"verdict":"valid"}').ctx, "T1", { kind: "other", text: "the thesis changed" }, "x");
    expect(yes).not.toContain("REFUSED: the ticket stays");
  });
});

describe("margin reclaim", () => {
  test("withdraws lower-rung, unscored and stale tickets first, never the new entry's coin and side", () => {
    const pending = [ticket("R3", "ETH", "long", 3_000, { rung: 3 }), ticket("R1", "SOL", "long", 130, { rung: 1 }), ticket("NO", "HYPE", "short", 40), ticket("SAME", "BTC", "long", 89_000, { rung: 1 }), ticket("FAR", "ETH", "short", 3_400, { rung: 2 })];
    const r = planReclaim({ needMargin: 700, rung: 3, pending, mids: { ETH: 3_000, SOL: 131, HYPE: 40, BTC: 90_000 }, maxAwayPct: 3, exclude: { coin: "BTC", side: "long" } });
    expect(r.picks.map((p) => p.ticket.id)).toEqual(["NO", "R1"]);
    expect(r.freed).toBe(800);
    const all = planReclaim({ needMargin: 10_000, rung: 3, pending, mids: { ETH: 3_000, SOL: 131, HYPE: 40, BTC: 90_000 }, maxAwayPct: 3, exclude: { coin: "BTC", side: "long" } });
    expect(all.picks.map((p) => p.ticket.id)).toEqual(["NO", "R1", "FAR"]);
    expect(planReclaim({ needMargin: 0, rung: 3, pending, mids: {}, maxAwayPct: 3, exclude: { coin: "BTC", side: "long" } }).picks).toHaveLength(0);
  });
});

describe("chase", () => {
  const job = (over: Partial<ChaseJob> = {}): ChaseJob => ({ id: "C1", coin: "BTC", side: "long", stop: 88_000, targets: [96_000], reason: "breakout", firstPx: 90_045, startedAt: NOW, ticketIds: ["T1"], px: 90_045, ...over });
  const live = [state({ id: "a", size: 1 }, { pending: [ticket("T1", "BTC", "long", 90_045)] })];
  test("config reads trading timeframes and clamps", () => {
    expect(chaseConfig({}, () => null)).toEqual(DEFAULT_CHASE);
    expect(chaseConfig({ DESK_CHASE_MAX_TIME: "1h", DESK_CHASE_MAX_PCT: "9" }, (s) => (s === "1h" ? 60 : null))).toMatchObject({ maxMin: 60, maxPct: 3 });
    expect(chasePrice("long", 90_000, 0.05)).toBe(90_045);
    expect(chasePrice("short", 90_000, 0.05)).toBe(89_955);
  });
  test("each poll: filled, gone, ran too far, timed out, re-price or hold", () => {
    expect(chaseStep(job(), [state({ id: "a", size: 1 }, { positions: [pos({ ticketId: "T1" })] })], { BTC: 90_000 }, NOW, DEFAULT_CHASE).kind).toBe("filled");
    expect(chaseStep(job(), [state({ id: "a", size: 1 })], { BTC: 90_000 }, NOW, DEFAULT_CHASE).kind).toBe("gone");
    expect(chaseStep(job(), live, { BTC: 90_500 }, NOW, DEFAULT_CHASE).kind).toBe("end");
    expect(chaseStep(job(), live, { BTC: 90_000 }, NOW + 21 * MIN, DEFAULT_CHASE).kind).toBe("end");
    const r = chaseStep(job(), live, { BTC: 90_200 }, NOW + MIN, DEFAULT_CHASE);
    expect(r).toMatchObject({ kind: "reprice", to: chasePrice("long", 90_200, 0.05) });
    expect(chaseStep(job(), live, { BTC: 90_005 }, NOW + MIN, DEFAULT_CHASE).kind).toBe("hold");
  });
  test("the runner re-prices, and an ended chase cancels its ticket and wakes the decider", async () => {
    const store = chaseStore(null);
    store.add(job());
    const cancels: string[] = [], wakes: string[] = [], lines: string[] = [];
    let now = NOW + MIN;
    const deps = { store, cfg: DEFAULT_CHASE, cancel: async (id: string) => (cancels.push(id), "ok"), repropose: async () => ["T2"], journal: (l: string) => lines.push(l), wake: (k: string) => wakes.push(k), now: () => now };
    await runChases(deps, live, { BTC: 90_200 });
    expect(cancels).toEqual(["T1"]);
    expect(store.all()[0]!.ticketIds).toEqual(["T2"]);
    now = NOW + 30 * MIN;
    await runChases(deps, [state({ id: "a", size: 1 }, { pending: [ticket("T2", "BTC", "long", 90_245)] })], { BTC: 90_200 });
    expect(cancels).toEqual(["T1", "T2"]);
    expect(wakes).toEqual(["chase:C1"]);
    expect(store.all()).toHaveLength(0);
    expect(lines.at(-1)).toContain("CHASE ABANDONED");
  });

  test("a chase entry needs the BIAS to agree and an open volatility window", async () => {
    const a = acct("a");
    const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: {}, signals: [] };
    const ctx = {
      accounts: [a], book: { states: () => [state(a)], has: () => false, record: () => {} },
      broker: () => ({ kind: "manual", send: async (t: Ticket) => ({ status: "sent", detail: t.id }) }),
      market: { mids: async () => ({ BTC: 90_000 }), candles: async () => [], radar: async () => radar },
      guards: DEFAULT_GUARDS, entries: { today: () => 0, reserve: () => true, release: () => {} }, journal: () => {},
      thesisFile: "/tmp/none/THESIS.md", now: () => NOW, thesisDocs: () => ["## Bias\nBTC: BIAS short below 92,000"],
      chases: chaseStore(null), chaseCfg: DEFAULT_CHASE, dry: true,
    } as unknown as DeskCtx;
    const out = await proposeOpen(ctx, { coin: "BTC", side: "long", orderType: "limit", entry: 90_000, stop: 88_000, targets: [96_000], reason: "breakout", mode: "chase" });
    expect(out).toContain("REFUSED");
    expect(out).toMatch(/BIAS/i);
  });
});

describe("decline-required duties", () => {
  test("one duty per coin with a big move, with its direction", () => {
    const d = dutiesOf([
      { tier: "hard", kind: "bigmove", key: "a", reason: "BTC 1h -3.2%", coin: "BTC" },
      { tier: "hard", kind: "bigmove", key: "b", reason: "BTC 4h -5%", coin: "BTC" },
      { tier: "hard", kind: "bigmove", key: "c", reason: "SOL 1h +4.1%", coin: "SOL" },
      { tier: "soft", kind: "level", key: "d", reason: "ETH near 3,000", coin: "ETH" },
    ]);
    expect(d.map((x) => `${x.coin}:${x.dir}`)).toEqual(["BTC:down", "SOL:up"]);
    const run = dutyRun(d);
    run.entered.add("SOL");
    expect(d.map(run.outcome)).toEqual(["ignored", "entered"]);
  });

  test("a factual check that is false is refused; a judgment check is accepted unverified", async () => {
    const a = acct("a");
    const duties = dutyRun(dutiesOf([{ tier: "hard", kind: "bigmove", key: "a", reason: "BTC 1h -3.2%", coin: "BTC" }]));
    const ctx = {
      accounts: [a], book: { states: () => [state(a)], has: () => false, record: () => {} },
      broker: () => ({ kind: "manual", send: async () => ({ status: "sent", detail: "" }) }),
      market: { mids: async () => ({ BTC: 87_000 }), candles: async () => [], radar: async () => ({ at: NOW, universe: [], ideas: [], features: {}, signals: [] }) },
      guards: DEFAULT_GUARDS, entries: { today: () => 0, reserve: () => true, release: () => {} }, journal: () => {},
      thesisFile: "/tmp/none/THESIS.md", now: () => NOW, thesisDocs: () => [], duties,
    } as unknown as DeskCtx;
    expect(await declineDuty(ctx, "BTC", "entry_limit_reached", "x")).toContain("is not true");
    expect(await declineDuty(ctx, "BTC", "already_positioned", "x")).toContain("is not true");
    expect(await declineDuty(ctx, "ETH", "no_valid_level", "x")).toContain("no big-move duty");
    expect(await declineDuty(ctx, "BTC", "no_valid_level", "nothing between 85k and 88k")).toContain("unverified");
    expect(duties.outcome(duties.duties[0]!)).toBe("declined");
  });
});

describe("narrative flips", () => {
  const n = (odds: number, status = "open") => [{ slug: "fed-cut", status, odds, assets: [{ symbol: "BTC", ifYes: "up" as const }, { symbol: "ETH", ifYes: "up" as const }] }];
  test("a change in the expected move on a held coin wakes once per new value", () => {
    const held = new Set(["BTC"]);
    expect(narrativeFlips(null, narrativeView(n(0.7)), held)).toEqual([]);
    expect(narrativeFlips(narrativeView(n(0.7)), narrativeView(n(0.65)), held)).toEqual([]);
    const f = narrativeFlips(narrativeView(n(0.7)), narrativeView(n(0.3)), held);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ coin: "BTC", key: "flip:fed-cut|BTC:down" });
    expect(narrativeFlips(narrativeView(n(0.7)), narrativeView(n(0.7, "resolved")), held)[0]!.reason).toContain("up -> resolved");
  });
});

describe("flow helpers", () => {
  test("price and open interest read together", () => {
    expect(oiLabel(1, 2)).toBe("new longs");
    expect(oiLabel(1, -2)).toBe("short covering");
    expect(oiLabel(-1, 2)).toBe("new shorts");
    expect(oiLabel(-1, -2)).toBe("long liquidation");
    expect(oiLabel(0.01, 5)).toBe("no clear signal");
  });
  test("funding trend, book depth, imbalance and the OI ring", () => {
    expect(fundingTrend([])).toBeNull();
    expect(fundingTrend([...Array(16).fill(1e-5), ...Array(8).fill(3e-5)])!.trend).toBe("rising");
    expect(fundingTrend(Array(24).fill(1e-5))!.trend).toBe("flat");
    const bids = [{ px: 100, sz: 1 }, { px: 99.9, sz: 2 }, { px: 99, sz: 5 }];
    expect(depth(bids, 100, 0.25)).toBeCloseTo(100 + 199.8, 5);
    expect(depth(bids.slice(0, 2), 100, 0.25)).toBeNull();
    expect(imbalance(300, 100)).toBe(50);
    expect(imbalance(0, 0)).toBeNull();
    const H = 3_600_000;
    const ring = [{ t: NOW - 4 * H, oi: 100, px: 100 }, { t: NOW - H, oi: 110, px: 101 }];
    expect(oiChange(ring, { t: NOW, oi: 121, px: 102.01 }, 1)!.oiPct).toBeCloseTo(10, 5);
    expect(oiChange(ring, { t: NOW, oi: 121, px: 102.01 }, 4)!.pxPct).toBeCloseTo(2.01, 5);
    expect(oiChange([], { t: NOW, oi: 1, px: 1 }, 1)).toBeNull();
  });
});
