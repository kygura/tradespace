// A desk with one Propr account and fake market, for test/mandate.test.ts.
import type { BrokerResult } from "../../src/desk/broker.ts";
import type { LedgerState } from "../../src/desk/ledger.ts";
import { parseAccount } from "../../src/desk/rules.ts";
import { DEFAULT_GUARDS, type DeskCtx, type Radar } from "../../src/desk/tools.ts";
import type { DeskAccount } from "../../src/desk/types.ts";
import type { Bar } from "../../src/types.ts";
import { MemoryKv } from "../../src/journal/store.ts";
import { rulesCfg, rulesDecider } from "../../src/desk/decider.ts";
import { inboxCfg, type InboxDeps, type Wake } from "../../src/desk/inbox-run.ts";
import { flowAt } from "./flow.ts";
import { testEngine } from "./desk-engine.ts";

export const T0 = Date.UTC(2026, 11, 7, 3);
const NOW = T0;
const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
const acct = (id: string, size: number): DeskAccount => parseAccount({ id, label: id, platform: "propr", broker: "manual", plan: "pro", size, stage: "eval", enabled: true, policy });
const state = (a: DeskAccount): LedgerState => ({ accountId: a.id, balance: a.size, equity: a.size, dayStartBalance: a.size, highWater: a.size, positions: [], pending: [], updatedAt: "", dayStartMs: 0, daysTraded: [], closed: [], history: [] });
const bars = (c: number, tr: number): Bar[] => Array.from({ length: 48 }, (_, i) => ({ t: NOW - (48 - i) * 3_600_000, o: c, h: c + tr / 2, l: c - tr / 2, c, v: 1 }));

export function deskFixture(o: { mid?: number; live?: number } = {}) {
  const accounts = [acct("propr-10k", 10_000)];
  const states = accounts.map(state);
  const kv = new MemoryKv();
  // The desk's one engine over the same store the inbox keeps its modes in: an account is dry until setMode says more.
  const { engine, sent } = testEngine({ accounts, states, kv, mode: null, now: () => NOW });
  const radar: Radar = { at: NOW, universe: ["BTC"], ideas: [], features: { BTC: { atr1h: 500 } as never }, signals: [] };
  let calls = 0;
  const ctx: DeskCtx = {
    accounts,
    engine,
    book: { states: () => states, has: (id, t) => states.some((s) => s.accountId === id && s.pending.some((x) => x.id === t)), record: (t) => states.find((s) => s.accountId === t.accountId)!.pending.push(t) },
    broker: () => ({ kind: "manual", send: async (): Promise<BrokerResult> => ({ status: "sent", detail: "unused" }) }),
    // the first mids() call is the loop's own read; later ones are the live re-check
    market: { mids: async () => ({ BTC: calls++ === 0 ? (o.mid ?? 99_450) : (o.live ?? o.mid ?? 99_450) }), candles: async () => bars(99_500, 500), radar: async () => radar },
    guards: DEFAULT_GUARDS,
    journal: () => {},
    thesisFile: "/tmp/desk-inbox-test/THESIS.md",
    now: () => NOW,
  };
  const wakes: Wake[] = [];
  const deps: InboxDeps = {
    kv, ctx, cfg: inboxCfg({}), decider: rulesDecider(rulesCfg({})),
    wake: async (w) => (wakes.push(w), true),
    forced: async (c) => flowAt(c, NOW),
  };
  return { deps, kv, sent, wakes, mids: { BTC: o.mid ?? 99_450 } };
}

