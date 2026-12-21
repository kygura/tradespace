// Reads the Propr account and mirrors its positions into the journal. Read-only: it uses only Propr's GET endpoints
// (account, positions, orders, trades, leverage limits) and never places, changes or cancels anything.
import { estimateDayStart, firmLeverage } from "../exec/execute.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { OPEN_ORDER_STATUSES, ProprClient, pickAttempt, proprBaseUrl, scrub } from "../exec/propr.ts";
import type { Fetch } from "../http.ts";
import type { GateStamp, ProprLive, Trade } from "./engine.ts";
import { newId } from "./util.ts";

const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const first = (o: Record<string, unknown> | undefined, keys: string[]) => {
  for (const k of keys) {
    const v = n(o?.[k]);
    if (v != null) return v;
  }
  return null;
};

export type LivePosition = { key: string; coin: string; side: "long" | "short"; qty: number; entry: number; mark: number; stop: number | null; target: number | null; opened: string | null };

/** Only the reads this app needs, so nothing else on the client can be reached from here. */
type ReadOnlyPropr = Pick<ProprClient, "activeAttempts" | "account" | "positions" | "orders" | "trades">;

/** How far back the sync needs the account's trades: to the start of the UTC day (the day-start balance) and to the
 * opening of the oldest journal row still open on Propr (its closing fills). Undefined when such a row has no usable
 * opening time: then every trade the reader can page is read, as before. */
export function fillsSince(trades: Trade[], now: number): number | undefined {
  const d = new Date(now);
  let since = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const t of trades) {
    if (t.account !== "propr" || t.status !== "open" || !t.propr_key) continue;
    const opened = Date.parse(t.opened ?? "");
    if (!Number.isFinite(opened)) return undefined;
    since = Math.min(since, opened);
  }
  return since;
}

/** Open positions with the stop and target their resting reduce-only orders give: the farthest stop when stops cover
 * the whole position (null otherwise: a partial stop leaves it unprotected), the farthest take-profit. Shared by the
 * journal sync and the desk's position alerts (src/desk/position-alerts.ts). */
