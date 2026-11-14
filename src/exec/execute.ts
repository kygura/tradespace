// The Propr executor: takes a scan report, keeps only the long shots, sizes them against the account and either
// logs the exact order (dry run, the default) or sends it with its stop and take-profit in one bracket (live).
//
// Live needs all three: PROPR_LIVE=true, PROPR_API_KEY and PROPR_ACCOUNT_ID. Anything missing means dry run.
// PROPR_KILL=true stops everything, including dry runs that would read the account.
import type { Fetch } from "../http.ts";
import { settle } from "../http.ts";
import { hlMids } from "../sources/hyperliquid.ts";
import type { Report } from "../types.ts";
import { execConfigFromEnv, type ExecConfig } from "./config.ts";
import { accountReasons, dailyFloor, drawdownFloor, longShotReasons, planOrder } from "./guards.ts";
import { ProprClient, ProprError, proprBaseUrl, scrub, type ProprOrderRequest } from "./propr.ts";
import type { AccountSnapshot, Decision, ExecutionReport, Mode, OpenPosition, OrderPlan } from "./types.ts";
import { ulid } from "./ulid.ts";

type Env = Record<string, string | undefined>;
const truthy = (v: string | undefined) => ["1", "true", "yes", "on"].includes((v ?? "").trim().toLowerCase());
const n = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};
const firstNum = (o: Record<string, unknown> | undefined, keys: string[]) => {
  for (const k of keys) {
    const v = n(o?.[k]);
    if (v != null) return v;
  }
  return null;
};
const utcMidnight = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export function resolveMode(env: Env): { mode: Mode; reason: string } {
  if (truthy(env.PROPR_KILL)) return { mode: "killed", reason: "kill switch on (PROPR_KILL)" };
  const wantLive = env.PROPR_LIVE?.trim().toLowerCase() === "true";
  const key = !!env.PROPR_API_KEY?.trim();
  const acct = !!env.PROPR_ACCOUNT_ID?.trim();
  if (wantLive && key && acct) return { mode: "live", reason: "PROPR_LIVE=true with key and account id" };
  if (wantLive) return { mode: "dry_run", reason: `PROPR_LIVE is on but ${[key ? null : "PROPR_API_KEY", acct ? null : "PROPR_ACCOUNT_ID"].filter(Boolean).join(" and ")} missing` };
  return { mode: "dry_run", reason: key ? "live flag off; account read-only" : "live flag off; no key, simulated account" };
}

/** Propr publishes no start-of-day balance in its API docs. Use the field if the account carries one, otherwise rebuild
 * it from today's realized P&L and fees. Take the highest candidate: a higher anchor means a higher floor, i.e. less room. */
export function estimateDayStart(balance: number, acct: Record<string, unknown>, trades: Array<Record<string, string>>, now: number): number {
  const field = firstNum(acct, ["startOfDayBalance", "dayStartBalance", "dailyStartBalance", "dailyBalance", "sodBalance"]);
  const since = utcMidnight(now);
  let realizedToday = 0;
  for (const t of trades) {
    const at = Date.parse(t.executedAt ?? t.createdAt ?? "");
    if (!(at >= since)) continue;
    realizedToday += (n(t.realizedPnl) ?? 0) - (n(t.fee) ?? 0);
  }
  return Math.max(balance, balance - realizedToday, field ?? 0);
}

