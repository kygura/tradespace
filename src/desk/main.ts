// The desk process: wiring (accounts, ledger, brokers, alerts, market data, spend) and the forever loop. Between ticks
// it polls prices every DESK_POLL_SECONDS, runs the code-side upkeep (expired tickets, stops and targets crossed, room
// near a limit, Propr balances) and waits for a wake trigger (loop.ts). Run exactly one per state dir: two loops send
// every ticket twice.
import { mapMaxAge, readMarket } from "../market-read.ts";
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { calendar, loadEvents, type CalEvent } from "../intel/events.ts";
import { qualityConfig } from "./quality.ts";
import { createSoftGate, deskWakes, narrativeFlips, narrativeView, tuneStore, wakeTuning } from "./wakes.ts";
import { breakevenStore, runBreakevens } from "./breakeven.ts";
import { chaseConfig, chaseStore, runChases } from "./chase.ts";
import { createFlow } from "./flow.ts";
import { parseTimeframe } from "../timeframe.ts";
import { thesisLevels } from "./levels.ts";
import type { Narrative } from "../watch/narratives.ts";
import type { Kv } from "../journal/store.ts";
import { deskStore } from "./store.ts";
import { readVerdicts, VERDICT_TAKES_KEY } from "../verdicts/record.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { freshTakes, takeIntent, verdictKey } from "./verdicts.ts";
import { gateFor, manage, proposeOpen } from "./tools.ts";
import { appendSetups, type SetupEntry } from "./setups.ts";
import { loadNarratives } from "../narratives-load.ts";
import { loadCharts } from "../charts/load.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import { emptyState, scan, type State } from "../scan.ts";
import { hlCandles, hlMids } from "../sources/hyperliquid.ts";
import { hlDex, parseAssets } from "../watch/assets.ts";
import { listSignals, QUEUE_KEY } from "../watch/queue.ts";
import type { MessagesStream } from "../research/claude.ts";
import { sendAll, sinksFromEnv } from "./alerts.ts";
import { brokerFactory } from "./broker.ts";
import { manualBroker } from "./broker-manual.ts";
import { deskEngine } from "./engine.ts";
import { expireTickets, loadAll, loadState, markToMarket, noteFirmUnread, recordTicket, setBalance, type LedgerCtx } from "./ledger.ts";
import { deciderFromEnv } from "./decider.ts";
import { hlPerp, hlRange, forcedFromKv, inboxCfg, queueInboxWake, runInbox, type InboxDeps } from "./inbox-run.ts";
import { createSpend, gateTriggers, heldCoins, loopConfig, tick, upkeepAlerts, wakeTriggers, type DeskWake, type LoopConfig, type Snap, type Spend, type Trigger, type UpkeepAlert } from "./loop.ts";
import { loadDeskConfig, type DeskConfig } from "./rules.ts";
import { earlyKeys, readResearch, researchDocs, researchRules, researchText } from "./research.ts";
import { dueKeys, frameCadence, framesText, readFrames, readSources, sourcesText } from "./frames.ts";
import { latestReport, newerSource, reportEarlyKey, reportView, REPORTS_DIR, type ReportCache } from "./reports.ts";
import { chainEveryMin, chainText, readChain, type ChainDoc } from "../chain/index.ts";
import { discoverPropr, mergePropr, proprReader, type ProprReader } from "./propr-accounts.ts";
import { writeRoster } from "./roster.ts";
import type { DeskCtx, Market, Radar, RadarSignal } from "./tools.ts";
import type { AlertSink, DeskAccount } from "./types.ts";
import { scrub } from "../exec/propr.ts";
import { crowdGate, FORCED_MAX_AGE_DEFAULT_MIN } from "../gates.ts";
import { TF_HOURS, tfEnv } from "../timeframe.ts";
import { hlHourly, type Candles } from "../verdicts/read.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import { createCexFeedReader } from "../watch/cexfeed.ts";
import { readHistory } from "../chain/history.ts";
import { resultLine, runCases } from "./cases.ts";
import { buildCatalog } from "./conjecture.ts";
import { positionOps, runConjectures, type ConjectureDeps } from "./conjecture-run.ts";
import { CATALOG_HOURS } from "./conjecture-store.ts";
import { tradeClient } from "../exec/client.ts";
import type { GuardClient } from "../guard/propr-guard.ts";
import { positionAlerts, positionWatch, proprPositionsReader, watchedPositions, type PositionWatch } from "./position-alerts.ts";
import { liveTradingEnabled } from "../orders/state.ts";
import { sweepExpired } from "../engine/expiry.ts";

type Env = Record<string, string | undefined>;

/** Crypto coins on Hyperliquid's main perps from radar/assets.json (equities and HIP-3 markets are not traded here). */
export function deskCoins(path = "radar/assets.json"): string[] {
  try {
    return parseAssets(readFileSync(path, "utf8")).file.assets.filter((a) => a.class === "crypto" && !hlDex(a.hl)).map((a) => a.hl);
  } catch {
    return ["BTC", "ETH", "SOL", "HYPE"];
  }
}

/** Hyperliquid prices and candles, and the radar: the repo's own scan every scanMin (ideas, features, regime) plus the
 * watch's signal queue from the desk's store: `store` when given (the server's kv, null for none), else the env's
 * configured store (src/desk/store.ts). */
