// The detectors (docs/onchain.md): which outsized taker orders on Hyperliquid look like someone positioning ahead of news,
// and how strongly. Pure: the listener (listener.ts) fetches the address's state and hands it in.
//
// A candidate is a taker order, or one address's taker flow on a coin over `flowWindow`, at or above the coin's own
// p99.9 (doubled in a quiet hour). It becomes an alert only when it opens risk and passes the exclusions:
//   whale_open         the position after the fills is on the order's side, at least `oiShare` of the coin's open
//                      interest (`oiShareHip3` on HIP-3), and most of the flow opened or added (fills `dir`);
//   lev_conviction     position value over account value at least `levMin`, position at least `levOiShare` of OI;
//                      a liquidation closer than `liqRanges` 1h ranges is one more step;
//   fresh_wallet       first ledger entry younger than `freshAge`, fewer than `freshFills` fills in 7d, or no trade on
//                      this coin in 7d before this flow;
//   deposit_then_open  money in (deposit, send, transfer) within `depositWindow` before the first opening fill, at least
//                      `depositMarginShare` of the position's margin; the largest sender is kept as the funder;
//   hip3_offhours      a HIP-3 market while the US cash session is closed; a calendar event within `eventWindow` is
//                      one more step;
//   wallet_cluster     `clusterWallets` flagged wallets, same coin and side, within `clusterWindow`, two of them fresh
//                      or funded by the same address (clusterOf, over the alerts already recorded).
// Exclusions: vaults (HLP), sub-accounts of an excluded master, addresses whose 7d fills hit the API's 2000 cap (market
// makers), addresses that took both sides of the coin within the flow window, and the operator's list.
// Severity: whale_open alone is low; each other check (and each extra step) adds one; high needs two besides it.
import type { Check, OnchainConfig } from "./config.ts";
import { ms } from "./config.ts";
import type { Side } from "./aggregate.ts";
import type { Severity } from "../watch/types.ts";

export type Fill = { coin: string; dir: string; px: number; sz: number; time: number; side: "A" | "B" };
export type Inflow = { time: number; usd: number; from: string | null };
export type Position = { szi: number; positionValue: number; leverage: number; liquidationPx: number | null; entryPx: number };

export type Enrichment = {
  role: string;
  master: string | null;
  /** The address's position on the candidate's coin, or null when flat. */
  position: Position | null;
  accountValue: number;
  /** Fills over the last 7d, newest first as the API returns them; `capped` when the API's 2000 limit was hit. */
  fills: Fill[];
  capped: boolean;
  /** The first ledger entry ever, when it was looked up (only when the fills point to a fresh wallet). */
  firstLedgerAt: number | null;
  inflows: Inflow[];
};

export type Market = { oi: number; mark: number; hip3: boolean; range1h: number | null; usOpen: boolean; eventNear: boolean };
export type Candidate = { coin: string; address: string; side: Side; flow: number; t: number; px: number; gate: number };

export type Verdict = {
  checks: Check[];
  severity: Severity;
  /** Why the candidate was dropped, when it was. */
  dropped?: string;
  facts: Record<string, number | string | boolean | null>;
};

export const isOpening = (dir: string, side: Side) => (side === "long" ? dir === "Open Long" || dir === "Short > Long" : dir === "Open Short" || dir === "Long > Short");

/** Why an address is not informative, or null. */
export function excluded(addr: string, e: Pick<Enrichment, "role" | "master" | "fills" | "capped">, coin: string, now: number, cfg: OnchainConfig, marked: ReadonlySet<string>): string | null {
  if (marked.has(addr)) return "on the exclusion list";
  if (e.role === "vault") return "a vault";
  if (e.role === "subAccount" && e.master && marked.has(e.master.toLowerCase())) return "a sub-account of an excluded address";
  if (e.capped) return "a market maker (7d fills hit the API's cap)";
  const since = now - ms(cfg.flowWindow);
  const recent = e.fills.filter((f) => f.coin === coin && f.time >= since);
  const buy = recent.filter((f) => f.side === "B").reduce((s, f) => s + f.px * f.sz, 0);
  const sell = recent.filter((f) => f.side === "A").reduce((s, f) => s + f.px * f.sz, 0);
  if (buy > 0 && sell > 0 && Math.min(buy, sell) >= 0.3 * Math.max(buy, sell)) return "took both sides of the coin within the flow window";
  return null;
}

/** NYSE cash session (9:30 to 16:00 New York, Monday to Friday; holidays not modelled). */
export function usCashOpen(t: number): boolean {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t));
  const get = (k: string) => p.find((x) => x.type === k)?.value ?? "";
  if (get("weekday") === "Sat" || get("weekday") === "Sun") return false;
  const m = Number(get("hour")) * 60 + Number(get("minute"));
  return m >= 570 && m < 960;
}

const RANKED: Severity[] = ["low", "medium", "high"];