function readPositions(rawPos: Array<Record<string, string>>, rawOrders: Array<Record<string, unknown>>): OpenPosition[] {
  const stops = rawOrders.filter((o) => (o.type === "stop_market" || o.type === "stop_limit") && o.reduceOnly === true && ["open", "pending", "partially_filled"].includes(String(o.status)));
  return rawPos
    .filter((p) => (n(p.quantity) ?? 0) !== 0 && p.status !== "closed")
    .map((p) => {
      const qty = Math.abs(n(p.quantity) ?? 0);
      const side = p.positionSide === "short" ? "short" : "long";
      const coin = p.base || p.asset || "?";
      const mine = stops.filter((o) => (o.positionId && o.positionId === p.positionId) || (o.base === coin && o.positionSide === side));
      const covered = mine.reduce((s, o) => s + Math.abs(n(o.quantity) ?? 0), 0);
      // The farthest stop is the worst case; a stop that covers less than the whole position leaves it unprotected.
      const triggers = mine.map((o) => n(o.triggerPrice)).filter((x): x is number => x != null);
      const stop = covered >= qty * 0.99 && triggers.length ? (side === "long" ? Math.min(...triggers) : Math.max(...triggers)) : null;
      return { coin, side, qty, entry: n(p.entryPrice) ?? 0, mark: n(p.markPrice) ?? n(p.entryPrice) ?? 0, stop } as OpenPosition;
    });
}

export async function readAccount(client: ProprClient, env: Env, now: number, leverage: AccountSnapshot["firmLeverage"]): Promise<AccountSnapshot> {
  const attempts = await client.activeAttempts();
  const wanted = env.PROPR_ACCOUNT_ID?.trim();
  const attempt = wanted ? attempts.find((a) => a.accountId === wanted) : attempts[0];
  if (!attempt) throw new Error(wanted ? "PROPR_ACCOUNT_ID is not an active challenge or funded account" : "no active Propr account");
  const accountId = String(attempt.accountId);
  const [acct, pos, orders, trades] = await Promise.all([client.account(accountId), client.positions(accountId), client.orders(accountId), client.trades(accountId)]);
  const balance = firstNum(acct, ["balance"]);
  if (balance == null) throw new Error("account balance missing from Propr's answer");
  const upnl = firstNum(acct, ["totalUnrealizedPnl"]) ?? 0;
  const iso = firstNum(acct, ["isolatedPositionMargin"]) ?? 0;
  const equity = Math.min(...[firstNum(acct, ["marginBalance", "equity"]), balance + upnl + iso].filter((x): x is number => x != null));
  const challenge = (attempt.challenge ?? {}) as Record<string, unknown>;
  const detected = firstNum(attempt, ["initialBalance", "startingBalance", "accountSize"]) ?? firstNum(challenge, ["initialBalance", "startingBalance", "accountSize"]);
  const fromEnv = n(env.PROPR_STARTING_BALANCE?.trim() || undefined);
  if (detected == null && fromEnv == null) throw new Error("starting balance unknown: set PROPR_STARTING_BALANCE");
  const since = utcMidnight(now);
  const entriesToday = orders.filter(
    (o) => (o.type === "market" || o.type === "limit") && o.reduceOnly !== true && Date.parse(String(o.createdAt ?? "")) >= since && o.status !== "rejected",
  ).length;
  return {
    source: "propr",
    accountId,
    startingBalance: Math.max(detected ?? 0, fromEnv ?? 0),
    balance,
    equity,
    dayStartBalance: estimateDayStart(balance, acct, trades, now),
    positions: readPositions(pos, orders),
    entriesToday,
    firmLeverage: leverage,
  };
}

export function simulatedAccount(env: Env, leverage: AccountSnapshot["firmLeverage"]): AccountSnapshot {
  const b = n(env.PROPR_SIM_BALANCE?.trim() || undefined) ?? n(env.PROPR_STARTING_BALANCE?.trim() || undefined) ?? 25_000;
  return { source: "simulated", accountId: null, startingBalance: b, balance: b, equity: b, dayStartBalance: b, positions: [], entriesToday: 0, firmLeverage: leverage };
}