export function liveMarket(env: Env, cfg: Pick<LoopConfig, "scanMin">, coins: string[], now: () => number = Date.now, store?: Kv | null): Market {
  let cached: Radar | null = null;
  let state: State = emptyState();
  const kv = store !== undefined ? store : deskStore(env);
  // Binance and Bybit refuse Ample's US address: the scan reads the Fly feed for the coins perps-relay does not serve,
  // cached between scans (src/watch/cexfeed.ts createCexFeedReader).
  const cexFeed = kv || env.RADAR_CEX_FEED_URL ? createCexFeedReader(kv ?? null, env) : null;
  // The queue is read again only when its version moved since the last read (one small command otherwise).
  let seen: { version: number; list: RadarSignal[] } | null = null;
  const signals = async (): Promise<RadarSignal[]> => {
    if (!kv) return [];
    const version = await kv.version(QUEUE_KEY).catch(() => -1);
    if (seen && version >= 0 && version === seen.version) return seen.list;
    const r = await listSignals(kv, { limit: 30, brief: true }).catch(() => null);
    if (!r) return seen?.list ?? [];
    const list = r.items.filter((x) => !coins.length || !x.coin || coins.includes(x.coin)).map((x) => ({ id: x.id, ts: x.ts, coin: x.coin, kind: x.kind, severity: x.severity, text: x.text }));
    if (version >= 0) seen = { version, list };
    return list;
  };
  return {
    mids: () => hlMids(),
    sizeDecimals: (coin) => cached?.sizeDecimals?.[coin],
    candles: async (coin, iv, bars) => (await hlCandles(coin, iv, bars * TF_HOURS[iv] + TF_HOURS[iv], undefined, now())).slice(-bars),
    async radar() {
      if (cached && now() - cached.at < cfg.scanMin * 60_000) return cached;
      const narratives = await loadNarratives(env).catch(() => undefined);
      const { charts } = await loadCharts(env);
      const r = await scan({ config: { ...DEFAULT_CONFIG, charts }, coins, env, state, now: now(), narratives, ...(cexFeed ? { cexFeed } : {}) });
      state = r.state;
      cached = { at: now(), universe: r.report.universe, ideas: r.report.ideas, features: r.report.features, ...(r.report.sizeDecimals ? { sizeDecimals: r.report.sizeDecimals } : {}), signals: await signals(), ...(r.report.dayVol ? { dayVol: r.report.dayVol } : {}), ...(r.report.tape ? { tape: r.report.tape.lines } : {}) };
      return cached;
    },
  };
}

export interface Desk {
  env: Env;
  dir: string;
  /** No order leaves the desk: no ledger ticket, no phone push, no firm call. Setups still go to the log. */
  dry: boolean;
  /** `--once`: nothing is written anywhere (no log, no journal file, no queue, nothing marked seen). */
  inspect: boolean;
  accounts: DeskAccount[];
  cfg: LoopConfig;
  ledger: LedgerCtx;
  sinks: AlertSink[];
  spend: Spend;
  ctx: DeskCtx;
  call: MessagesStream | null;
  thesisFile: string;
  journalFile: string;
  /** The desk's store (the server's kv, or the env's configured one): the signal queue its routine wakes go on, and
   * the routine's verdicts. Null only when there is no store at all. */
  kv: Kv | null;
  /** radar/desk-accounts.json's "propr" block: whether Propr accounts come from its API, and their policy. */
  propr: DeskConfig["propr"];
  /** Alerts on open positions (no stop, near the stop) and the memory of every upkeep alert sent (position-alerts.ts). */
  alerts: PositionWatch;
}

/** Every piece wired from the environment. `dry`: tickets are built and logged to the setups log, nothing is recorded
 * in the ledger, pushed or sent. `inspect` (`--once`): dry, and nothing is written at all. */
