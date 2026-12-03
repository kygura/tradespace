// The desk process: wiring (accounts, ledger, brokers, alerts, market data, spend) and the forever loop. Between ticks
// it polls prices every DESK_POLL_SECONDS, runs the code-side upkeep (expired tickets, stops and targets crossed, room
// near a limit, Propr balances) and waits for a wake trigger (loop.ts). Run exactly one per state dir: two loops send
// every ticket twice.
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv } from "../journal/store.ts";
import { loadNarratives } from "../narratives-load.ts";
import { emptyState, scan, type State } from "../scan.ts";
import { hlCandles, hlMids } from "../sources/hyperliquid.ts";
import { hlDex, parseAssets } from "../watch/assets.ts";
import { listSignals } from "../watch/queue.ts";
import type { MessagesStream } from "../research/claude.ts";
import { sendAll, sinksFromEnv } from "./alerts.ts";
import { brokerFactory } from "./broker.ts";
import { expireTickets, loadAll, loadState, markToMarket, recordTicket, setBalance, type LedgerCtx } from "./ledger.ts";
import { bookKey, createSpend, loopConfig, tick, upkeepAlerts, wakeTriggers, type LoopConfig, type Snap, type Spend, type Trigger } from "./loop.ts";
import { loadDeskConfig } from "./rules.ts";
import type { DeskCtx, Interval, Market, Radar, RadarSignal } from "./tools.ts";
import type { AlertSink, DeskAccount } from "./types.ts";

type Env = Record<string, string | undefined>;
const IV_HOURS: Record<Interval, number> = { "15m": 0.25, "1h": 1, "4h": 4, "1d": 24 };

/** Crypto coins on Hyperliquid's main perps from radar/assets.json (equities and HIP-3 markets are not traded here). */
export function deskCoins(path = "radar/assets.json"): string[] {
  try {
    return parseAssets(readFileSync(path, "utf8")).file.assets.filter((a) => a.class === "crypto" && !hlDex(a.hl)).map((a) => a.hl);
  } catch {
    return ["BTC", "ETH", "SOL", "HYPE"];
  }
}

/** Hyperliquid prices and candles, and the radar: the repo's own scan every scanMin (ideas, features, regime) plus the
 * watch's signal queue when the desk's store (Upstash) is configured. */
export function liveMarket(env: Env, cfg: Pick<LoopConfig, "scanMin">, coins: string[], now: () => number = Date.now): Market {
  let cached: Radar | null = null;
  let state: State = emptyState();
  const kv = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL ? kvFromEnv(env) : null;
  const signals = async (): Promise<RadarSignal[]> => {
    if (!kv) return [];
    const r = await listSignals(kv, { limit: 30, brief: true }).catch(() => null);
    return (r?.items ?? []).filter((x) => !coins.length || !x.coin || coins.includes(x.coin)).map((x) => ({ id: x.id, ts: x.ts, coin: x.coin, kind: x.kind, severity: x.severity, text: x.text }));
  };
  return {
    mids: () => hlMids(),
    candles: async (coin, iv, bars) => (await hlCandles(coin, iv, bars * IV_HOURS[iv] + IV_HOURS[iv], undefined, now())).slice(-bars),
    async radar() {
      if (cached && now() - cached.at < cfg.scanMin * 60_000) return cached;
      const narratives = await loadNarratives(env).catch(() => undefined);
      const r = await scan({ coins, env, state, now: now(), narratives });
      state = r.state;
      cached = { at: now(), universe: r.report.universe, ideas: r.report.ideas, features: r.report.features, signals: await signals() };
      return cached;
    },
  };
}

export interface Desk {
  env: Env;
  dir: string;
  dry: boolean;
  accounts: DeskAccount[];
  cfg: LoopConfig;
  ledger: LedgerCtx;
  sinks: AlertSink[];
  spend: Spend;
  ctx: DeskCtx;
  call: MessagesStream | null;
  thesisFile: string;
  journalFile: string;
}

