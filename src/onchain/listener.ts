// The on-chain listener (docs/onchain.md): one websocket to Hyperliquid's public `trades` channel for every market on
// the listed dexes, inside the Fly watch process. It records; in record mode it never wakes the desk.
//
//   trades → taker orders (aggregate.ts) → size gate (the coin's own p99.9, doubled in a quiet hour; per order or per
//   address over 15m) → enrichment within an info-API weight budget (role, position, 7d fills, recent ledger, the first
//   ledger entry only when the fills point to a young wallet) → detectors (detect.ts) → persistence recheck after
//   `persistAfter` (the position still holds half its size) → an alert: state/onchain.json, the signal queue (store.ts)
//   and onchain:alerts; then graded at each horizon (outcome.ts).
//
// The steps are methods so the tests drive them with a fixed clock; start() runs them on timers. Hyperliquid's limits
// per IP: 10 websockets, 1000 subscriptions, 1200 info weight per minute shared with the watch's own calls (the
// listener takes `weightPerMin`, 600 by default).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import type { CalEvent } from "../intel/events.ts";
import { hlUrl } from "../sources/hyperliquid.ts";
import { readQueue } from "../watch/queue.ts";
import { Flow, Ranges, SizeHist, TakerFolder, type RangeState, type Side, type SizeHistState, type TakerOrder, type WsTrade } from "./aggregate.ts";
import { ms, type OnchainConfig, type OnchainMode } from "./config.ts";
import { clusterOf, evaluate, severityOf, usCashOpen, type Candidate, type Enrichment, type Fill, type Inflow, type Market, type Position, type Verdict } from "./detect.ts";
import { baseCoin, resolve, stats, type Alert, type Shock } from "./outcome.ts";
import { publishAlerts, writeRecord } from "./store.ts";

export const WS_URL = "wss://api.hyperliquid.xyz/ws";
const MAX_FILLS = 2000;
const ALERT_KEEP_MS = 30 * 86_400_000;
const QUEUE_CAP = 200;

type Pending = { cand: Candidate; verdict: Verdict; size: number; detectedAt: number; due: number; dex: string };
export type OnchainState = { v: 1; hist: SizeHistState; ranges: RangeState; alerts: Alert[]; pending: Pending[]; dedupe: Record<string, number>; roles: Record<string, { role: string; master: string | null }>; dropped: Record<string, number>; savedAt?: string };

const emptyState = (): OnchainState => ({ v: 1, hist: {}, ranges: {}, alerts: [], pending: [], dedupe: {}, roles: {}, dropped: {} });

export type ListenerDeps = {
  cfg: OnchainConfig;
  mode: OnchainMode;
  kv: Kv | null;
  log: (m: string) => void;
  fetch?: Fetch;
  statePath?: string;
  events?: () => readonly CalEvent[];
  ws?: (url: string) => WebSocket;
  env?: Record<string, string | undefined>;
};

/** A token bucket over info-API weight: refills `perMin` a minute, at most one minute's worth held. */
export class WeightBudget {
  #tokens: number;
  #at: number;
  constructor(
    readonly perMin: number,
    now: number,
  ) {
    this.#tokens = perMin;
    this.#at = now;
  }
  #fill(now: number) {
    this.#tokens = Math.min(this.perMin, this.#tokens + ((now - this.#at) / 60_000) * this.perMin);
    this.#at = now;
  }
  can(w: number, now: number) {
    this.#fill(now);
    return this.#tokens >= w;
  }
  spend(w: number, now: number) {
    this.#fill(now);
    this.#tokens -= w;
  }
}

/** Info weights (Hyperliquid's docs): clearinghouseState 2, userRole 60, most others 20, plus one per 20 rows for fills
 * and ledger. */
export const weightOf = (type: string, rows = 0) => (type === "clearinghouseState" ? 2 : type === "userRole" ? 60 : 20 + Math.ceil(rows / 20));

