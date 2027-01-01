// Propr REST client (docs: propr.xyz/developers, github.com/XBorgLabs/propr-docs, propr.xyz/openapi.json).
// The key comes only from the PROPR_API_KEY environment variable (a GitHub secret in Actions). It is held in a
// private field, sent only in the X-API-Key header, and scrubbed from every error message. Nothing here logs it.
import type { Fetch } from "../http.ts";

const HOSTS = new Set(["api.propr.xyz", "api.beta.propr.xyz"]);
export const PROPR_LIVE_URL = "https://api.propr.xyz/v1";
const TIMEOUT_MS = 15_000;

export class ProprError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

/** Propr lists the account but refuses to open it (403, code 10010): seen once an evaluation has ended. A key that lost
 * its rights to the account answers the same, so callers say it once and keep asking. */
export const accountShut = (e: unknown): boolean => e instanceof ProprError && e.status === 403 && Number(e.code) === 10010;

/** Drop anything that looks like a Propr key from text that may end up in a log, a report or a summary. */
export const scrub = (s: string) => s.replace(/pk_(live|test)_[A-Za-z0-9_\-]+/g, "pk_***");

/** Only Propr's own hosts, https, so a bad PROPR_API_URL can never send the key elsewhere. */
export function proprBaseUrl(raw: string | undefined): string {
  const v = raw?.trim() || PROPR_LIVE_URL;
  const u = new URL(v);
  if (u.protocol !== "https:" || !HOSTS.has(u.host)) throw new Error(`PROPR_API_URL must be https://api.propr.xyz/v1 or https://api.beta.propr.xyz/v1`);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** An account's money as Propr reports it. Its `balance` leaves out the margin an isolated position holds (equity is
 * balance + uPnL + that margin), so the closed balance puts it back, never above balance + that margin. Reading the bare
 * balance counts locked margin as money lost: on 21 Dec 2026 it put the 10K at 5,683 with equity at 9,714, and the desk
 * refused every ticket. Null when the balance is missing. */
export function proprFigures(acct: Record<string, unknown> | undefined): { balance: number; equity: number; marginUsd: number } | null {
  const num = (...keys: string[]) => {
    for (const k of keys) {
      const v = acct?.[k];
      const x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
      if (Number.isFinite(x)) return x;
    }
    return null;
  };
  const cash = num("balance");
  if (cash == null) return null;
  const upnl = num("totalUnrealizedPnl") ?? 0;
  const marginUsd = num("isolatedPositionMargin") ?? 0;
  const equity = Math.min(num("marginBalance", "equity") ?? Infinity, cash + upnl + marginUsd);
  return { balance: Math.max(cash, Math.min(cash + marginUsd, equity - upnl)), equity, marginUsd };
}

/** Order statuses that mean "still working at the venue". One list for the executor, the agent API and the journal's
 * Propr sync, so none of them misses a resting stop the others see. */
export const OPEN_ORDER_STATUSES = ["open", "pending", "partially_filled", "new", "untriggered"];

export type ProprOrderRequest = {
  accountId: string;
  intentId: string;
  exchange: "hyperliquid";
  type: "market" | "limit" | "stop_market" | "take_profit_market";
  side: "buy" | "sell";
  positionSide: "long" | "short";
  productType: "perp";
  timeInForce: "IOC" | "GTC" | "GTX";
  asset: string;
  base: string;
  quote: "USDC";
  quantity: string;
  price?: string;
  triggerPrice?: string;
  reduceOnly: boolean;
  closePosition: boolean;
};

type Rows<T> = { data?: T[]; total?: number } | T[];
const rows = <T>(b: Rows<T>): T[] => (Array.isArray(b) ? b : (b.data ?? []));
const PAGE = 100;
const MAX_PAGES = 10;
/** Trades are read back to a time, so they may take more pages. */
const TRADE_PAGES = 50;
/** The statuses of an order still working that Propr can filter its list by (its openapi.json). */
const WORKING = ["open", "pending", "partially_filled"];
/** Challenge attempts that can trade: active challenges and passed (funded) ones. */
const TRADABLE = new Set(["active", "passed", "funded"]);