/** Every piece wired from the environment. `dry`: tickets are built and printed, nothing is recorded or sent. */
export function setupDesk(env: Env, o: { dry: boolean; market?: Market; call?: MessagesStream | null; now?: () => number }): Desk {
  const dir = env.DESK_STATE_DIR?.trim() || "state/desk";
  mkdirSync(dir, { recursive: true });
  const now = o.now ?? Date.now;
  const conf = loadDeskConfig(env.DESK_ACCOUNTS_PATH?.trim() || undefined);
  const accounts = conf.accounts;
  const cfg = loopConfig(env);
  const ledger: LedgerCtx = { dir, accounts, now };
  const sinks = sinksFromEnv(env);
  const journalFile = join(dir, "journal.md");
  const thesisFile = join(dir, "THESIS.md");
  const journal = (line: string) => {
    const l = `- ${new Date(now()).toISOString().slice(0, 16)}Z${o.dry ? " [dry]" : ""}: ${line.replace(/\n+/g, " ")}`;
    console.log(l);
    if (!o.dry) appendFileSync(journalFile, l + "\n");
  };
  const book = {
    states: () => loadAll(ledger),
    has: (accountId: string, id: string) => {
      const s = loadState(accountId, ledger);
      return s.pending.some((t) => t.id === id) || s.history.some((t) => t.id === id);
    },
    record: (t: Parameters<typeof recordTicket>[0]) => void recordTicket(t, ledger),
  };
  const spend = createSpend(join(dir, "spend.json"), now);
  const ctx: DeskCtx = {
    accounts,
    book,
    broker: brokerFactory({ book, sinks, dry: () => o.dry, env }),
    market: o.market ?? liveMarket(env, cfg, deskCoins(), now),
    guards: cfg.guards,
    entries: spend.entries,
    journal,
    thesisFile,
    path: { payoutSplitPct: conf.payoutSplitPct, proprEvalPrices: conf.proprEvalPrices },
    now,
  };
  const key = env.ANTHROPIC_API_KEY?.trim();
  const call = o.call !== undefined ? o.call : key ? anthropicStream(key) : null;
  return { env, dir, dry: o.dry, accounts, cfg, ledger, sinks, spend, ctx, call, thesisFile, journalFile };
}

export function anthropicStream(apiKey: string): MessagesStream {
  const client = new Anthropic({ apiKey, maxRetries: 2 });
  return (params) => client.beta.messages.stream(params).finalMessage();
}

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const tailOf = (f: string) => (n: number) => read(f).split("\n").filter(Boolean).slice(-n).join("\n");
/** What the monolith's supervisor (src/server/supervisor.ts) hands the loop: a sleep that beats and returns false once
 * the loop should stop. Standalone (`bun run desk`) it is a plain sleep that never stops. */
export interface DeskHooks {
  sleep(ms: number): Promise<boolean>;
  beat?(note?: string): void;
  ok?(note?: string): void;
  fail?(err: unknown): void;
}
const plainHooks: DeskHooks = { sleep: (ms) => new Promise((r) => setTimeout(() => r(true), ms)) };
class Stopped extends Error {}
const nap = async (h: DeskHooks, ms: number) => {
  if (!(await h.sleep(ms))) throw new Stopped("stopped");
};

/** Code-side upkeep for one poll: expire tickets, refresh Propr balances, mark manual positions to market, alert. */
async function upkeep(d: Desk, mids: Record<string, number>, alerted: Set<string>): Promise<void> {
  const now = d.ctx.now();
  const dry = d.dry;
  const expired = dry ? [] : expireTickets(now, d.ledger);
  for (const t of expired) d.ctx.journal(`ticket ${t.id} on ${t.accountId} expired unconfirmed`);
  if (!dry) {
    for (const a of d.accounts.filter((x) => x.enabled)) {
      const b = d.ctx.broker(a);
      const live = b.refresh ? await b.refresh(a).catch(() => null) : null;
      if (live) setBalance(a.id, live.balance, live.equity, d.ledger);
      else if (loadState(a.id, d.ledger).positions.length) markToMarket(a.id, mids, d.ledger);
    }
  }
  for (const x of upkeepAlerts({ accounts: d.accounts, states: d.ctx.book.states(), mids, now, expired, alerted })) {
    d.ctx.journal(`ALERT ${x.title}`);
    if (!dry) await sendAll(d.sinks, { title: x.title, body: x.body, priority: x.priority, tags: x.tags, coin: x.coin, kind: x.kind, id: x.key });
  }
}

async function snapshot(d: Desk, h: DeskHooks): Promise<Snap> {
  for (;;) {
    try {
      return { at: d.ctx.now(), mids: await d.ctx.market.mids(), book: bookKey(d.ctx.book.states()) };
    } catch (e) {
      console.error("snapshot failed, retrying:", (e as Error).message);
      h.fail?.(e);
      await nap(h, d.cfg.pollSec * 1000);
    }
  }
}

