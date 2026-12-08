// The desk's tools (src/desk/tools.ts): entry guards, ticket ids, one proposal sized per account, the hedge ban, stop
// moves that only tighten, and the tool plumbing (zod in, JSON Schema out). No network: market and brokers are fakes.
import { describe, expect, test } from "bun:test";
import type { BrokerResult } from "../src/desk/broker.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import { parseAccount } from "../src/desk/rules.ts";
import { DEFAULT_GUARDS, apiTools, entryReasons, makeTools, manage, proposeOpen, runTool, ticketId, windowsText, type DeskCtx, type Radar } from "../src/desk/tools.ts";
import type { DeskAccount, Ticket } from "../src/desk/types.ts";
import type { Bar } from "../src/types.ts";
import type { CalEvent } from "../src/intel/events.ts";

const NOW = Date.UTC(2026, 11, 3, 12);
const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const acct = (id: string, size: number, enabled = true): DeskAccount => parseAccount({ id, label: id, platform: "breakout", broker: "manual", plan: "pro", size, stage: "eval", enabled, policy });
const state = (a: DeskAccount, over: Partial<LedgerState> = {}): LedgerState => ({
  accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [], ...over,
});
const bars = (c: number, tr: number): Bar[] => Array.from({ length: 48 }, (_, i) => ({ t: NOW - (48 - i) * 3_600_000, o: c, h: c + tr / 2, l: c - tr / 2, c, v: 1 }));

function fixture(o: { states?: LedgerState[]; mids?: Record<string, number>; accounts?: DeskAccount[] } = {}) {
  const accounts = o.accounts ?? [acct("bo-10k", 10_000), acct("bo-25k", 25_000)];
  const states = o.states ?? accounts.map((a) => state(a));
  const sent: Ticket[] = [];
  const lines: string[] = [];
  let entries = 0;
  const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: {}, signals: [] };
  const ctx: DeskCtx = {
    accounts,
    book: {
      states: () => states,
      has: (id, t) => states.some((s) => s.accountId === id && s.pending.some((x) => x.id === t)),
      record: (t) => states.find((s) => s.accountId === t.accountId)!.pending.push(t),
    },
    broker: () => ({
      kind: "manual",
      send: async (t): Promise<BrokerResult> => {
        sent.push(t);
        ctx.book.record(t);
        return { status: "sent", detail: t.id };
      },
    }),
    market: { mids: async () => o.mids ?? { BTC: 100_000 }, candles: async () => bars(100_000, 500), radar: async () => radar },
    guards: DEFAULT_GUARDS,
    entries: { today: () => entries, reserve: (max) => (entries < max ? (entries++, true) : false), release: () => void entries-- },
    journal: (l) => void lines.push(l),
    thesisFile: "/tmp/desk-tools-test/THESIS.md",
    now: () => NOW,
  };
  return { ctx, sent, lines, states, entriesUsed: () => entries };
}

const LONG = { coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 99_500, stop: 98_500, targets: [102_500], reason: "range low reclaim" };

describe("entry guards", () => {
  const base = { side: "long" as const, orderType: "limit" as const, entry: 99_500, stop: 98_500, mid: 100_000, atr1h: 500, lastLossAt: null, entriesToday: 0, now: NOW };
  test("a clean limit long passes", () => expect(entryReasons(base, DEFAULT_GUARDS)).toEqual([]));
  test("a stop under 1 x the 1h ATR is refused as noise", () => expect(entryReasons({ ...base, stop: 99_200 }, DEFAULT_GUARDS).join()).toContain("noise-sized"));
  test("a long limit above the mid fills at once: refused", () => expect(entryReasons({ ...base, entry: 100_500, stop: 99_000 }, DEFAULT_GUARDS).join()).toContain("through the mid"));
  test("a limit too far from the mid is refused", () => expect(entryReasons({ ...base, entry: 90_000, stop: 89_000 }, DEFAULT_GUARDS).join()).toContain("too far"));
  test("entries per day and the loss cooldown", () => {
    expect(entryReasons({ ...base, entriesToday: 3 }, DEFAULT_GUARDS).join()).toContain("entries proposed today");
    expect(entryReasons({ ...base, lastLossAt: NOW - 30 * 60_000 }, DEFAULT_GUARDS).join()).toContain("cooldown");
    expect(entryReasons({ ...base, lastLossAt: NOW - 5 * 3_600_000 }, DEFAULT_GUARDS)).toEqual([]);
  });
  test("no ATR: refused rather than guessed", () => expect(entryReasons({ ...base, atr1h: null }, DEFAULT_GUARDS).join()).toContain("no 1h ATR"));
});