/** The detectors over one candidate. Null when whale_open fails (nothing to record). Pure. */
export function evaluate(c: Candidate, e: Enrichment, m: Market, cfg: OnchainConfig, marked: ReadonlySet<string>, now: number): Verdict | null {
  const drop = excluded(c.address, e, c.coin, now, cfg, marked);
  if (drop) return { checks: [], severity: "low", dropped: drop, facts: {} };
  const p = e.position;
  if (!p || p.szi === 0 || (p.szi > 0 ? "long" : "short") !== c.side) return null;
  const oiUsd = m.oi * m.mark;
  const share = oiUsd > 0 ? p.positionValue / oiUsd : 0;
  if (share < (m.hip3 ? cfg.oiShareHip3 : cfg.oiShare)) return null;
  const since = now - ms(cfg.flowWindow);
  const flowFills = e.fills.filter((f) => f.coin === c.coin && f.time >= since);
  const total = flowFills.reduce((s, f) => s + f.px * f.sz, 0);
  const opening = flowFills.filter((f) => isOpening(f.dir, c.side));
  const openUsd = opening.reduce((s, f) => s + f.px * f.sz, 0);
  if (!(total > 0) || openUsd < 0.5 * total) return null;

  const checks: Check[] = ["whale_open"];
  let steps = 0;
  const lev = e.accountValue > 0 ? p.positionValue / e.accountValue : null;
  const facts: Verdict["facts"] = { positionUsd: Math.round(p.positionValue), oiShare: +share.toFixed(5), flowUsd: Math.round(c.flow), openUsd: Math.round(openUsd), gateUsd: Math.round(c.gate), accountUsd: Math.round(e.accountValue), lev: lev == null ? null : +lev.toFixed(2), entryPx: p.entryPx, liqPx: p.liquidationPx, role: e.role };
  if (lev != null && lev >= cfg.levMin && share >= cfg.levOiShare) {
    checks.push("lev_conviction");
    if (p.liquidationPx && m.range1h && Math.abs(m.mark - p.liquidationPx) < cfg.liqRanges * m.range1h) {
      steps++;
      facts.liqNear = true;
    }
  }
  const before = e.fills.filter((f) => f.coin === c.coin && f.time < since);
  const fresh = e.firstLedgerAt != null && now - e.firstLedgerAt < ms(cfg.freshAge) ? "young ledger" : !e.capped && e.fills.length < cfg.freshFills ? "few fills" : before.length === 0 ? "new to the coin" : null;
  if (fresh) {
    checks.push("fresh_wallet");
    facts.freshWhy = fresh;
  }
  const firstOpen = opening.length ? Math.min(...opening.map((f) => f.time)) : null;
  if (firstOpen != null) {
    const ins = e.inflows.filter((x) => x.time <= firstOpen && x.time >= firstOpen - ms(cfg.depositWindow));
    const inUsd = ins.reduce((s, x) => s + x.usd, 0);
    const margin = p.leverage > 0 ? p.positionValue / p.leverage : p.positionValue;
    if (inUsd > 0 && inUsd >= cfg.depositMarginShare * margin) {
      checks.push("deposit_then_open");
      facts.inflowUsd = Math.round(inUsd);
      const top = [...ins].sort((a, z) => z.usd - a.usd)[0];
      facts.funder = top?.from ?? null;
    }
  }
  if (m.hip3 && !m.usOpen) {
    checks.push("hip3_offhours");
    if (m.eventNear) {
      steps++;
      facts.eventNear = true;
    }
  }
  return { checks, severity: severityOf(checks.length - 1 + steps), facts };
}

export const severityOf = (others: number): Severity => RANKED[Math.min(2, Math.max(0, others))]!;

export type ClusterMember = { address: string; coin: string; side: Side; t: number; checks: readonly Check[]; funder: string | null };

/** Whether `a` completes a cluster with recent alerts: `clusterWallets` distinct addresses on the same coin and side
 * within `clusterWindow`, two fresh or sharing a funder. Returns the addresses, or null. Pure. */
export function clusterOf(a: ClusterMember, recent: readonly ClusterMember[], cfg: OnchainConfig): string[] | null {
  const win = ms(cfg.clusterWindow);
  const peers = recent.filter((x) => x.coin === a.coin && x.side === a.side && x.address !== a.address && Math.abs(a.t - x.t) <= win);
  const byAddr = new Map<string, ClusterMember>([[a.address, a]]);
  for (const x of peers) if (!byAddr.has(x.address)) byAddr.set(x.address, x);
  if (byAddr.size < cfg.clusterWallets) return null;
  const all = [...byAddr.values()];
  const freshN = all.filter((x) => x.checks.includes("fresh_wallet")).length;
  const funders = new Map<string, number>();
  for (const x of all) if (x.funder) funders.set(x.funder, (funders.get(x.funder) ?? 0) + 1);
  if (freshN >= 2 || [...funders.values()].some((n) => n >= 2)) return all.map((x) => x.address);
  return null;
}
