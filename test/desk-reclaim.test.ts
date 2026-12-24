// Margin reclaim as proposeOpen runs it (src/desk/tools.ts, src/desk/reclaim.ts): a higher-rung entry cut by free margin
// withdraws unconfirmed tickets of the SAME account that rank below it. Never a position, never another account's ticket,
// never a ticket of the new entry's own coin and side, never an order that is not a ticket on the book (an owner's own
// order on Propr is not one: the reclaim only ever names ticket ids).
import { describe, expect, test } from "bun:test";
import type { AccountOutcome } from "../src/engine/run.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import { DEFAULT_QUALITY } from "../src/desk/quality.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, proposeOpen, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import type { DeskAccount, OpenPosition, Ticket } from "../src/desk/types.ts";
import type { Bar } from "../src/types.ts";

const NOW = Date.UTC(2026, 11, 8, 12);
const H = 3_600_000;
const HTF = `## Bias
BTC: BIAS short below 92,000

## Levels
| Level | BTC | What happens |
|---|---|---|
| Support | 88,000-89,000 | sweep zone, 61.8% fib |
`;
const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 6, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const acct = (id: string): DeskAccount => parseAccount({ id, label: id, platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy });
const bar = (t: number, h: number, l: number): Bar => ({ t, o: (h + l) / 2, h, l, c: (h + l) / 2, v: 1 });
const flat = (c: number, n: number, step: number, tr: number): Bar[] => Array.from({ length: n }, (_, i) => bar(NOW - (n - i) * step, c + tr / 2, c - tr / 2));
const tk = (id: string, accountId: string, coin: string, side: "long" | "short", entry: number, over: Partial<Ticket> = {}): Ticket => ({
  id, accountId, intent: { kind: "open", coin, side, orderType: "limit", entry, stop: entry * 0.98, targets: [entry * 1.06], reason: "t" }, notionalUsd: 2_000, leverage: 5, checks: [], warnings: [], createdAt: "", expiresAt: "", status: "sent", ...over,
});
const pos: OpenPosition = { id: "P1", accountId: "mine", coin: "ETH", side: "long", qty: 1, entry: 3_000, stop: 2_900, target: 3_300, openedAt: "" };
const state = (a: DeskAccount, over: Partial<LedgerState> = {}): LedgerState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [], ...over });

/** An outcome whose size was cut by the desk's free margin: it wanted twice the risk it got. */
const decision = (o: Record<string, unknown>) => ({ accepted: true, accountId: "mine", coin: "BTC", side: "long", legs: [{ price: 89_000, qty: 0.05 }], qty: 0.05, avgEntry: 89_000, stop: 87_500, targets: [94_000], notionalUsd: 4_450, riskUsd: 50, riskPct: 0.5, worstLossUsd: 55, leverage: 0.4, setLeverage: 5, rr: 3, roomAfter: { dailyUsd: 400, floorUsd: 900 }, checks: [], ...o });
const cut = (accountId: string): AccountOutcome => ({ accountId, decision: decision({ sizedBy: "ceiling", warnings: ["size cut to the desk free margin"], budgetUsd: 100 }) as never, preview: true });
const uncut = { accountId: "mine", decision: decision({ sizedBy: "risk", warnings: [], budgetUsd: 50 }), preview: true } as unknown as AccountOutcome;

const candles = (_c: string, iv: string) => Promise.resolve(iv === "1h" ? flat(90_000, 48, H, 600) : iv === "15m" ? [bar(NOW - 30 * 60_000, 90_100, 89_900)] : iv === "4h" ? flat(90_000, 30, 4 * H, 2_000) : flat(90_000, 20, 24 * H, 2_000));
const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: {}, signals: [] };

function ctxOf(o: { accounts: DeskAccount[]; states: LedgerState[]; engine: unknown; dry?: boolean; cancelled: string[] }): DeskCtx {
  return {
    accounts: o.accounts,
    book: { states: () => o.states, has: () => false, record: () => {} },
    // Every send through the broker here is a cancel of a ticket (the entries go through the engine stub).
    broker: () => ({ kind: "manual", send: async (t: Ticket) => ((t.intent.kind === "cancel" ? o.cancelled.push(t.intent.ticketId) : null), { status: "sent", detail: t.id }) }),
    engine: o.engine,
    dry: o.dry,
    market: { mids: async () => ({ BTC: 90_000, SOL: 131, HYPE: 40, ETH: 3_000 }), candles, radar: async () => radar },
    guards: DEFAULT_GUARDS, journal: () => {}, thesisFile: "/tmp/none/THESIS.md", now: () => NOW, quality: DEFAULT_QUALITY, thesisDocs: () => [HTF],
  } as unknown as DeskCtx;
}

describe("margin reclaim", () => {
  test("withdraws the same account's unscored and lower-rung tickets, and nothing else", async () => {
    const mine = acct("mine");
    const other = acct("other");
    const states = [
      state(mine, { positions: [pos], pending: [tk("OLD", "mine", "SOL", "long", 130), tk("OTHERSIDE", "mine", "BTC", "short", 95_000, { rung: 5 }), tk("HIGH", "mine", "HYPE", "long", 40, { rung: 5 })] }),
      state(other, { pending: [tk("THEIRS", "other", "SOL", "long", 130)] }),
    ];
    const cancelled: string[] = [];
    const calls: boolean[] = [];
    const engine = async (_i: unknown, o?: { preview?: boolean; asSent?: boolean }) => (calls.push(!!o?.preview && !!o.asSent), o?.preview ? [cut("mine")] : []);
    const out = await proposeOpen(ctxOf({ accounts: [mine, other], states, engine, cancelled }), { origin: "setup", coin: "BTC", side: "long", orderType: "limit", entry: 89_000, stop: 87_500, targets: [94_000], reason: "range low", accounts: ["mine"] });
    expect(out).toContain("margin reclaim");
    expect(cancelled).toEqual(["OLD"]); // not the other account's, not a higher rung, not the position
    expect(calls).toEqual([true, false]); // previewed first, judged as a send, then run
  });

  test("nothing is withdrawn when no entry was cut by margin, or in a dry run", async () => {
    const mine = acct("mine");
    const cancelled: string[] = [];
    const states = [state(mine, { pending: [tk("OLD", "mine", "SOL", "long", 130)] })];
    const idea = { coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 89_000, stop: 87_500, targets: [94_000], reason: "x" };
    await proposeOpen(ctxOf({ accounts: [mine], states, cancelled, engine: async (_i: unknown, o?: { preview?: boolean }) => (o?.preview ? [uncut] : []) }), idea);
    expect(cancelled).toEqual([]);
    await proposeOpen(ctxOf({ accounts: [mine], states, cancelled, dry: true, engine: async (_i: unknown, o?: { preview?: boolean }) => (o?.preview ? [cut("mine")] : []) }), idea);
    expect(cancelled).toEqual([]);
  });
});
