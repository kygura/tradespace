// Hyperliquid taker flow, built from its public trades stream: buy and sell volume (coins) per 5m bucket and coin,
// the aggressor read from each fill's side ("B": the buyer took). The radar watch reads its last 4h as the taker buy
// share, in place of a CEX's taker-volume endpoint, once the stream has covered 4h without a break; before that, and
// after a reconnect, the watch falls back to OKX, then Binance (src/watch/collect.ts). Nothing here is stored: a
// restart starts the 4h over.
import { WS_URL } from "../onchain/listener.ts";

type Ws = { readyState: number; send(d: string): void; close(): void; onopen: (() => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onclose: (() => void) | null; onerror: (() => void) | null };
export type FlowRow = { t: number; buy: number; sell: number };

const BUCKET_MS = 5 * 60_000;
/** Buckets kept: a little over the 4h the watch reads. */
const KEEP_MS = 5 * 3_600_000;
export const FLOW_NEEDS_MS = 4 * 3_600_000;
/** The stream answers a ping every 30s: nothing at all for this long and the socket is dead, open or not. */
const DEAD_MS = 100_000;
/** Pings answered but not one trade on any followed coin: the subscriptions are gone. */
const NO_TRADES_MS = 15 * 60_000;

export class HlTakerFlow {
  /** coin → bucket start → volumes. */
  #b = new Map<string, Map<number, FlowRow>>();
  /** When the current unbroken stream began, per coin (its subscription answered); null while down. */
  #since = new Map<string, number>();
  #ws: Ws | null = null;
  #coins: string[] = [];
  #stopped = false;
  #ping: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly opts: { ws?: (url: string) => Ws; log?: (m: string) => void; now?: () => number; pingMs?: number } = {}) {}

  #now = () => (this.opts.now ?? Date.now)();

  /** Folds trades in (the stream's frames, or a test's). */
  ingest(trades: ReadonlyArray<{ coin: string; side: string; sz: string | number; time: number }>): void {
    for (const tr of trades) {
      const sz = Number(tr.sz);
      if (!(sz > 0) || !tr.time) continue;
      const t = Math.floor(tr.time / BUCKET_MS) * BUCKET_MS;
      let m = this.#b.get(tr.coin);
      if (!m) this.#b.set(tr.coin, (m = new Map()));
      const row = m.get(t) ?? { t, buy: 0, sell: 0 };
      if (tr.side === "B") row.buy += sz;
      else row.sell += sz;
      m.set(t, row);
    }
  }

  /** Marks a coin's stream as live from `t` (its subscription answered). */
  live(coin: string, t: number): void {
    if (!this.#since.has(coin)) this.#since.set(coin, t);
  }

  /** How long the coin's stream has run without a break. */
  coveredMs(coin: string, now = this.#now()): number {
    const s = this.#since.get(coin);
    return s == null ? 0 : Math.max(0, now - s);
  }

  /** The buckets of the last `ms` (oldest first), or null when the stream hasn't covered that long. Buckets that saw no
   * trade are absent. The current, unfinished bucket is included, as a CEX's latest 5m row is. */
  rows(coin: string, ms = FLOW_NEEDS_MS, now = this.#now()): FlowRow[] | null {
    if (this.coveredMs(coin, now) < ms) return null;
    const m = this.#b.get(coin);
    return [...(m?.values() ?? [])].filter((r) => r.t >= now - ms - BUCKET_MS).sort((a, b) => a.t - b.t).map((r) => ({ ...r }));
  }

  #prune(now: number): void {
    for (const m of this.#b.values()) for (const t of m.keys()) if (t < now - KEEP_MS) m.delete(t);
  }

  /** Follows these coins (Hyperliquid names, "xyz:NVDA" for a HIP-3 dex). A changed list reconnects. */
  follow(coins: string[]): void {
    const next = [...new Set(coins)].sort();
    if (next.join() === this.#coins.join() && this.#ws) return;
    this.#coins = next;
    if (this.#ws) this.#ws.close();
    else this.#connect();
  }

  #connect(attempt = 0): void {
    if (this.#stopped || !this.#coins.length) return;
    const ws = (this.opts.ws ?? ((u: string) => new WebSocket(u) as unknown as Ws))(WS_URL);
    this.#ws = ws;
    const coins = this.#coins;
    let heard = this.#now(), traded = heard;
    let down = false;
    ws.onopen = () => {
      attempt = 0;
      for (const coin of coins) ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin } }));
      heard = traded = this.#now();
      this.#ping = setInterval(() => {
        const now = this.#now();
        if (now - heard > DEAD_MS || now - traded > NO_TRADES_MS) {
          this.opts.log?.(`hl flow: ${now - heard > DEAD_MS ? "the stream went silent" : "no trades"}, reconnecting`);
          // A half-open socket may never report its close.
          closed();
          ws.close();
        } else if (ws.readyState === 1) ws.send(JSON.stringify({ method: "ping" }));
      }, this.opts.pingMs ?? 30_000);
      this.opts.log?.(`hl flow: following ${coins.length} coin(s)`);
    };
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { channel?: string; data?: unknown };
        const now = this.#now();
        heard = now;
        if (m.channel === "subscriptionResponse") {
          const coin = (m.data as { subscription?: { coin?: string } })?.subscription?.coin;
          if (coin) this.live(coin, now);
        } else if (m.channel === "trades" && Array.isArray(m.data)) {
          traded = now;
          this.ingest(m.data as Array<{ coin: string; side: string; sz: string; time: number }>);
          this.#prune(now);
        }
      } catch {
        /* a malformed frame is skipped */
      }
    };
    const closed = () => {
      if (down) return;
      down = true;
      if (this.#ping) clearInterval(this.#ping);
      // A break means a gap: every coin's 4h starts over.
      this.#since.clear();
      if (this.#stopped) return;
      this.#ws = null;
      const wait = this.#coins === coins ? Math.min(60_000, 1000 * 2 ** Math.min(6, attempt)) : 0;
      setTimeout(() => this.#connect(this.#coins === coins ? attempt + 1 : 0), wait);
    };
    ws.onclose = closed;
    ws.onerror = () => ws.close();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#ping) clearInterval(this.#ping);
    this.#ws?.close();
  }
}
