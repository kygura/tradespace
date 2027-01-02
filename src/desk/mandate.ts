// A mandate: what the owner lets the routine's own plans do on one account, until a day and within a loss budget. A plan
// the checker keeps arms itself inside a live one (inbox-run.ts); with none, everything waits for the owner as before.
// Only the owner writes it, on the server's own shell (mandate-cli.ts): no agent tool or route does.
import { KeyStore } from "../core/auth.ts";
import type { AccountMode } from "../engine/modes.ts";
import type { Kv } from "../journal/store.ts";
import { switchesFromEnv } from "../orders/state.ts";
import { readInboxState } from "./inbox.ts";
import type { AccountView } from "./inbox.ts";

export const MANDATES_KEY = "desk:mandates";
/** Account figures older than this are unknown, and an unknown budget arms nothing. The desk writes them every 5m. */
export const STATE_MAX_MS = 15 * 60_000;
const DAY = 86_400_000;

export interface Mandate {
  coins: string[];
  /** The last day, YYYY-MM-DD, to the end of that day in UTC. */
  until: string;
  /** What the account may lose from `equityAtSet` before nothing more opens, in dollars. */
  lossUsd: number;
  maxRiskPct: number;
  maxOpenTrades: number;
  /** The account's equity when the owner wrote it, and when that was. */
  equityAtSet: number;
  setAt: string;
}
export type Mandates = Record<string, Mandate>;

export interface MandateView {
  account: string;
  mode: AccountMode;
  coins: string[];
  until: string;
  maxRiskPct: number;
  maxOpenTrades: number;
  openTrades: number;
  /** Null: the account's equity can't be read now. */
  lossLeftUsd: number | null;
  setAt: string;
  /** May a plan arm or open under it now. */
  live: boolean;
  /** Why not. */
  why: string | null;
  /** It will not come back by itself (ended or spent), unlike a stop or an unread account. */
  over: boolean;
}

export const endOf = (m: Pick<Mandate, "until">): number => Date.parse(m.until) + DAY;

/** A mandate as the owner typed it, or an error naming what is wrong. Nothing has a default. */
export function cleanMandate(raw: Record<string, unknown>, equity: number, now: number): Mandate {
  const coins = [...new Set((Array.isArray(raw.coins) ? raw.coins : String(raw.coins ?? "").split(",")).map((c) => String(c).trim().toUpperCase()).filter(Boolean))];
  if (!coins.length || coins.length > 30 || coins.some((c) => !/^[A-Z0-9:]{1,20}$/.test(c))) throw new Error("coins: 1 to 30, written like BTC,ETH");
  const until = String(raw.until ?? ""), t = Date.parse(until);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== until || now >= t + DAY) throw new Error("until: today or later, as YYYY-MM-DD");
  const num = (k: string, max: number) => {
    const n = Number(raw[k]);
    if (!(n > 0 && n <= max)) throw new Error(`${k}: above 0 and up to ${max}`);
    return n;
  };
  const maxOpenTrades = num("maxOpenTrades", 20);
  if (!Number.isInteger(maxOpenTrades)) throw new Error("maxOpenTrades: a whole number");
  if (!(equity > 0)) throw new Error("the account's equity isn't known: start the desk and wait for it to read the account");
  return { coins, until, lossUsd: num("lossUsd", 1_000_000), maxRiskPct: num("maxRiskPct", 10), maxOpenTrades, equityAtSet: equity, setAt: new Date(now).toISOString() };
}

export async function readMandates(kv: Kv): Promise<Mandates> {
  const v = await kv.get(MANDATES_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Mandates) : {};
}

/** Write one account's mandate as the owner typed it, counting its loss budget from the equity the desk read last. The
 * owner's shell (mandate-cli.ts) and signed-in session (journal/app.ts) are the only callers. */
export async function setMandate(kv: Kv, account: string, raw: Record<string, unknown>, now: number): Promise<Mandate> {
  const state = await readInboxState(kv);
  const a = state.accounts.find((x) => x.id === account);
  if (!a || !state.at || now - Date.parse(state.at) > STATE_MAX_MS) throw new Error(`no fresh read of ${account || "that account"}; the desk lists: ${state.accounts.map((x) => x.id).join(", ") || "none"}`);
  const m = cleanMandate(raw, a.equity ?? 0, now);
  await kv.set(MANDATES_KEY, { ...(await readMandates(kv)), [account]: m });
  return m;
}

export async function endMandate(kv: Kv, account: string): Promise<void> {
  const { [account]: gone, ...left } = await readMandates(kv);
  if (!gone) throw new Error(`${account} has no mandate`);
  await kv.set(MANDATES_KEY, left);
}

/** Why nothing new may open at all now: the kill switch, the desk's pause or a pause on agents. */
export async function stoppedWhy(kv: Kv, env: Record<string, string | undefined>): Promise<string | null> {
  if (switchesFromEnv(env).killed) return "the kill switch is on (PROPR_KILL)";
  if (((await kv.get("desk:settings")) as { settings?: { paused?: unknown } } | null)?.settings?.paused === true) return "the desk is paused";
  const p = await new KeyStore(kv).paused();
  return p.all || p.routine ? "the routine is paused" : null;
}

/** Each mandate against its account as read at `at`. Pure. */
export function viewMandates(
  mandates: Mandates,
  modes: Record<string, string>,
  accounts: ReadonlyArray<Pick<AccountView, "id" | "enabled" | "equity" | "openPositions" | "pendingTickets" | "openTrades">>,
  o: { now: number; at: string | null; stopped: string | null },
): MandateView[] {
  const fresh = !!o.at && o.now - Date.parse(o.at) <= STATE_MAX_MS;
  return Object.entries(mandates).map(([account, m]) => {
    const a = accounts.find((x) => x.id === account);
    const equity = fresh ? (a?.equity ?? null) : null;
    const lossLeftUsd = equity == null ? null : Math.max(0, Math.round((m.lossUsd - Math.max(0, m.equityAtSet - equity)) * 100) / 100);
    const ended = !(o.now < endOf(m)) ? `it ended on ${m.until}` : lossLeftUsd === 0 ? "its loss budget is used up" : null;
    const why = ended ?? o.stopped ?? (!a?.enabled ? "the account is not on the desk's list" : lossLeftUsd == null ? "the account's equity can't be read now" : null);
    const mode = modes[account] === "approve" || modes[account] === "auto" ? (modes[account] as AccountMode) : "dry";
    return { account, mode, coins: m.coins, until: m.until, maxRiskPct: m.maxRiskPct, maxOpenTrades: m.maxOpenTrades, openTrades: a ? (a.openTrades ?? a.openPositions + a.pendingTickets) : 0, lossLeftUsd, setAt: m.setAt, live: !why, why, over: !!ended };
  });
}