export class OnchainListener {
  readonly cfg: OnchainConfig;
  readonly mode: OnchainMode;
  state: OnchainState;
  hist: SizeHist;
  ranges: Ranges;
  flow = new Flow();
  folder = new TakerFolder();
  markets = new Map<string, { oi: number; mark: number; dex: string }>();
  queue: Candidate[] = [];
  budget: WeightBudget;
  /** Alerts confirmed since the last publish. */
  fresh: Alert[] = [];
  /** When the socket last delivered any frame (trades or a pong); the health check reads it. */
  lastFrameAt = 0;
  counts = { trades: 0, orders: 0, candidates: 0, enriched: 0, dropped: 0, alerts: 0, reconnects: 0 };
  #marked: Set<string>;
  #inflight = new Set<string>();
  #ws: WebSocket | null = null;
  #timers: Array<ReturnType<typeof setInterval>> = [];
  #stopped = false;
  #lastRecordAt = 0;
  #lastShockRead = 0;
  #shocks: Shock[] | null = null;
  #busy = false;

  constructor(
    readonly d: ListenerDeps,
    now = Date.now(),
  ) {
    this.cfg = d.cfg;
    this.mode = d.mode;
    this.state = this.#load();
    this.hist = new SizeHist(this.state.hist);
    this.ranges = new Ranges(this.state.ranges);
    this.budget = new WeightBudget(d.cfg.weightPerMin, now);
    this.#marked = new Set(d.cfg.exclude.map((a) => a.toLowerCase()));
  }