export function toLivePositions(pos: Array<Record<string, unknown>>, orders: Array<Record<string, unknown>>): LivePosition[] {
  const live = orders.filter((o) => o.reduceOnly === true && OPEN_ORDER_STATUSES.includes(String(o.status)));
  return pos
    .filter((p) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed")
    .map((p) => {
      const qty = Math.abs(n(p.quantity) ?? 0);
      const side = p.positionSide === "short" ? "short" : "long";
      const coin = String(p.base || p.asset || "?").toUpperCase();
      const mine = live.filter((o) => (o.positionId && o.positionId === p.positionId) || (String(o.base ?? o.asset).toUpperCase() === coin && o.positionSide === side));
      const trig = (types: string[]) => mine.filter((o) => types.includes(String(o.type))).map((o) => ({ px: n(o.triggerPrice) ?? n(o.price), qty: Math.abs(n(o.quantity) ?? 0) })).filter((x): x is { px: number; qty: number } => x.px != null);
      const stops = trig(["stop_market", "stop_limit"]);
      const tps = trig(["take_profit_market", "take_profit_limit"]);
      const covered = stops.reduce((s, x) => s + x.qty, 0);
      // The farthest stop is the worst case; a stop covering less than the whole position leaves it unprotected.
      const stop = stops.length && (covered >= qty * 0.99 || stops.some((x) => x.qty === 0)) ? (side === "long" ? Math.min(...stops.map((x) => x.px)) : Math.max(...stops.map((x) => x.px))) : null;
      const target = tps.length ? (side === "long" ? Math.max(...tps.map((x) => x.px)) : Math.min(...tps.map((x) => x.px))) : null;
      const entry = n(p.entryPrice) ?? 0;
      return { key: String(p.positionId ?? `${coin}:${side}`), coin, side, qty, entry, mark: n(p.markPrice) ?? entry, stop, target, opened: (p.createdAt || p.openedAt || null) as string | null };
    });
}

/** `since` bounds the trades read (see fillsSince); without it every page is walked. The journal mirrors one account (its
 * rows and live block hold no account id): `only` names it by its full Propr id, else the first active one. */
export async function readPropr(env: Record<string, string | undefined>, now: number, since?: number, f: Fetch = fetch, only?: string): Promise<{ live: ProprLive; positions: LivePosition[]; fills: Array<Record<string, unknown>> }> {
  const key = env.PROPR_API_KEY?.trim();
  if (!key) throw new Error("PROPR_API_KEY is not set");
  const base = proprBaseUrl(env.PROPR_API_URL);
  const client: ReadOnlyPropr = new ProprClient(key, base, f);
  try {
    const attempts = await client.activeAttempts();
    const wanted = only?.trim();
    const attempt = pickAttempt(attempts, wanted);
    if (!attempt) throw new Error(wanted ? `${wanted} is not an active Propr account` : "no active Propr account");
    const accountId = String(attempt.accountId);
    const [acct, pos, orders, trades, lev] = await Promise.all([
      client.account(accountId),
      client.positions(accountId),
      client.orders(accountId),
      client.trades(accountId, since),
      firmLeverage(base, f, DEFAULT_EXEC),
    ]);
    const balance = first(acct, ["balance"]);
    if (balance == null) throw new Error("account balance missing from Propr's answer");
    const upnl = first(acct, ["totalUnrealizedPnl"]) ?? 0;
    const iso = first(acct, ["isolatedPositionMargin"]) ?? 0;
    const equity = Math.min(...[first(acct, ["marginBalance", "equity"]), balance + upnl + iso].filter((x): x is number => x != null));
    const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
    const start = first(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? first(challenge, ["initialBalance", "startingBalance", "accountSize"]) ?? n(env.PROPR_STARTING_BALANCE);
    if (start == null) throw new Error("starting balance unknown: set PROPR_STARTING_BALANCE");

    const positions = toLivePositions(pos, orders);
    let risk = 0;
    const unprotected: string[] = [];
    for (const p of positions) {
      if (p.stop == null) {
        unprotected.push(p.coin);
        continue;
      }
      risk += Math.max(0, p.side === "long" ? p.mark - p.stop : p.stop - p.mark) * p.qty;
    }
    return {
      live: {
        readAt: new Date(now).toISOString(),
        accountId,
        startingBalance: start,
        balance,
        equity,
        dayStartBalance: estimateDayStart(balance, acct, trades, now),
        openRiskUsd: unprotected.length ? Infinity : risk,
        unprotected,
        firmLeverage: lev,
      },
      positions,
      fills: trades,
    };
  } catch (e) {
    throw new Error(scrub(e instanceof Error ? e.message : String(e)));
  }
}

/** What the sync changes in the journal: new rows for positions it hasn't seen, live stop and target on open rows, and
 * closes for rows whose position is gone. `gate` judges a new row as of now (it is already on the exchange, so a BLOCK
 * marks it as entered against the gate rather than refusing it). */
export function mergePositions(
  trades: Trade[],
  positions: LivePosition[],
  fills: Array<Record<string, unknown>>,
  startingBalance: number,
  now: number,
  gate: (t: Trade) => GateStamp,
): { added: string[]; updated: string[]; closed: string[] } {
  const res = { added: [] as string[], updated: [] as string[], closed: [] as string[] };
  const iso = new Date(now).toISOString();
  const riskPct = (p: LivePosition) => (p.stop == null ? null : Math.round(((p.qty * Math.abs(p.entry - p.stop)) / startingBalance) * 100 * 1000) / 1000);
  for (const p of positions) {
    let row = trades.find((t) => t.account === "propr" && t.propr_key === p.key && t.status === "open");
    // A row he logged himself for the same coin and side in the last day becomes this position's row.
    row ??= trades.find((t) => t.account === "propr" && !t.propr_key && (t.status === "open" || t.status === "planned") && t.pair === p.coin && t.side === p.side && now - (Date.parse(t.opened ?? "") || 0) < 86_400_000);
    if (row) {
      const before = JSON.stringify([row.entry, row.stop, row.target, row.status]);
      row.propr_key = p.key;
      row.status = "open";
      row.entry = p.entry;
      if (p.stop != null) row.stop = p.stop;
      if (p.target != null) row.target = p.target;
      row.risk_pct = riskPct(p) ?? row.risk_pct;
      if (JSON.stringify([row.entry, row.stop, row.target, row.status]) !== before) res.updated.push(p.coin);
      continue;
    }
    const t: Trade = {
      id: newId(),
      account: "propr",
      pair: p.coin,
      side: p.side,
      order: null,
      entry: p.entry,
      stop: p.stop,
      target: p.target,
      risk_pct: riskPct(p),
      leverage: null,
      status: "open",
      exit: null,
      result_pct: null,
      opened: p.opened && Number.isFinite(Date.parse(p.opened)) ? p.opened : iso,
      closed: null,
      source: "propr",
      propr_key: p.key,
      line: "",
      note: "",
      gate: null,
    };
    t.gate = gate(t);
    trades.push(t);
    res.added.push(p.coin);
  }
  const liveKeys = new Set(positions.map((p) => p.key));
  for (const t of trades) {
    if (t.account !== "propr" || t.status !== "open" || !t.propr_key || liveKeys.has(t.propr_key)) continue;
    // Closing fills: same coin, after it opened, carrying realized P&L.
    const since = Date.parse(t.opened ?? "") || 0;
    const mine = fills.filter((f) => String(f.base ?? f.asset ?? "").toUpperCase() === t.pair && (Date.parse(String(f.executedAt ?? f.createdAt ?? "")) || 0) >= since && (n(f.realizedPnl) ?? 0) !== 0);
    const qty = mine.reduce((s, f) => s + Math.abs(n(f.quantity) ?? 0), 0);
    const exit = qty > 0 ? mine.reduce((s, f) => s + Math.abs(n(f.quantity) ?? 0) * (n(f.price) ?? 0), 0) / qty : null;
    const pnl = mine.reduce((s, f) => s + (n(f.realizedPnl) ?? 0) - Math.abs(n(f.fee) ?? 0), 0);
    const lastAt = mine.map((f) => Date.parse(String(f.executedAt ?? f.createdAt ?? ""))).filter(Number.isFinite);
    t.status = "closed";
    t.exit = exit;
    t.result_pct = mine.length ? Math.round((pnl / startingBalance) * 100 * 1000) / 1000 : null;
    t.closed = lastAt.length ? new Date(Math.max(...lastAt)).toISOString() : iso;
    res.closed.push(t.pair);
  }
  return res;
}