export class ProprClient {
  readonly #key: string;
  constructor(
    key: string,
    readonly base: string = PROPR_LIVE_URL,
    private readonly fetchFn: Fetch = fetch,
  ) {
    if (!key) throw new Error("PROPR_API_KEY is not set");
    this.#key = key;
    this.base = proprBaseUrl(base);
  }

  private async req<T>(method: "GET" | "POST" | "PUT", path: string, opts: { params?: Record<string, string | number | undefined>; body?: unknown; auth?: boolean } = {}): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.params ?? {})) if (v !== undefined) qs.set(k, String(v));
    const url = `${this.base}${path}${qs.size ? `?${qs}` : ""}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.auth !== false) headers["x-api-key"] = this.#key;
    let r: Response;
    try {
      r = await this.fetchFn(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new ProprError(0, null, scrub(`${method} ${path}: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (!r.ok) {
      let code: number | null = null;
      let msg = r.statusText;
      try {
        const b = (await r.json()) as { code?: number; message?: string };
        code = b.code ?? null;
        msg = b.message ?? msg;
      } catch {}
      throw new ProprError(r.status, code, scrub(`${method} ${path}: ${r.status}${code ? ` ${code}` : ""} ${msg}`));
    }
    return (await r.json()) as T;
  }

  /** Every page of a list (limit/offset; Propr's default page is 20): until a short page, the reported total, or
   * `until` says the rest is older than needed (lists come newest first). At most `pages` of a hundred; `cut` says rows are missing. One page
   * was not enough: an open order past the first hundred (a held position's stop) made the position look bare.
   * That Propr honours `offset` is not verified, so a row counts once: rows are told apart by the first of `idKeys`
   * they carry (the whole row when they carry none), and a page that brings nothing new ends the walk. An API that
   * ignored `offset` would otherwise hand back the same hundred rows ten times, and a stop counted ten times covers a
   * position it does not. */
  private async all<T extends Record<string, unknown>>(path: string, idKeys: string[], params: Record<string, string | number | undefined> = {}, until?: (r: T) => boolean, pages = MAX_PAGES): Promise<{ rows: T[]; cut: boolean }> {
    const out: T[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < pages; page++) {
      const b = await this.req<Rows<T>>("GET", path, { params: { ...params, limit: PAGE, offset: page * PAGE } });
      const got = rows(b);
      const before = out.length;
      for (const r of got) {
        const k = idKeys.find((x) => r[x] != null);
        const id = k ? `${k}:${String(r[k])}` : JSON.stringify(r);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(r);
      }
      const total = Array.isArray(b) ? undefined : b.total;
      if ((total != null && out.length >= total) || (until && got.length && until(got[got.length - 1]!))) return { rows: out, cut: false };
      if (got.length < PAGE) return { rows: out, cut: false };
      if (out.length === before) break;
    }
    return { rows: out, cut: true };
  }
  /** The whole list, or an error: a missing row must not read as "there is none". */
  private async whole<T extends Record<string, unknown>>(...a: Parameters<ProprClient["all"]>): Promise<T[]> {
    const { rows, cut } = await this.all<T>(...(a as unknown as [string, string[]]));
    if (cut) throw new ProprError(0, null, `GET ${a[0]}: the list is longer than ${rows.length} rows and could not be read whole`);
    return rows;
  }

  health() {
    return this.req<{ status: string }>("GET", "/health", { auth: false });
  }
  healthServices() {
    return this.req<{ core: string }>("GET", "/health/services", { auth: false });
  }
  leverageLimits() {
    return this.req<{ defaultMax: number; overrides?: Record<string, number> }>("GET", "/leverage-limits/effective", { auth: false });
  }
  /** Challenge attempts that can trade (active, or passed and funded). */
  async activeAttempts() {
    return (await this.whole<Record<string, unknown>>("/challenge-attempts", ["attemptId", "id", "accountId"])).filter((a) => TRADABLE.has(String(a.status)));
  }
  /** Balance, margin balance, unrealized P&L... (the SDK's get_account). */
  account(accountId: string) {
    return this.req<Record<string, unknown>>("GET", `/accounts/${encodeURIComponent(accountId)}`);
  }
  /** Today's opening figures: startingBalance, startingIsolatedPositionMargin, date. */
  dailyMetrics(accountId: string) {
    return this.req<Record<string, unknown>>("GET", `/accounts/${encodeURIComponent(accountId)}/daily-metrics`);
  }
  positions(accountId: string) {
    return this.whole<Record<string, string>>(`/accounts/${encodeURIComponent(accountId)}/positions`, ["positionId"], { status: "open" });
  }
  /** The latest orders, and every one still working however old (a held position's stop can be weeks old). */
  async orders(accountId: string, params: Record<string, string | number | undefined> = {}) {
    const path = `/accounts/${encodeURIComponent(accountId)}/orders`;
    const { rows, cut } = await this.all<Record<string, unknown>>(path, ["orderId"], params);
    if (!cut) return rows;
    if (params.status !== undefined) throw new ProprError(0, null, `GET ${path}: the list is longer than ${rows.length} rows and could not be read whole`);
    // More than the pages hold: those still working are asked for by status. Rows past the cut are the oldest only when the
    // list runs newest first; one seen to run the other way is refused.
    const at = (r: Record<string, unknown> | undefined) => Date.parse(String(r?.createdAt ?? ""));
    if (at(rows[0]) < at(rows[rows.length - 1])) throw new ProprError(0, null, `GET ${path}: the list runs oldest first and is too long to read whole`);
    const working = (await Promise.all(WORKING.map((status) => this.whole<Record<string, unknown>>(path, ["orderId"], { ...params, status })))).flat();
    const byId = new Map(rows.map((r) => [r.orderId, r]));
    for (const r of working) byId.set(r.orderId, r);
    return [...byId.values()];
  }
  /** The latest hundred orders, in one request: what an algo asks every few seconds. */
  async recentOrders(accountId: string) {
    return rows(await this.req<Rows<Record<string, unknown>>>("GET", `/accounts/${encodeURIComponent(accountId)}/orders`, { params: { limit: PAGE, offset: 0 } }));
  }
  /** Every order still working, however old. */
  async workingOrders(accountId: string) {
    const path = `/accounts/${encodeURIComponent(accountId)}/orders`;
    return (await Promise.all(WORKING.map((status) => this.whole<Record<string, unknown>>(path, ["orderId"], { status })))).flat();
  }
  /** Trades, newest first; with `since`, only back to that time (the day's realized P&L). A list that stops short of it
   * is an error, as is a page that only repeats the one before (Propr did not go on from `offset`). */
  async trades(accountId: string, since?: number) {
    const path = `/accounts/${encodeURIComponent(accountId)}/trades`;
    const { rows, cut } = await this.all<Record<string, string>>(path, ["tradeId", "id"], {}, since == null ? undefined : (r) => Date.parse(String(r.executedAt ?? r.createdAt ?? "")) < since, TRADE_PAGES);
    if (cut && (since != null || rows.length < TRADE_PAGES * PAGE)) throw new ProprError(0, null, `GET ${path}: more than ${rows.length} trades${since != null ? ` since ${new Date(since).toISOString()}` : ""}, not read whole`);
    return rows;
  }
  marginConfig(accountId: string, asset: string) {
    return this.req<{ configId: string; leverage: string; marginMode: string }>("GET", `/accounts/${encodeURIComponent(accountId)}/margin-config/${encodeURIComponent(asset)}`);
  }
  setLeverage(accountId: string, configId: string, asset: string, leverage: number) {
    return this.req<unknown>("PUT", `/accounts/${encodeURIComponent(accountId)}/margin-config/${encodeURIComponent(configId)}`, {
      body: { exchange: "hyperliquid", asset, marginMode: "cross", leverage },
    });
  }
  /** POST /accounts/{id}/orders/{orderId}/cancel. True when cancelled, false when it was already filled, cancelled or
   * expired (Propr answers 400 then, which is safe to ignore). */
  async cancelOrder(accountId: string, orderId: string): Promise<boolean> {
    try {
      await this.req<unknown>("POST", `/accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(orderId)}/cancel`);
      return true;
    } catch (e) {
      if (e instanceof ProprError && e.status === 400) return false;
      throw e;
    }
  }
  /** POST /accounts/{id}/orders. Several orders need a top-level orderGroupId; one entry per request. */
  async createOrders(accountId: string, body: { orderGroupId?: string; orders: ProprOrderRequest[] }) {
    return rows(await this.req<Rows<Record<string, unknown>>>("POST", `/accounts/${encodeURIComponent(accountId)}/orders`, { body }));
  }
}