  #load(): OnchainState {
    const p = this.d.statePath;
    if (!p || !existsSync(p)) return emptyState();
    try {
      const x = JSON.parse(readFileSync(p, "utf8")) as OnchainState;
      return x?.v === 1 ? { ...emptyState(), ...x } : emptyState();
    } catch {
      return emptyState();
    }
  }

  save(now: number): void {
    const p = this.d.statePath;
    if (!p) return;
    mkdirSync(dirname(p), { recursive: true });
    this.state.hist = this.hist.state;
    this.state.ranges = this.ranges.state;
    this.state.savedAt = new Date(now).toISOString();
    writeFileSync(`${p}.tmp`, JSON.stringify(this.state));
    renameSync(`${p}.tmp`, p);
  }

  async #info<T>(body: Record<string, unknown>): Promise<T> {
    const r = await (this.d.fetch ?? fetch)(hlUrl(this.d.env ?? {}), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`info ${body.type}: HTTP ${r.status}`);
    return (await r.json()) as T;
  }

  /** Open interest and mark per market, from metaAndAssetCtxs per dex (weight 20 each). */
  async refreshMarkets(now: number): Promise<void> {
    for (const dex of this.cfg.dexes) {
      type M = [{ universe: Array<{ name: string; isDelisted?: boolean }> }, Array<{ markPx: string; openInterest: string }>];
      const [meta, ctxs] = await this.#info<M>(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" });
      this.budget.spend(20, now);
      meta.universe.forEach((u, i) => {
        const c = ctxs[i];
        if (!c || u.isDelisted || !(Number(c.markPx) > 0)) return;
        const coin = dex && !u.name.includes(":") ? `${dex}:${u.name}` : u.name;
        this.markets.set(coin, { oi: Number(c.openInterest), mark: Number(c.markPx), dex });
      });
    }
  }

  /** Fills from the stream. */
  ingest(trades: readonly WsTrade[], now: number): void {
    this.counts.trades += trades.length;
    this.folder.add(trades, now);
    for (const t of trades) {
      const px = Number(t.px);
      if (px > 0) this.ranges.add(t.coin, px, t.time || now);
    }
  }

  /** The size gate on one coin now: its own quantile, doubled in a quiet hour; null until enough orders were seen. */
  gate(coin: string, now: number): number | null {
    const q = this.hist.quantile(coin, this.cfg.sizeQuantile, now, ms(this.cfg.sizeWindow));
    if (q.value == null || q.n < this.cfg.minSamples) return null;
    const { hour, median } = this.hist.hourVsMedian(coin, now, ms(this.cfg.sizeWindow));
    return median != null && hour < this.cfg.quietShare * median ? q.value * 2 : q.value;
  }

  /** Completed taker orders into the histograms and the flow; the outsized ones become candidates. */
  scan(now: number): Candidate[] {
    const orders = this.folder.flush(now);
    const out: Candidate[] = [];
    for (const o of orders) {
      this.counts.orders++;
      // The gate is read before this order joins the distribution it is measured against.
      const gate = this.gate(o.coin, now);
      this.hist.add(o.coin, o.notional, o.t);
      this.flow.add(o);
      if (gate == null) continue;
      const flow = this.flow.sum(o.taker, o.coin, o.side, now, ms(this.cfg.flowWindow));
      if (Math.max(o.notional, flow) < gate) continue;
      const c = this.#candidate(o, flow, gate, now);
      if (c) out.push(c);
    }
    this.queue.push(...out);
    // A burst past the budget keeps the newest candidates: an old one is stale by the time it would be looked up.
    if (this.queue.length > QUEUE_CAP) this.queue.splice(0, this.queue.length - QUEUE_CAP);
    this.counts.candidates += out.length;
    return out;
  }

  #key = (a: string, coin: string, side: Side) => `${a}|${coin}|${side}`;

  #candidate(o: TakerOrder, flow: number, gate: number, now: number): Candidate | null {
    const k = this.#key(o.taker, o.coin, o.side);
    if (this.#marked.has(o.taker)) return null;
    if ((this.state.dropped[o.taker] ?? 0) > now) return null;
    if ((this.state.dedupe[k] ?? 0) > now - ms(this.cfg.dedupeWindow)) return null;
    if (this.#inflight.has(k) || this.state.pending.some((p) => this.#key(p.cand.address, p.cand.coin, p.cand.side) === k) || this.queue.some((c) => this.#key(c.address, c.coin, c.side) === k)) return null;
    return { coin: o.coin, address: o.taker, side: o.side, flow: Math.max(o.notional, flow), t: o.t, px: o.px, gate };
  }

  market(coin: string, now: number): Market | null {
    const m = this.markets.get(coin);
    if (!m) return null;
    const hip3 = coin.includes(":");
    const b = baseCoin(coin);
    const win = ms(this.cfg.eventWindow);
    const eventNear = hip3 && (this.d.events?.() ?? []).some((e) => Math.abs(e.t - now) <= win && (e.impact === "high" || e.name.toUpperCase().includes(b)));
    return { oi: m.oi, mark: this.ranges.last(coin) ?? m.mark, hip3, range1h: this.ranges.meanRange(coin, now), usOpen: usCashOpen(now), eventNear };
  }

  async #role(addr: string, now: number): Promise<{ role: string; master: string | null }> {
    const have = this.state.roles[addr];
    if (have) return have;
    const r = await this.#info<{ role?: string; data?: { master?: string } }>({ type: "userRole", user: addr });
    this.budget.spend(weightOf("userRole"), now);
    const v = { role: r?.role ?? "missing", master: r?.data?.master?.toLowerCase() ?? null };
    this.state.roles[addr] = v;
    return v;
  }

  async #position(addr: string, coin: string, dex: string, now: number): Promise<{ position: Position | null; accountValue: number }> {
    type P = { coin: string; szi: string; entryPx: string; positionValue: string; leverage?: { value?: number }; liquidationPx: string | null };
    const r = await this.#info<{ assetPositions?: Array<{ position: P }>; marginSummary?: { accountValue?: string } }>(dex ? { type: "clearinghouseState", user: addr, dex } : { type: "clearinghouseState", user: addr });
    this.budget.spend(weightOf("clearinghouseState"), now);
    const p = r.assetPositions?.map((x) => x.position).find((x) => x.coin === coin || `${dex}:${x.coin}` === coin);
    const position = p ? { szi: Number(p.szi), entryPx: Number(p.entryPx), positionValue: Number(p.positionValue), leverage: Number(p.leverage?.value) || 1, liquidationPx: p.liquidationPx ? Number(p.liquidationPx) : null } : null;
    return { position, accountValue: Number(r.marginSummary?.accountValue) || 0 };
  }

  async #fills(addr: string, now: number): Promise<{ fills: Fill[]; capped: boolean }> {
    const rows = await this.#info<Array<{ coin: string; dir: string; px: string; sz: string; time: number; side: "A" | "B" }>>({ type: "userFillsByTime", user: addr, startTime: now - 7 * 86_400_000, aggregateByTime: true });
    this.budget.spend(weightOf("userFillsByTime", rows.length), now);
    return { fills: rows.map((f) => ({ coin: f.coin, dir: f.dir, px: Number(f.px), sz: Number(f.sz), time: f.time, side: f.side })), capped: rows.length >= MAX_FILLS };
  }

  async #ledger(addr: string, startTime: number, now: number): Promise<Array<{ time: number; delta: Record<string, unknown> }>> {
    const rows = await this.#info<Array<{ time: number; delta: Record<string, unknown> }>>({ type: "userNonFundingLedgerUpdates", user: addr, startTime });
    this.budget.spend(weightOf("userNonFundingLedgerUpdates", rows.length), now);
    return rows;
  }

  /** Money in: deposits, and sends or transfers whose destination is the address (own spot-perp moves left out). */
  static inflows(addr: string, rows: ReadonlyArray<{ time: number; delta: Record<string, unknown> }>): Inflow[] {
    const out: Inflow[] = [];
    for (const r of rows) {
      const d = r.delta;
      const n = (k: string) => Number(d[k]) || 0;
      if (d.type === "deposit") out.push({ time: r.time, usd: n("usdc"), from: null });
      else if (["send", "internalTransfer", "subAccountTransfer", "spotTransfer"].includes(String(d.type)) && String(d.destination ?? "").toLowerCase() === addr && String(d.user ?? "").toLowerCase() !== addr) out.push({ time: r.time, usd: n("usdcValue") || n("usdc") || n("amount"), from: String(d.user ?? "").toLowerCase() || null });
    }
    return out.filter((x) => x.usd > 0);
  }

  /** Enriches and judges the next candidate when the weight budget allows. Returns what happened, for the tests. */
  async enrichNext(now: number): Promise<"idle" | "waiting" | "dropped" | "no" | "pending"> {
    const c = this.queue[0];
    if (!c) return "idle";
    const known = !!this.state.roles[c.address];
    // role (unless cached) + position + fills + recent ledger, before the rows are known
    if (!this.budget.can((known ? 0 : 60) + 2 + 20 + 20, now)) return "waiting";
    this.queue.shift();
    const k = this.#key(c.address, c.coin, c.side);
    this.#inflight.add(k);
    try {
      const dex = this.markets.get(c.coin)?.dex ?? (c.coin.includes(":") ? c.coin.slice(0, c.coin.indexOf(":")) : "");
      const role = await this.#role(c.address, now);
      const [pos, fl] = await Promise.all([this.#position(c.address, c.coin, dex, now), this.#fills(c.address, now)]);
      const recent = await this.#ledger(c.address, now - ms(this.cfg.depositWindow) - ms(this.cfg.flowWindow) - 3_600_000, now);
      // The first ledger entry ever, only when no fill in the 7d is older than freshAge (the wallet may be young).
      let firstLedgerAt: number | null = null;
      if (!fl.capped && !fl.fills.some((f) => f.time < now - ms(this.cfg.freshAge))) {
        const first = await this.#ledger(c.address, 0, now);
        firstLedgerAt = first.length ? Math.min(...first.map((x) => x.time)) : null;
      }
      const e: Enrichment = { role: role.role, master: role.master, position: pos.position, accountValue: pos.accountValue, fills: fl.fills, capped: fl.capped, firstLedgerAt, inflows: OnchainListener.inflows(c.address, recent) };
      this.counts.enriched++;
      const m = this.market(c.coin, now);
      if (!m) return "no";
      const v = evaluate(c, e, m, this.cfg, this.#marked, now);
      if (!v) return "no";
      if (v.dropped) {
        // Not informative: leave the address alone for the dedupe window.
        this.state.dropped[c.address] = now + ms(this.cfg.dedupeWindow);
        this.counts.dropped++;
        return "dropped";
      }
      this.state.pending.push({ cand: c, verdict: v, size: Math.abs(pos.position!.szi), detectedAt: now, due: now + ms(this.cfg.persistAfter), dex });
      return "pending";
    } catch (err) {
      this.d.log(`onchain: enrichment of ${c.address} on ${c.coin} failed (${err instanceof Error ? err.message : err})`);
      return "no";
    } finally {
      this.#inflight.delete(k);
    }
  }

  /** Rechecks the positions whose persistence window passed; the ones still held become alerts. */
  async confirmDue(now: number): Promise<Alert[]> {
    const due = this.state.pending.filter((p) => p.due <= now);
    const out: Alert[] = [];
    for (const p of due) {
      if (!this.budget.can(2, now)) break;
      this.state.pending = this.state.pending.filter((x) => x !== p);
      let pos: Position | null;
      try {
        pos = (await this.#position(p.cand.address, p.cand.coin, p.dex, now)).position;
      } catch (err) {
        this.d.log(`onchain: recheck of ${p.cand.address} failed (${err instanceof Error ? err.message : err})`);
        continue;
      }
      const held = pos && (pos.szi > 0 ? "long" : "short") === p.cand.side && Math.abs(pos.szi) >= this.cfg.persistShare * p.size;
      if (!held) continue;
      out.push(this.#alert(p, now));
    }
    return out;
  }

  #alert(p: Pending, now: number): Alert {
    const c = p.cand;
    const checks = [...p.verdict.checks];
    let severity = p.verdict.severity;
    const facts = { ...p.verdict.facts };
    const cluster = clusterOf({ address: c.address, coin: c.coin, side: c.side, t: now, checks, funder: (facts.funder as string) ?? null }, this.state.alerts.map((a) => ({ address: a.address, coin: a.coin, side: a.side, t: a.t, checks: a.checks, funder: (a.facts.funder as string) ?? null })), this.cfg);
    if (cluster) {
      checks.push("wallet_cluster");
      severity = severityOf(["low", "medium", "high"].indexOf(severity) + 1);
    }
    const px = this.ranges.last(c.coin) ?? this.markets.get(c.coin)?.mark ?? c.px;
    const a: Alert = { id: `${new Date(now).toISOString().replace(/[-:]/g, "").slice(0, 15)}-${baseCoin(c.coin)}-${c.side}-${c.address.slice(2, 10)}`, t: now, detectedAt: p.detectedAt, coin: c.coin, address: c.address, side: c.side, px, severity, checks, facts, ...(cluster ? { cluster } : {}), outcomes: {} };
    this.state.alerts.push(a);
    this.state.dedupe[this.#key(c.address, c.coin, c.side)] = now;
    this.fresh.push(a);
    this.counts.alerts++;
    this.d.log(`onchain alert (${this.mode}): ${a.severity} ${a.checks.join("+")} ${a.coin} ${a.side} ${a.address}`);
    return a;
  }

  /** Grades, prunes, publishes and saves. The queue is read for shock headlines at most hourly, and only while an alert
   * waits for its shock flag. */
  async flush(now: number): Promise<void> {
    const win = ms(this.cfg.sizeWindow);
    this.hist.prune(now, win);
    this.flow.prune(now, ms(this.cfg.flowWindow));
    for (const [k, t] of Object.entries(this.state.dedupe)) if (t < now - ms(this.cfg.dedupeWindow)) delete this.state.dedupe[k];
    for (const [k, t] of Object.entries(this.state.dropped)) if (t < now) delete this.state.dropped[k];
    this.state.alerts = this.state.alerts.filter((a) => a.t > now - ALERT_KEEP_MS);
    const kv = this.d.kv;
    const last = Math.max(...this.cfg.horizons.map(ms));
    if (kv && now - this.#lastShockRead >= 3_600_000 && this.state.alerts.some((a) => a.shock === undefined && now >= a.t + last)) {
      this.#lastShockRead = now;
      this.#shocks = await readQueue(kv)
        .then(({ queue }) => queue.items.filter((x) => x.kind === "wire_shock").map((x) => ({ coin: x.coin, t: Date.parse(x.ts) })))
        .catch(() => null);
    }
    const r = resolve(this.state.alerts, now, (coin) => this.ranges.last(coin) ?? this.markets.get(coin)?.mark ?? null, this.cfg.horizons, this.#shocks);
    this.state.alerts = r.alerts;
    if (kv && this.fresh.length) {
      const batch = this.fresh;
      this.fresh = [];
      try {
        const p = await publishAlerts(kv, batch, this.mode, this.cfg, now);
        if (p.queued || p.early) this.d.log(`onchain: ${p.queued} alert(s) queued${this.mode === "record" ? " record-only" : ""}${p.early ? `, ${p.early} early LTF rewrite(s) asked` : ""}`);
      } catch (err) {
        this.fresh.unshift(...batch);
        this.d.log(`onchain: publishing alerts failed (${err instanceof Error ? err.message : err}); kept for the next flush`);
      }
    }
    if (kv && (r.changed || now - this.#lastRecordAt >= 15 * 60_000)) {
      this.#lastRecordAt = now;
      await writeRecord(kv, this.state.alerts, stats(this.state.alerts, this.cfg.horizons, now)).catch((err: unknown) => this.d.log(`onchain: record not written (${err instanceof Error ? err.message : err})`));
    }
    this.save(now);
  }

  // ---------- the live loop ----------

  #connect(attempt = 0): void {
    if (this.#stopped) return;
    const ws = (this.d.ws ?? ((u) => new WebSocket(u)))(WS_URL);
    this.#ws = ws;
    let ping: ReturnType<typeof setInterval> | null = null;
    ws.onopen = () => {
      attempt = 0;
      const coins = [...this.markets.keys()];
      for (const coin of coins) ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin } }));
      ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ method: "ping" })), 30_000);
      this.d.log(`onchain: listening to ${coins.length} market(s) on ${this.cfg.dexes.map((d) => d || "main").join(", ")} (${this.mode})`);
    };
    ws.onmessage = (e) => {
      this.lastFrameAt = Date.now();
      try {
        const m = JSON.parse(String(e.data)) as { channel?: string; data?: unknown };
        if (m.channel === "trades" && Array.isArray(m.data)) this.ingest(m.data as WsTrade[], Date.now());
      } catch {
        /* a malformed frame is skipped */
      }
    };
    ws.onclose = () => {
      if (ping) clearInterval(ping);
      if (this.#stopped) return;
      this.counts.reconnects++;
      // Backoff keeps under the 30 new connections a minute per IP.
      const wait = Math.min(60_000, 1000 * 2 ** Math.min(6, attempt));
      setTimeout(() => this.#connect(attempt + 1), wait);
    };
    ws.onerror = () => ws.close();
  }

  async start(): Promise<void> {
    const now = Date.now();
    await this.refreshMarkets(now);
    this.#connect();
    const guard = (fn: () => Promise<unknown> | void) => async () => {
      try {
        await fn();
      } catch (err) {
        this.d.log(`onchain: ${err instanceof Error ? err.message : err}`);
      }
    };
    this.#timers.push(setInterval(guard(() => void this.scan(Date.now())), 1000));
    this.#timers.push(
      setInterval(
        guard(async () => {
          if (this.#busy) return;
          this.#busy = true;
          try {
            for (;;) {
              const r = await this.enrichNext(Date.now());
              if (r === "idle" || r === "waiting") break;
            }
            await this.confirmDue(Date.now());
          } finally {
            this.#busy = false;
          }
        }),
        5000,
      ),
    );
    this.#timers.push(setInterval(guard(() => this.refreshMarkets(Date.now())), 60_000));
    this.#timers.push(setInterval(guard(() => this.flush(Date.now())), 5 * 60_000));
    this.#timers.push(
      setInterval(() => {
        const c = this.counts;
        this.d.log(`onchain hour: ${c.trades} trades, ${c.orders} taker orders, ${c.candidates} candidates, ${c.enriched} enriched, ${c.dropped} excluded, ${c.alerts} alerts, ${c.reconnects} reconnects, ${this.queue.length} waiting`);
        Object.assign(this.counts, { trades: 0, orders: 0, candidates: 0, enriched: 0, dropped: 0, alerts: 0, reconnects: 0 });
      }, 3_600_000),
    );
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const t of this.#timers) clearInterval(t);
    this.#ws?.close();
    await this.flush(Date.now()).catch(() => {});
  }
}