/** Poll until something wants a look. A poll that fails is retried at the next one. */
async function waitForWake(d: Desk, h: DeskHooks, last: Snap, armed: Set<string>, alerted: Set<string>): Promise<Trigger[]> {
  for (;;) {
    await nap(h, d.cfg.pollSec * 1000);
    try {
      const mids = await d.ctx.market.mids();
      await upkeep(d, mids, alerted);
      const radar = await d.ctx.market.radar().catch(() => null);
      const states = d.ctx.book.states();
      const atr = Object.fromEntries(Object.entries(radar?.features ?? {}).map(([c, f]) => [c, f.atr1h]));
      const cur: Snap = { at: d.ctx.now(), mids, book: bookKey(states) };
      const t = wakeTriggers({ cfg: d.cfg, last, cur, atr, accounts: d.accounts, states, radar, seen: d.spend.state.seen, armed, lastReviewAt: d.spend.state.lastReviewAt });
      h.beat?.();
      if (t.length) return t;
    } catch (e) {
      console.error("poll failed:", (e as Error).message);
      h.fail?.(e);
    }
  }
}

/** Liveness for hosts that pause idle servers (Ample): {"ok":true} only, no account data, plus a self-ping. */
function serveHealth(env: Env) {
  if (!env.PORT) return;
  Bun.serve({ port: Number(env.PORT), hostname: "0.0.0.0", fetch: () => Response.json({ ok: true }) });
  const self = env.PUBLIC_URL?.trim();
  if (self) setInterval(() => fetch(self, { signal: AbortSignal.timeout(10_000) }).catch(() => {}), 25_000);
}

/** The forever loop on a wired desk: tick, then poll until a wake trigger. Returns only when hooks.sleep says stop. */
export async function deskLoop(d: Desk, hooks: DeskHooks = plainHooks): Promise<void> {
  const deps = { cfg: d.cfg, ctx: d.ctx, spend: d.spend, call: d.call, thesis: () => read(d.thesisFile), journalTail: tailOf(d.journalFile), dry: d.dry };
  const armed = new Set<string>(), alerted = new Set<string>();
  let next: Trigger[] = [{ tier: "hard", kind: "startup", key: "startup", reason: "startup" }];
  try {
    for (;;) {
      try {
        const r = await tick(deps, next);
        if (r.ran !== "none" || r.dropped) console.log(`${new Date().toISOString()} tick ${r.ran}: ${r.why.slice(0, 200)}`);
        hooks.ok?.(`tick ${r.ran}: ${r.why.slice(0, 120)}`);
      } catch (e) {
        const msg = `${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`;
        console.error("tick error:", msg);
        hooks.fail?.(e);
        try { d.ctx.journal(`tick error: ${msg}`); } catch {}
      }
      next = await waitForWake(d, hooks, await snapshot(d, hooks), armed, alerted);
    }
  } catch (e) {
    if (e instanceof Stopped) return;
    throw e;
  }
}

export const deskMode = (d: Desk) => (d.call ? `LLM (decider ${d.cfg.deciderModel}, screener ${d.cfg.screenerModel}, $${d.cfg.dailyBudgetUsd}/day)` : "rules-only (no ANTHROPIC_API_KEY)");

/** `bun run desk` (forever) and `bun run desk --once` (one manual tick, dry: nothing recorded or sent). */
export async function runDesk(env: Env, once: boolean): Promise<void> {
  const dry = once || env.DESK_DRY === "1";
  const d = setupDesk(env, { dry });
  console.log(`desk: ${d.accounts.filter((a) => a.enabled).map((a) => a.id).join(", ")} | ${deskMode(d)}${dry ? " | DRY RUN" : ""} | state ${d.dir}`);
  if (once) {
    const deps = { cfg: d.cfg, ctx: d.ctx, spend: d.spend, call: d.call, thesis: () => read(d.thesisFile), journalTail: tailOf(d.journalFile), dry };
    const r = await tick(deps, [{ tier: "hard", kind: "manual", key: "manual", reason: "manual tick (--once, dry)" }]);
    console.log(`tick: ${r.ran} (${r.why}) cost $${r.costUsd.toFixed(4)}${r.text ? `\n${r.text}` : ""}`);
    return;
  }
  serveHealth(env);
  await deskLoop(d);
}