export function setupDesk(env: Env, o: { dry: boolean; inspect?: boolean; market?: Market; call?: MessagesStream | null; kv?: Kv | null; now?: () => number }): Desk {
  const inspect = !!o.inspect;
  const dir = env.DESK_STATE_DIR?.trim() || "state/desk";
  mkdirSync(dir, { recursive: true });
  const now = o.now ?? Date.now;
  const conf = loadDeskConfig(env.DESK_ACCOUNTS_PATH?.trim() || undefined);
  const accounts = conf.accounts;
  const cfg = loopConfig(env);
  // The desk's store: the one handed in (the server's kv, whatever its kind; null for none), else the env's configured
  // store. The signal queue sink, the routine's wakes, the setups log and the ledger's desk:state:<id> copy all use it.
  const kv = o.kv !== undefined ? o.kv : deskStore(env);
  const ledger: LedgerCtx = { dir, accounts, now, mirror: inspect ? null : kv };
  const sinks = sinksFromEnv(env, kv);
  const journalFile = join(dir, "journal.md");
  const thesisFile = join(dir, "THESIS.md");
  const journal = (line: string) => {
    const l = `- ${new Date(now()).toISOString().slice(0, 16)}Z${o.dry || inspect ? " [dry]" : ""}: ${line.replace(/\n+/g, " ")}`;
    console.log(l);
    if (!inspect) appendFileSync(journalFile, l + "\n");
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
  // A hand-listed account's ticket from the engine: recorded in the ledger, then the phone (the manual broker).
  const byHand = manualBroker({ book, sinks, dry: () => o.dry || inspect });
  const ctx: DeskCtx = {
    accounts,
    book,
    broker: brokerFactory({ book, sinks, dry: () => o.dry || inspect, env, kv }),
    engine: deskEngine({ env, kv, accounts: () => accounts, now, manual: (t, a) => byHand.send(t, a, loadState(a.id, ledger)) }),
    market: o.market ?? liveMarket(env, cfg, deskCoins(), now, kv),
    guards: cfg.guards,
    journal,
    thesisFile,
    path: { payoutSplitPct: conf.payoutSplitPct, proprEvalPrices: conf.proprEvalPrices },
    now,
    events: cachedEvents(env, now),
    quality: qualityConfig(env),
    thesisDocs: () => [read(thesisFile)],
    journalTail: () => tailOf(journalFile)(40),
    narratives: cached(() => loadNarratives(env).then((r) => r.list), [] as Narrative[], now),
    breakevens: breakevenStore(inspect ? null : join(dir, "breakevens.json")),
    breakevenR: breakevenR(env),
    chases: chaseStore(inspect ? null : join(dir, "chases.json")),
    chaseCfg: chaseConfig(env, parseTimeframe),
    dry: o.dry || inspect,
    around: (coin, mark) => readMarket(kv, coin, mark, now(), mapMaxAge(env)),
    ...(o.market ? {} : { flow: createFlow(undefined, now) }),
    ...(kv && !inspect ? { setups: (items: SetupEntry[]) => appendSetups(kv, items) } : {}),
  };
  // The API is called only on an explicit DESK_DECIDER=api: a key left in the environment spends nothing.
  const key = cfg.decider === "api" ? env.ANTHROPIC_API_KEY?.trim() : undefined;
  const call = o.call !== undefined ? o.call : key ? anthropicStream(key) : null;
  const alerts = positionWatch(env, inspect ? null : join(dir, "alerts.json"), now, proprPositionsReader(env, fetch, kv));
  return { env, dir, dry: o.dry || inspect, inspect, accounts, cfg, ledger, sinks, spend, ctx, call, thesisFile, journalFile, kv, propr: conf.propr, alerts };
}

/** The event calendar for the entry gate and the prompt, read at most every 30 minutes (a failed read keeps the last
 * good list; macro FOMC/CPI/NFP always come from the built-in table, so the blackout never depends on the network). */
export function cachedEvents(env: Env, now: () => number = Date.now, load: typeof loadEvents = loadEvents): () => Promise<CalEvent[]> {
  let at = 0;
  let list: CalEvent[] = calendar();
  let inflight: Promise<CalEvent[]> | null = null;
  return () => {
    if (now() - at < 30 * 60_000) return Promise.resolve(list);
    if (inflight) return inflight;
    inflight = load(env).then((r) => { list = r.events; at = now(); return list; }).catch(() => { at = now(); return list; }).finally(() => { inflight = null; });
    return inflight;
  };
}

/** A value refreshed at most every 30 minutes; a failed load keeps the last one. */
export function cached<T>(load: () => Promise<T>, initial: T, now: () => number = Date.now, everyMs = 30 * 60_000): () => Promise<T> {
  let at = -Infinity, v = initial;
  let inflight: Promise<T> | null = null;
  return () => {
    if (now() - at < everyMs) return Promise.resolve(v);
    return (inflight ??= load().then((x) => (v = x)).catch(() => v).finally(() => { at = now(); inflight = null; }));
  };
}

/** Read the Propr accounts from its API (GETs only) into the desk's account list. Without PROPR_API_KEY, or with the
 * "propr" block off, nothing changes. A failed read keeps the accounts already known. */
export async function syncPropr(d: Pick<Desk, "env" | "accounts" | "propr" | "ctx"> & Partial<Pick<Desk, "kv" | "alerts">>, reader: ProprReader | null = proprReader(d.env, fetch, d.kv)): Promise<string[]> {
  // No key: expected (dry mode, Breakout only). The startup line says so once; the journal keeps what the desk did.
  if (!d.propr.fromApi || !reader) return [];
  // The hourly re-read journals only what changed: the same note every hour is noise.
  const say = (lines: string[]) => {
    const k = lines.join("\n");
    if (k === proprNoted.get(d)) return;
    proprNoted.set(d, k);
    for (const l of lines) d.ctx.journal(l);
  };
  try {
    const r = await discoverPropr(reader, { env: d.env, policy: d.propr.policy, own: d.propr.own, now: d.ctx.now(), kv: d.kv });
    const m = mergePropr(d.accounts, r.accounts);
    if (d.alerts) d.alerts.only = r.exitOnly;
    const lines = [...r.notes];
    if (m.added.length) lines.push(`Propr accounts added from the API: ${m.added.join(", ")}`);
    if (m.dropped.length) lines.push(`Propr accounts no longer listed by the API, disabled: ${m.dropped.join(", ")}`);
    if (!r.accounts.length) lines.push("Propr accounts: the API lists no active challenge or funded account");
    say(lines);
    return r.accounts.map((a) => a.id);
  } catch (e) {
    say([`Propr accounts: read failed, keeping the known ones (${String((e as Error).message).slice(0, 200)})`]);
    return [];
  }
}
const proprNoted = new WeakMap<object, string>();

/** The Propr read, then the live account list (active only) to the store for the watch's `profiles`
 * (src/desk/roster.ts). Not written by a one-off inspect tick. */
export async function syncAccounts(d: Pick<Desk, "env" | "accounts" | "propr" | "ctx" | "kv" | "inspect"> & Partial<Pick<Desk, "alerts">>, reader?: ProprReader | null): Promise<void> {
  await syncPropr(d, reader === undefined ? proprReader(d.env, fetch, d.kv) : reader);
  if (d.kv && !d.inspect) await writeRoster(d.kv, d.accounts, d.ctx.now()).catch((e) => d.ctx.journal(`account roster not saved (${String((e as Error).message).slice(0, 200)})`));
}

/** The shared HTF / LTF documents (frames.ts) and each asset's research (research.ts) as last read: the text every wake's snapshot carries, what the level reader reads, and what may wake the routine. */
export interface FramesCache { text: string; due: Array<{ key: string; reason: string }>; /** Each asset's research, LTF first. */ docs?: string[]; /** The Glassnode report files (reports.ts). */ reports?: ReportCache; /** The on-chain document (src/chain), re-read at most every CHAIN_READ_EVERY_MS. */ chain?: { doc: ChainDoc | null; readAt: number } }

/** desk:chain changes every CHAIN_EVERY (4h): a 15m re-read is plenty. */
export const CHAIN_READ_EVERY_MS = 15 * 60_000;

/** Routine mode: re-read them from the store. A failed read keeps the last copy. */
export async function refreshFrames(d: Pick<Desk, "kv" | "env" | "cfg" | "ctx">, c: FramesCache): Promise<void> {
  if (!d.kv || d.cfg.decider !== "routine") return;
  const cadence = frameCadence(d.env);
  const now = d.ctx.now();
  const [v, own] = await Promise.all([readFrames(d.kv, cadence, now), readResearch(d.kv)]).catch(() => [null, null] as const);
  if (!v || !own) return;
  const rules = researchRules(d.env);
  // The Glassnode report: the newer of the stored block (PUT /api/v1/frames/glassnode) and the repo's report files.
  c.reports ??= { latest: null, checkedAt: 0 };
  const file = await latestReport(d.env, d.env.GLASSNODE_REPORTS_DIR?.trim() || REPORTS_DIR, now, c.reports).catch(() => null);
  const stored = (await readSources(d.kv, now).catch(() => null))?.[0];
  const src = newerSource(stored, reportView(file, now));
  const fileErr = file?.error ? `\nglassnode report ${file.name} skipped: ${file.error}` : "";
  if (!c.chain || now - c.chain.readAt >= CHAIN_READ_EVERY_MS) c.chain = { doc: await readChain(d.kv).catch(() => c.chain?.doc ?? null), readAt: now };
  c.text = `${researchText(own, rules, now)}\n${framesText(v)}\n${sourcesText([src])}${fileErr}\n${chainText(c.chain.doc, now, chainEveryMin(d.env), src.doc)}`;
  c.docs = researchDocs(own, rules, now);
  c.due = [...dueKeys(v, cadence, now), ...earlyKeys(own)];
  const early = reportEarlyKey(src, v.find((x) => x.frame === "htf")?.doc?.at ?? null);
  if (early && !c.due.some((x) => x.key.startsWith("thesis:htf:"))) c.due.push(early);
}

/** Routine mode: one `desk_wake` item on the signal queue. The watch sees it and wakes the routine. */
export function queueWake(kv: Kv | null, now: () => number = Date.now) {
  return async (w: DeskWake): Promise<boolean> => {
    if (!kv) return false;
    const at = new Date(now()).toISOString();
    try {
      await appendItems(kv, [deskItem({ id: w.id, kind: "desk_wake", severity: w.severity, coin: "", at, text: w.text, detail: w.detail, keep: w.keep })], at);
      return true;
    } catch (e) {
      console.error("desk wake not queued:", (e as Error).message);
      return false;
    }
  };
}

/** Routine mode: each fresh take verdict goes through proposeOpen as a dry record (the desk's checks, then the engine sizes it per
 * account): a take on a signal opens nothing, only a conjecture or one of the owner's setups can (mayOpen in tools.ts). One
 * handled take is marked seen, so a restart never tickets it twice. */
export async function ticketTakes(d: Pick<Desk, "kv" | "cfg" | "ctx" | "spend" | "inspect"> & { env?: Record<string, string | undefined> }): Promise<string[]> {
  if (!d.kv || d.cfg.decider !== "routine") return [];
  const doc = await readVerdicts(d.kv);
  const { take, skipped } = freshTakes(doc.items, d.spend.state.seen, d.ctx.now());
  const out: string[] = skipped.map((x) => `take ${x.id} not ticketed: ${x.why}`);
  if (!d.inspect && skipped.length) d.spend.markSeen(skipped.map((x) => verdictKey(x)));
  if (take.length) {
    const mids = await d.ctx.market.mids();
    // The crowd gate again at ticket time, on the map as it stands now (src/gates.ts).
    const map = await readForcedMap(d.kv).catch(() => null);
    const maxAge = tfEnv(d.env ?? {}, ["FORCED_MAX_AGE"], FORCED_MAX_AGE_DEFAULT_MIN, 15, 1440);
    for (const v of take) {
      const g = crowdGate(v.coin, v.side, map?.coins[v.coin], d.ctx.now(), maxAge, v.crowdClaim);
      if (!g.ok) {
        out.push(`take ${v.id} not ticketed: code: ${g.reason}`);
        if (!d.inspect) d.spend.markSeen([verdictKey(v)]);
        continue;
      }
      const oin = takeIntent(v, mids[v.coin]);
      const r = await proposeOpen(d.ctx, oin);
      out.push(`routine take ${v.coin} ${v.side} (${v.id}): ${r}`);
      if (!d.inspect) d.spend.markSeen([verdictKey(v)]);
    }
  }
  for (const line of out) d.ctx.journal(line);
  return out;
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

/** Code-side upkeep for one poll: expire tickets, refresh Propr balances, mark manual positions to market, alert. In dry
 * mode the alerts about open positions and the account's room still go out (the owner placed those positions; an alert
 * is not an order); those about the desk's own tickets stay in the journal. `--once` (inspect) reads and sends nothing. */
export async function upkeep(d: Desk, mids: Record<string, number>): Promise<void> {
  if (d.inspect) return;
  const now = d.ctx.now();
  const dry = d.dry;
  const mem = d.alerts.mem;
  // Expiring tickets only tidies the desk's own ledger (tickets left from before dry mode), so dry mode does it too.
  const expired = expireTickets(now, d.ledger);
  for (const t of expired) d.ctx.journal(`ticket ${t.id} on ${t.accountId} expired unconfirmed`);
  // Reading balances changes nothing at the firm, so it runs in dry mode too.
  for (const a of d.accounts.filter((x) => x.enabled)) {
    const b = d.ctx.broker(a);
    let why = "no key, or its answer had no balance";
    const live = b.refresh ? await b.refresh(a).catch((e) => ((why = scrub(e instanceof Error ? e.message : String(e))), null)) : null;
    if (b.refresh && !live) noteFirmUnread(a.id, why, d.ledger);
    if (live) setBalance(a.id, live.balance, live.equity, d.ledger, live.dayStartBalance, live.firm);
    else if (!loadState(a.id, d.ledger).firm && loadState(a.id, d.ledger).positions.length) markToMarket(a.id, mids, d.ledger);
  }
  const states = d.ctx.book.states();
  const send = async (x: UpkeepAlert) => {
    const muted = dry && x.scope === "ticket";
    d.ctx.journal(`ALERT ${x.title}${muted ? " (dry: not sent)" : ""}`);
    if (!muted) await sendAll(d.sinks, { title: x.title, body: x.body, priority: x.priority, tags: x.tags, coin: x.coin, kind: x.kind, id: x.key });
  };
  for (const x of upkeepAlerts({ accounts: d.accounts, states, mids, now, expired, alerted: mem.once })) await send(x);
  // No stop, near the stop: Propr's own positions where the desk reads them, the ledger's for the rest.
  const w = await watchedPositions(d.alerts, d.accounts, states, now);
  for (const n of w.notes) console.error(`position alerts: ${n}`);
  for (const x of positionAlerts(w.positions, mids)) if (mem.claim(x.key, d.alerts.cooldownMs)) await send(x);
}

async function snapshot(d: Desk, h: DeskHooks): Promise<Snap> {
  for (;;) {
    try {
      return { at: d.ctx.now(), mids: await d.ctx.market.mids(), states: d.ctx.book.states() };
    } catch (e) {
      console.error("snapshot failed, retrying:", (e as Error).message);
      h.fail?.(e);
      await nap(h, d.cfg.pollSec * 1000);
    }
  }
}

/** How often the trade record is brought up to date (a timeframe, DESK_CASES_EVERY). */
const CASES_EVERY = "1h";
let casesReadAt = -Infinity;
const casesEveryMs = (env: Env) => tfEnv(env, ["DESK_CASES_EVERY"], parseTimeframe(CASES_EVERY)!, parseTimeframe("15m")!, parseTimeframe("1d")!) * 60_000;
/** One pass over the trade record (cases.ts). A line when an idea ended; null otherwise. */
export async function recordCases(d: Pick<Desk, "kv" | "ctx">, candles: Candles = hlHourly()): Promise<string | null> {
  if (!d.kv) return null;
  const r = await runCases({ kv: d.kv, now: d.ctx.now(), candles, accounts: d.ctx.accounts });
  if (r.due) await queueInboxWake(d.kv, d.ctx.now)({ id: `checker-score-${r.due.finished}`, severity: "high", text: `The checker's calls against what happened: ${r.due.line} Tell the owner, who decides whether to keep the checker.`, detail: { type: "checker_score", score: r.due } });
  const bad = Object.keys(r.failed);
  return r.closed.length || bad.length ? `trade record: ${r.closed.length} ideas ended${r.closed.length ? ` (${r.closed.slice(0, 5).map((c) => `${c.inputs.side} ${c.coin} ${resultLine(c)}`).join("; ")})` : ""}${bad.length ? `; no candles for ${bad.join(", ")}` : ""}` : null;
}

/** The conjecture pass (conjecture-run.ts), wired from the desk. Bars, the chain document and the calendar are re-read
 * every 10 minutes per coin; the mark is this poll's. */
export function conjectureDeps(d: Pick<Desk, "env" | "ctx" | "sinks" | "inspect">, inbox: InboxDeps, client: GuardClient | null = tradeClient(d.env)): ConjectureDeps {
  const { kv, ctx } = inbox;
  const parts = new Map<string, () => Promise<Omit<Parameters<typeof buildCatalog>[0], "now" | "mark">>>();
  const load = (coin: string) => {
    let f = parts.get(coin);
    if (!f) {
      const once = async () => {
        const [bars1h, chain, history, forced, events] = await Promise.all([
          ctx.market.candles(coin, "1h", CATALOG_HOURS), readChain(kv), readHistory(kv), inbox.forced(coin), ctx.events ? ctx.events() : Promise.resolve([]),
        ]);
        return { coin, bars1h, chain, history, forced, events };
      };
      let at = -Infinity, v: Awaited<ReturnType<typeof once>> | null = null;
      f = async () => {
        if (v && ctx.now() - at < 10 * 60_000) return v;
        v = await once();
        at = ctx.now();
        return v;
      };
      parts.set(coin, f);
    }
    return f();
  };
  return {
    kv, ctx, maxFires: inbox.cfg.maxFires, windowMin: inbox.cfg.windowMin, readMaxAgeMin: inbox.cfg.readMaxAgeMin, maxRiskPct: inbox.cfg.maxRiskPct, forcedMaxAgeMin: inbox.cfg.forcedMaxAgeMin,
    catalog: async (coin, mark) => buildCatalog({ ...(await load(coin)), now: ctx.now(), mark }),
    range: inbox.range,
    positions: client ? positionOps(client, { kv, now: ctx.now, apiUrl: d.env.PROPR_API_URL }) : null,
    wake: inbox.wake,
    ping: async (id, title, body, coin) => void (await sendAll(d.sinks, { id, title, body, coin, kind: "manual_order", priority: "high", tags: ["bell"] })),
    inspect: d.inspect,
  };
}

/** The routine's verdicts are read this often in routine mode. */
/** The setups inbox pass (inbox-run.ts), wired from the desk: needs the Upstash store. */
export function inboxDeps(d: Pick<Desk, "env" | "kv" | "ctx" | "sinks" | "dry" | "inspect">): { deps: InboxDeps; note: string } | null {
  if (!d.kv) return null;
  const kv = d.kv;
  const { decider, note } = deciderFromEnv(d.env, undefined, { kv, env: d.env });
  return {
    note,
    deps: {
      kv, ctx: d.ctx, cfg: inboxCfg(d.env), decider,
      wake: queueInboxWake(kv, d.ctx.now),
      perp: hlPerp(d.ctx.now),
      range: hlRange(),
      bars: hlHourly(),
      forced: forcedFromKv(kv),
      inspect: d.inspect,
      logPreviews: d.dry,
    },
  };
}

const VERDICT_POLL_MS = 120_000;
/** The frame documents change when the routine rewrites them (at most every 15m); a 5m re-read keeps the snapshot
 * fresh without a store read on every poll. DESK_FRAMES_EVERY takes a timeframe (5m, 15m). */
export const FRAMES_EVERY_DEFAULT_MIN = 5;
/** The desk's liveness in its store: GET /api/desk/heartbeat (src/journal/app.ts) reads it and calls it stale after 10m. */
export const HEARTBEAT_KEY = "desk:heartbeat";
/** DESK_HEARTBEAT_EVERY: how often the heartbeat is written (one Upstash SET each). At most 5m, so a beat plus a poll and
 * a tick stays inside the reader's 10m. */
export const HEARTBEAT_EVERY_DEFAULT_MIN = 5;
const heartbeatEvery = new WeakMap<Env, number>();
/** Read once per env, so a bad value warns once rather than on every poll. */
export function heartbeatEveryMs(env: Env): number {
  let ms = heartbeatEvery.get(env);
  if (ms === undefined) heartbeatEvery.set(env, (ms = tfEnv(env, ["DESK_HEARTBEAT_EVERY"], HEARTBEAT_EVERY_DEFAULT_MIN, 1, 5) * 60_000));
  return ms;
}
let lastVerdictRead = 0;
/** The verdict document's version as last read: the full document is only read again once it moves. A take only ever
 * goes stale with time, never fresh, so an unchanged document has nothing new to ticket. */
let verdictVersion: number | null = null;
let framesReadAt = 0;

/** Poll until something wants a look. A poll that fails is retried at the next one. */
/** DESK_BREAKEVEN_R: every new entry ticket gets a breakeven plan this many R into profit (unset or 0: only on request). */
export function breakevenR(env: Env): number | null {
  const v = Number(env.DESK_BREAKEVEN_R?.trim());
  return env.DESK_BREAKEVEN_R?.trim() && Number.isFinite(v) && v > 0 ? Math.min(5, Math.max(0.5, v)) : null;
}

/** Breakeven plans and chases, each poll (code, no LLM). Chase endings become soft wakes in `wakes`. */
export async function runPlans(d: Pick<Desk, "ctx" | "inspect">, mids: Record<string, number>, wakes: Trigger[]): Promise<void> {
  if (d.inspect) return;
  const ctx = d.ctx, states = ctx.book.states();
  if (ctx.breakevens) await runBreakevens({ store: ctx.breakevens, manage: (i) => manage(ctx, i), journal: ctx.journal, now: ctx.now, around: ctx.around }, states, mids);
  if (ctx.chases && ctx.chaseCfg && !ctx.dry) {
    await runChases({
      store: ctx.chases, cfg: ctx.chaseCfg, now: ctx.now, journal: ctx.journal,
      cancel: (id, reason) => manage(ctx, { kind: "cancel", ticketId: id, reason }),
      cancelOrders: async (j, reason) => {
        const notes: string[] = [];
        for (const o of j.orders ?? []) {
          const a = ctx.accounts.find((x) => x.id === o.accountId);
          if (!a?.proprAccountId) { notes.push(`${o.accountId}: not a Propr account`); return { ok: false, note: notes.join("; ") }; }
          const r = await (ctx.broker(a).cancelOrders?.(a, j.coin, o.orderIds) ?? Promise.resolve({ ok: false, note: "no cancel by order id on this broker" }));
          notes.push(`${o.accountId}: ${r.note}`);
          if (!r.ok) return { ok: false, note: notes.join("; ") };
        }
        ctx.journal(`CHASE ${j.coin} ${j.side}: ${reason}: ${notes.join("; ")}`);
        return { ok: true, note: notes.join("; ") };
      },
      repropose: async (j, entry) => {
        const ids: string[] = [];
        const orders: Array<{ accountId: string; orderIds: string[] }> = [];
        const accounts = [...new Set([...states.flatMap((s) => s.pending.filter((t) => j.ticketIds.includes(t.id)).map(() => s.accountId)), ...(j.orders ?? []).map((o) => o.accountId)])];
        await proposeOpen(ctx, { ...(j.origin ? { origin: j.origin } : {}), coin: j.coin, side: j.side, orderType: "limit", entry, stop: j.stop, targets: j.targets, reason: `${j.reason} (chase re-price)`, ...(j.stopAtCluster ? { stopAtCluster: j.stopAtCluster } : {}), setup: "chase", ...(j.timeframe ? { timeframe: j.timeframe } : {}), accounts, mode: "chase", chaseOf: j.id, idSalt: `${j.id}#${(j.n ?? 0) + 1}`, sentIds: ids, sentOrders: orders, expiryMin: 30 });
        return { ticketIds: ids, orders };
      },
      wake: (key, reason, coin) => wakes.push({ tier: "soft", kind: "chase", key, reason, coin }),
    }, states, mids);
  }
}

/** What the wake layer keeps between polls: the env's base settings, the agent's tunes and the soft debounce. */
export interface WakeKit { base: { moveAtr: number; nearAtr: number; maxIdleMin: number }; tune: ReturnType<typeof tuneStore>; gate: ReturnType<typeof createSoftGate>; pending: Trigger[]; narr: Map<string, string> | null; beatAt: number }
export function wakeKit(d: Pick<Desk, "cfg" | "dir" | "ctx">): WakeKit {
  return { base: { moveAtr: d.cfg.moveAtr, nearAtr: d.cfg.nearAtr, maxIdleMin: d.cfg.maxIdleMin }, tune: tuneStore(join(d.dir, "wake-tune.json"), d.ctx.now), gate: createSoftGate(), pending: [], narr: null, beatAt: 0 };
}

async function waitForWake(d: Desk, h: DeskHooks, wk: WakeKit, last: Snap, armed: Set<string>, inbox: InboxDeps | null = null, frames: FramesCache = { text: "", due: [] }, conj: ConjectureDeps | null = null, client: GuardClient | null = null): Promise<Trigger[]> {
  let pollFailed = false;
  for (;;) {
    await nap(h, d.cfg.pollSec * 1000);
    let swept = false;
    // Entries that outlived their plan are pulled (src/engine/expiry.ts).
    const sweep = async () => {
      swept = true;
      if (d.kv && !d.inspect && client) for (const l of await sweepExpired({ kv: d.kv, env: d.env, client, now: d.ctx.now(), accounts: d.accounts }).catch((e) => [`expiry sweep failed: ${scrub((e as Error).message)}`])) d.ctx.journal(l);
    };
    try {
      const mids = await d.ctx.market.mids();
      await upkeep(d, mids);
      await runPlans(d, mids, wk.pending).catch((e) => console.error("plans:", (e as Error).message));
      if (d.kv && !d.inspect && d.ctx.now() - wk.beatAt >= heartbeatEveryMs(d.env)) {
        wk.beatAt = d.ctx.now();
        await d.kv.set(HEARTBEAT_KEY, { at: new Date(wk.beatAt).toISOString(), mode: d.cfg.decider, dry: d.dry, pollSec: d.cfg.pollSec }).catch(() => {});
      }
      if (d.ctx.now() - lastVerdictRead >= VERDICT_POLL_MS) {
        lastVerdictRead = d.ctx.now();
        // The takes marker, not the whole record: every ack moves the record, only a take moves the marker.
        const ver = d.kv && d.cfg.decider === "routine" ? await d.kv.version(VERDICT_TAKES_KEY).catch(() => null) : null;
        if (ver == null || ver !== verdictVersion) {
          const ok = await ticketTakes(d).then(() => true, (e) => (console.error("verdicts:", (e as Error).message), false));
          if (ok) verdictVersion = ver;
        }
      }
      if (inbox) {
        const lines = await runInbox(inbox, mids).catch((e) => [`inbox pass failed: ${(e as Error).message}`]);
        for (const l of lines) d.ctx.journal(l);
      }
      if (conj) for (const l of await runConjectures(conj, mids).catch((e) => [`conjecture pass failed: ${(e as Error).message}`])) d.ctx.journal(l);
      await sweep();
      // The trade record: read and graded on its own clock. It feeds nothing back into this loop.
      if (d.kv && !d.inspect && d.ctx.now() - casesReadAt >= casesEveryMs(d.env)) {
        casesReadAt = d.ctx.now();
        await recordCases(d).then((l) => l && d.ctx.journal(l), (e) => console.error("trade record:", (e as Error).message));
      }
      const framesEvery = tfEnv(d.env, ["DESK_FRAMES_EVERY"], FRAMES_EVERY_DEFAULT_MIN, 1, 60) * 60_000;
      if (d.ctx.now() - framesReadAt >= framesEvery) {
        framesReadAt = d.ctx.now();
        await refreshFrames(d, frames);
      }
      const radar = await d.ctx.market.radar().catch(() => null);
      const states = d.ctx.book.states();
      const atr = Object.fromEntries(Object.entries(radar?.features ?? {}).map(([c, f]) => [c, f.atr1h]));
      const cur = { at: d.ctx.now(), mids };
      const tuning = wk.tune.apply(wakeTuning(d.env, wk.base));
      Object.assign(d.cfg, { moveAtr: tuning.moveAtr, nearAtr: tuning.nearAtr, maxIdleMin: tuning.maxIdleMin });
      const held = new Set(heldCoins(states));
      const windows = (await gateFor(d.ctx, "", radar)).windows;
      // Every asset has levels of its own now. Only these coins' may start a run: Bitcoin, what is held, and what the scan likes.
      const near = new Set(["BTC", ...held, ...(radar?.ideas ?? []).map((x) => x.coin)]);
      const levels = thesisLevels(d.ctx.thesisDocs?.().join("\n\n") ?? "", mids).filter((l) => near.has(l.coin));
      const w = deskWakes({ now: cur.at, windows, held, levels, mids, atr, tuning, armed, seen: d.spend.state.seen });
      const view = narrativeView(await (d.ctx.narratives?.() ?? Promise.resolve([])).catch(() => []));
      w.extra.push(...(narrativeFlips(wk.narr, view, held) as never[]));
      wk.narr = view;
      w.extra.push(...(wk.pending.splice(0) as never[]));
      const t = wakeTriggers({ cfg: d.cfg, last, cur, atr, accounts: d.accounts, states, radar, seen: d.spend.state.seen, armed, lastReviewAt: d.spend.state.lastReviewAt, thesisDue: frames.due, quiet: w.quiet, extra: w.extra });
      const g = gateTriggers(t, { quiet: w.quiet, held, gate: wk.gate, now: cur.at, tuning });
      // A good poll ends a run of failed ones, so three far apart never read as three in a row.
      if (pollFailed) h.ok?.();
      pollFailed = false;
      h.beat?.();
      if (g.length) return g;
    } catch (e) {
      console.error("poll failed:", (e as Error).message);
      pollFailed = true;
      // A withdrawal needs no price, so a feed that is down does not hold it up.
      if (!swept) await sweep().catch((err) => console.error("expiry sweep:", (err as Error).message));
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

/** The desk's mode, for the startup line. */
export const deskMode = (d: Desk) =>
  d.cfg.decider === "routine" ? `routine (wakes go on the signal queue${d.kv ? "" : "; NO STORE, wakes are only logged"}; no API spend)`
  : d.call ? `LLM (decider ${d.cfg.deciderModel}, screener ${d.cfg.screenerModel}, $${d.cfg.dailyBudgetUsd}/day)`
  : d.cfg.decider === "api" ? "rules-only (DESK_DECIDER=api but no ANTHROPIC_API_KEY)" : "rules-only";

/** What a tick needs: the documents and the research the routine writes (refreshed each poll) and THESIS.md, the API
 * decider's (update_thesis). */
async function deskDeps(d: Desk, frames: FramesCache, once: boolean) {
  await refreshFrames(d, frames);
  const thesis = () => [frames.text, read(d.thesisFile)].filter((x) => x.trim()).join("\n\n");
  d.ctx.thesisDocs = () => [...(frames.docs ?? []), read(d.thesisFile)].filter((x) => x.trim());
  const postIdeas = d.cfg.decider === "routine" && d.dry && !once;
  return { cfg: d.cfg, ctx: d.ctx, spend: d.spend, call: d.call, thesis, journalTail: tailOf(d.journalFile), dry: once, wake: queueWake(d.kv), postIdeas };
}

/** The forever loop on a wired desk: tick, then poll until a wake trigger. `bun run desk` runs it with plain hooks and
 * its own health server; the monolith (src/server/main.ts) with the supervisor's hooks. Returns only when hooks.sleep
 * says stop. */
export async function deskLoop(d: Desk, hooks: DeskHooks = plainHooks, o: { health?: boolean } = {}): Promise<void> {
  await syncAccounts(d);
  const frames: FramesCache = { text: "", due: [] };
  const deps = await deskDeps(d, frames, false);
  const inbox = inboxDeps(d);
  const client = tradeClient(d.env, fetch, d.kv);
  const conj = inbox ? conjectureDeps(d, inbox.deps, client) : null;
  console.log(inbox ? `setups inbox: decider ${inbox.note}; auto without a fresh read -> ${inbox.deps.cfg.autoWithoutRead}` : "setups inbox: off (no Upstash store)");
  if (o.health) serveHealth(d.env);
  const sync = setInterval(() => void syncAccounts(d), 3_600_000);
  const armed = new Set<string>(), wk = wakeKit(d);
  d.ctx.tune = { current: () => wk.tune.apply(wakeTuning(d.env, wk.base)), usedToday: wk.tune.usedToday, record: wk.tune.record };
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
      next = await waitForWake(d, hooks, wk, await snapshot(d, hooks), armed, inbox?.deps ?? null, frames, conj, client);
    }
  } catch (e) {
    if (e instanceof Stopped) return;
    throw e;
  } finally {
    clearInterval(sync);
  }
}

/** `bun run desk` (forever) and `bun run desk --once` (one manual tick, nothing written anywhere). TRADING_ENABLED not
 * true runs the full loop (routine wakes, takes handled once, the setups log) with no ledger ticket, phone push or firm call. */
export async function runDesk(env: Env, once: boolean): Promise<void> {
  const dry = once || !liveTradingEnabled(env);
  const d = setupDesk(env, { dry, inspect: once });
  const proprNote = d.propr.fromApi && !proprReader(env) ? " | Propr: no PROPR_API_KEY, Propr accounts left off" : "";
  console.log(`desk: ${d.accounts.filter((a) => a.enabled).map((a) => a.id).join(", ")} | ${deskMode(d)}${once ? " | ONE TICK, nothing written" : dry ? ` | DRY: setups go to the log${d.ctx.setups ? "" : " (NO STORE: console only)"}, nothing is sent` : ""}${proprNote} | state ${d.dir}`);
  if (!once) return deskLoop(d, plainHooks, { health: true });
  await syncPropr(d);
  const deps = await deskDeps(d, { text: "", due: [] }, true);
  const r = await tick(deps, [{ tier: "hard", kind: "manual", key: "manual", reason: "manual tick (--once, dry)" }]);
  console.log(`tick: ${r.ran} (${r.why}) cost $${r.costUsd.toFixed(4)}${r.text ? `\n${r.text}` : ""}`);
}