async function firmLeverage(base: string, f: Fetch, cfg: ExecConfig): Promise<AccountSnapshot["firmLeverage"]> {
  const r = await settle(
    (async () => {
      const res = await f(`${base}/leverage-limits/effective`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(String(res.status));
      return (await res.json()) as { defaultMax: number; overrides?: Record<string, number> };
    })(),
  );
  if (!r.ok || !(r.value.defaultMax > 0)) return cfg.firm.fallbackLeverage;
  // What Propr answers, capped at 10x; our own maxLeverage (3x) sits under it anyway.
  return { defaultMax: Math.min(r.value.defaultMax, 10), overrides: r.value.overrides ?? {} };
}

/** The bracket: market entry plus reduce-only stop and take-profit, one request, one orderGroupId. */
export function bracketRequest(plan: OrderPlan, accountId: string, seed: string, now: number): { orderGroupId: string; orders: ProprOrderRequest[] } {
  const long = plan.side === "long";
  const common = { accountId, exchange: "hyperliquid" as const, positionSide: plan.side, productType: "perp" as const, asset: plan.coin, base: plan.coin, quote: "USDC" as const, quantity: String(plan.qty), closePosition: false };
  return {
    orderGroupId: ulid(now, `${seed}:group`),
    orders: [
      { ...common, intentId: ulid(now, `${seed}:entry`), type: "market", side: long ? "buy" : "sell", timeInForce: "IOC", reduceOnly: false },
      { ...common, intentId: ulid(now, `${seed}:stop`), type: "stop_market", side: long ? "sell" : "buy", timeInForce: "GTC", triggerPrice: String(plan.stop), reduceOnly: true },
      { ...common, intentId: ulid(now, `${seed}:tp`), type: "take_profit_market", side: long ? "sell" : "buy", timeInForce: "GTC", triggerPrice: String(plan.target), reduceOnly: true },
    ],
  };
}

async function placeLive(client: ProprClient, a: AccountSnapshot, plan: OrderPlan, req: ReturnType<typeof bracketRequest>): Promise<Pick<Decision, "status" | "reasons" | "result">> {
  const accountId = a.accountId!;
  // Margin: cross, with leverage high enough for the notional but never above our cap.
  const needed = Math.max(1, Math.ceil(plan.notionalUsd / Math.max(1, a.equity)));
  const mc = await client.marginConfig(accountId, plan.coin);
  if ((n(mc.leverage) ?? 0) < needed || mc.marginMode !== "cross") await client.setLeverage(accountId, mc.configId, plan.coin, needed);

  const out = await client.createOrders(accountId, req);
  const byIntent = new Map(out.map((o) => [String(o.intentId), o]));
  const result = req.orders.map((o) => {
    const r = byIntent.get(o.intentId);
    return { type: o.type, orderId: r?.orderId as string | undefined, status: r?.status as string | undefined };
  });
  const [entry, stop, tp] = result;
  if (!entry?.status || entry.status === "rejected" || entry.status === "cancelled" || entry.status === "expired") {
    return { status: "failed", reasons: [`entry not filled (${entry?.status ?? "no answer"})`], result };
  }
  const stopOk = stop?.status && !["rejected", "cancelled", "expired"].includes(stop.status);
  if (!stopOk) {
    // A position without its stop is never left open: close it at market straight away.
    const close: ProprOrderRequest = { ...req.orders[0]!, intentId: ulid(Date.now(), `${req.orderGroupId}:emergency-close`), side: plan.side === "long" ? "sell" : "buy", reduceOnly: true, closePosition: true };
    const c = await settle(client.createOrders(accountId, { orders: [close] }));
    return {
      status: "failed",
      reasons: [c.ok ? "stop was refused, position closed at market" : `stop was refused and the emergency close failed (${c.error}): CLOSE ${plan.coin} BY HAND`],
      result,
    };
  }
  const reasons = tp?.status && !["rejected", "cancelled", "expired"].includes(tp.status) ? [] : ["take-profit was refused; stop is in place"];
  return { status: "placed", reasons, result };
}

export async function runExecutor(opts: { report: Report; env: Env; fetch?: Fetch; now?: number; cfg?: ExecConfig }): Promise<ExecutionReport> {
  const env = opts.env;
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const cfg = opts.cfg ?? execConfigFromEnv(env);
  const { mode, reason } = resolveMode(env);
  const rep: ExecutionReport = { mode, modeReason: reason, at: new Date(now).toISOString(), decisions: [] };

  const screened = opts.report.ideas.map((i) => ({ i, why: longShotReasons(i, opts.report.features[i.coin], cfg) }));
  const shots = screened.filter((x) => !x.why.length).map((x) => x.i);
  for (const x of screened) if (x.why.length) rep.decisions.push({ coin: x.i.coin, side: x.i.side, setup: x.i.setup, status: "skipped", reasons: x.why });
  if (mode === "killed") {
    for (const i of shots) rep.decisions.push({ coin: i.coin, side: i.side, setup: i.setup, status: "skipped", reasons: ["kill switch on"] });
    return rep;
  }
  if (!shots.length) return rep;

  let base: string;
  try {
    base = proprBaseUrl(env.PROPR_API_URL);
  } catch (e) {
    rep.halted = e instanceof Error ? e.message : String(e);
    return rep;
  }
  const key = env.PROPR_API_KEY?.trim() ?? "";
  const client = key ? new ProprClient(key, base, f) : null;

  let account: AccountSnapshot;
  try {
    if (mode === "live") {
      const [h, s] = await Promise.all([client!.health(), client!.healthServices()]);
      if (h.status !== "OK" || s.core !== "OK") throw new Error(`Propr health ${h.status}/${s.core}`);
    }
    const lev = await firmLeverage(base, f, cfg);
    account = client ? await readAccount(client, env, now, lev) : simulatedAccount(env, lev);
  } catch (e) {
    rep.halted = scrub(`account not readable, nothing sent: ${e instanceof ProprError || e instanceof Error ? e.message : String(e)}`);
    return rep;
  }
  rep.account = {
    source: account.source,
    startingBalance: account.startingBalance,
    balance: account.balance,
    equity: account.equity,
    dayStartBalance: account.dayStartBalance,
    dailyFloor: Math.round(dailyFloor(account, cfg) * 100) / 100,
    drawdownFloor: Math.round(drawdownFloor(account, cfg) * 100) / 100,
    openPositions: account.positions.length,
    entriesToday: account.entriesToday,
  };

  const mids = await settle(hlMids(f));
  if (!mids.ok) {
    rep.halted = `no live Hyperliquid price (${mids.error}), nothing sent`;
    return rep;
  }

  let sent = 0;
  for (const idea of shots) {
    const d: Decision = { coin: idea.coin, side: idea.side, setup: idea.setup, status: "skipped", reasons: [] };
    rep.decisions.push(d);
    const acctWhy = accountReasons(account, cfg);
    if (sent >= cfg.filter.maxPerRun) acctWhy.push(`run cap of ${cfg.filter.maxPerRun} order reached`);
    if (acctWhy.length) {
      d.reasons = acctWhy;
      continue;
    }
    const sz = opts.report.sizeDecimals?.[idea.coin];
    if (sz == null || !opts.report.features[idea.coin]) {
      d.reasons = ["size decimals unknown for the coin"];
      continue;
    }
    const { plan, reasons } = planOrder({ idea, features: opts.report.features[idea.coin]!, livePx: mids.value[idea.coin] ?? NaN, szDecimals: sz, account, cfg });
    d.plan = plan;
    if (reasons.length || !plan) {
      d.reasons = reasons;
      continue;
    }
    const seed = `${account.accountId ?? "sim"}:${idea.coin}:${idea.side}:${idea.setup}:${opts.report.generatedAt}`;
    const req = bracketRequest(plan, account.accountId ?? "<your account id>", seed, now);
    d.request = req;
    if (mode !== "live") {
      d.status = "would_place";
    } else {
      try {
        Object.assign(d, await placeLive(client!, account, plan, req));
      } catch (e) {
        d.status = "failed";
        d.reasons = [scrub(e instanceof Error ? e.message : String(e))];
      }
    }
    if (d.status === "placed" || d.status === "would_place") {
      sent++;
      account = { ...account, entriesToday: account.entriesToday + 1, positions: [...account.positions, { coin: plan.coin, side: plan.side, qty: plan.qty, entry: plan.entry, mark: plan.entry, stop: plan.stop }] };
    }
  }
  return rep;
}