describe("ticket ids", () => {
  test("short, typeable, deterministic, and unique among those taken", () => {
    const a = ticketId("seed", new Set());
    expect(a).toMatch(/^T[2-9A-HJ-NP-Z]{3}$/);
    expect(ticketId("seed", new Set())).toBe(a);
    expect(ticketId("seed", new Set([a]))).not.toBe(a);
  });
});

describe("proposeOpen", () => {
  test("one proposal becomes a sized ticket per enabled account, and uses one entry slot", async () => {
    const f = fixture();
    const out = await proposeOpen(f.ctx, LONG);
    expect(f.sent.map((t) => t.accountId)).toEqual(["bo-10k", "bo-25k"]);
    const [small, big] = f.sent;
    expect(small!.riskUsd!).toBeLessThanOrEqual(50.01);
    expect(big!.riskUsd!).toBeGreaterThan(small!.riskUsd!);
    expect(small!.leverage).toBe(10); // Breakout's fixed BTC leverage
    expect(small!.id).not.toBe(big!.id);
    expect(Date.parse(small!.expiresAt) - NOW).toBe(DEFAULT_GUARDS.limitTtlMin * 60_000);
    expect(f.entriesUsed()).toBe(1);
    expect(out).toContain("bo-10k: sent");
    expect(f.lines[0]).toStartWith("PROPOSE long BTC");
  });

  test("hedge ban: a short is refused on every account while one holds a long", async () => {
    const accounts = [acct("bo-10k", 10_000), acct("bo-25k", 25_000)];
    const held = state(accounts[0]!, { positions: [{ id: "P-1", accountId: "bo-10k", coin: "BTC", side: "long", qty: 0.01, entry: 99_000, stop: 97_000, target: 105_000, openedAt: "" }] });
    const f = fixture({ accounts, states: [held, state(accounts[1]!)] });
    const out = await proposeOpen(f.ctx, { ...LONG, side: "short", entry: 100_500, stop: 101_500, targets: [97_500] });
    expect(f.sent).toEqual([]);
    expect(out).toContain("hedge ban");
    expect(f.entriesUsed()).toBe(0); // released: nothing went out
  });

  test("the same idea again while its ticket is unconfirmed is skipped, not doubled", async () => {
    const f = fixture();
    await proposeOpen(f.ctx, LONG);
    const out = await proposeOpen(f.ctx, LONG);
    expect(f.sent.length).toBe(2);
    expect(out).toContain("still unconfirmed");
  });

  test("market orders size at the mid; disabled accounts are left out", async () => {
    const f = fixture({ accounts: [acct("bo-10k", 10_000), acct("off", 25_000, false)] });
    await proposeOpen(f.ctx, { ...LONG, orderType: "market", entry: undefined, stop: 99_000, targets: [103_000] });
    expect(f.sent.length).toBe(1);
    expect(f.sent[0]!.intent).toMatchObject({ kind: "open", entry: 100_000, orderType: "market" });
    expect(Date.parse(f.sent[0]!.expiresAt) - NOW).toBe(DEFAULT_GUARDS.marketTtlMin * 60_000);
  });

  test("guard refusals never reach a broker", async () => {
    const f = fixture();
    expect(await proposeOpen(f.ctx, { ...LONG, stop: 99_200 })).toStartWith("REFUSED");
    expect(await proposeOpen(f.ctx, { ...LONG, coin: "NOPE" })).toStartWith("REFUSED: no price");
    expect(f.sent).toEqual([]);
  });
});

describe("event blackout at sizing", () => {
  const cpi: CalEvent = { id: "cpi-test", name: "US CPI", kind: "cpi", t: NOW + 10 * 60_000, impact: "high", source: "macro" };
  const blackoutAcct = (id: string, size: number) => parseAccount({ id, label: id, platform: "breakout", broker: "manual", plan: "pro", size, stage: "eval", enabled: true, policy: { ...policy, eventBlackout: true } });

  test("a high-impact print 10 minutes out refuses a new entry on an account with eventBlackout", async () => {
    const accounts = [blackoutAcct("bo-10k", 10_000), acct("free-25k", 25_000)];
    const f = fixture({ accounts });
    f.ctx.events = async () => [cpi];
    const out = await proposeOpen(f.ctx, LONG);
    expect(out).toContain("bo-10k: not sent: event blackout");
    expect(out).toContain("event blackout");
    // the account without the policy still gets its ticket, with the window as a warning
    expect(f.sent.map((t) => t.accountId)).toEqual(["free-25k"]);
  });

  test("no calendar, or one that fails, never blocks", async () => {
    const f = fixture({ accounts: [blackoutAcct("bo-10k", 10_000)] });
    f.ctx.events = async () => { throw new Error("offline"); };
    await proposeOpen(f.ctx, LONG);
    expect(f.sent.length).toBe(1);
  });

  test("after the blackout the ticket goes out", async () => {
    const f = fixture({ accounts: [blackoutAcct("bo-10k", 10_000)] });
    f.ctx.events = async () => [{ ...cpi, t: NOW - 60 * 60_000 }];
    await proposeOpen(f.ctx, LONG);
    expect(f.sent.length).toBe(1);
  });

  test("the prompt block names the blackout", async () => {
    const f = fixture();
    f.ctx.events = async () => [cpi];
    expect(await windowsText(f.ctx, null)).toContain("US CPI");
  });
});

describe("manage", () => {
  const withPos = () => {
    const a = acct("bo-10k", 10_000);
    return fixture({ accounts: [a], states: [state(a, { positions: [{ id: "P-T1", accountId: "bo-10k", coin: "BTC", side: "long", qty: 0.04, entry: 99_000, stop: 98_000, target: 103_000, openedAt: "" }] })] });
  };
  test("a stop only tightens", async () => {
    const f = withPos();
    expect(await manage(f.ctx, { kind: "move_stop", positionId: "P-T1", stop: 97_000, reason: "give room" })).toContain("never loosen");
    expect(await manage(f.ctx, { kind: "move_stop", positionId: "P-T1", stop: 99_000, reason: "breakeven" })).toContain("sent");
    expect(f.sent[0]!.intent).toMatchObject({ kind: "move_stop", stop: 99_000 });
  });
  test("unknown position or ticket is refused", async () => {
    const f = withPos();
    expect(await manage(f.ctx, { kind: "close", positionId: "P-X", reason: "x" })).toStartWith("REFUSED");
    expect(await manage(f.ctx, { kind: "cancel", ticketId: "T999", reason: "x" })).toStartWith("REFUSED");
  });
});

describe("tool plumbing", () => {
  test("every tool has an object JSON Schema", () => {
    const t = apiTools(makeTools(fixture().ctx));
    expect(t.map((x) => x.name)).toEqual(["get_accounts_state", "get_candles", "get_radar", "propose_order", "set_breakeven", "move_stop", "reduce", "close", "cancel_ticket", "update_thesis", "write_journal"]);
    for (const x of t) expect(x.input_schema.type).toBe("object");
  });
  test("bad input and refusals come back as errors the model can read", async () => {
    const tools = makeTools(fixture().ctx);
    expect(await runTool(tools, "propose_order", { coin: "BTC" })).toMatchObject({ isError: true });
    expect((await runTool(tools, "nope", {})).content).toContain("unknown tool");
    const r = await runTool(tools, "propose_order", { coin: "btc", side: "long", order_type: "limit", entry: 99_500, stop: 99_400, targets: [102_000], reason: "tight" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("noise-sized");
  });
  test("get_accounts_state shows room and the funding path", async () => {
    const r = await runTool(makeTools(fixture().ctx), "get_accounts_state", {});
    expect(r.content).toContain("bo-10k: balance $10,000");
    expect(r.content).toContain("Funding path");
  });
});
