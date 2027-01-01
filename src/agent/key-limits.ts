// What a key may do inside what its account may do: the coins it may touch, the most it may risk on one trade and how
// many entries a day it may ask for. Checked once here for every tool, before it runs (src/agent/api.ts invoke). This can
// only refuse a call or lower its risk. Whatever passes still meets every check of the account, so no limit on a key
// can ever allow what the account doesn't.
import { KeyStore, type KeyView } from "../core/auth.ts";
import { activeAlgos } from "../algo/store.ts";
import { readInbox, type ManualSetup } from "../desk/inbox.ts";
import { GUARD_KEY, cleanGuard } from "../guard/propr-guard.ts";
import type { Kv } from "../journal/store.ts";
import type { Tool } from "./tools.ts";

export type KeyLimits = {
  coins?: string[]; maxRiskPct?: number; entriesPerDay?: number;
  /** The last day it may open anything, YYYY-MM-DD, to the end of that day in UTC. */
  until?: string;
};

/** Is the key's end date past? */
export const isOver = (l: KeyLimits | undefined, now: number): boolean => l?.until != null && !(now < Date.parse(l.until) + DAY);

/** Where a tool names its coin. Every tool that writes is listed (test/key-limits.test.ts); one that isn't is refused. */
export const COIN_AT: Record<string, "symbol" | "coin" | "setup" | "algo" | "review" | "none"> = {
  propr_place_ladder: "symbol", propr_place_order: "symbol", propr_place_algo: "symbol", propr_cancel: "symbol", propr_close: "symbol", propr_set_exits: "symbol", propr_trailing_stop: "symbol", propr_standing_add: "symbol", propr_standing_remove: "none",
  propr_algo_action: "algo", propr_paper_reset: "none", desk_mode_set: "none", guard_upkeep_verdict: "review",
  setup_submit: "coin", trade_log: "coin", conjecture_submit: "coin",
  setup_update: "setup", setup_annotate: "setup", setup_read: "setup", plan_check: "setup", setup_hold: "setup", setup_release: "setup", setup_arm: "setup", setup_cancel: "setup",
  trade_fill: "setup", trade_close: "setup", conjecture_request: "setup", conjecture_different: "setup",
  ask_tool: "none", ask_answer: "none", relay_save: "none", thesis_revise: "none", desk_frame_write: "none", desk_research_check: "none", timeframe_write: "none", signals_ack: "none", goal_create: "none", goal_revise: "none", plan_write: "coin", plan_revise: "none", line_add: "coin", line_remove: "none",
  journal_add_entry: "none", journal_update_entry: "none", journal_link_trade: "none", case_review: "none",
};
const PLACES = new Set(["propr_place_ladder", "propr_place_order", "propr_place_algo"]);
const DAY = 86_400_000;

/** Limits as sent by the page, or an error that says which one is wrong. Nothing set is no limits. */
export function cleanLimits(raw: unknown, now = Date.now()): KeyLimits | undefined {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: KeyLimits = {};
  if (r.coins != null) {
    if (!Array.isArray(r.coins)) throw new Error("Coins: a list, such as BTC and ETH.");
    const coins = [...new Set(r.coins.map((c) => String(c).trim().toUpperCase()).filter(Boolean))];
    if (coins.length > 30 || coins.some((c) => !/^[A-Z0-9:]{1,20}$/.test(c))) throw new Error("Coins: up to 30, written like BTC.");
    if (coins.length) out.coins = coins;
  }
  if (r.maxRiskPct != null && r.maxRiskPct !== "") {
    const n = Number(r.maxRiskPct);
    if (!(n > 0 && n <= 10)) throw new Error("Most risk on one trade: above 0 and up to 10%.");
    out.maxRiskPct = n;
  }
  if (r.entriesPerDay != null && r.entriesPerDay !== "") {
    const n = Number(r.entriesPerDay);
    if (!Number.isInteger(n) || n < 0 || n > 50) throw new Error("Entries a day: a whole number from 0 to 50.");
    out.entriesPerDay = n;
  }
  if (r.until != null && r.until !== "") {
    const day = String(r.until), t = Date.parse(day);
    // The round trip turns away a day that doesn't exist, such as February 30.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== day) throw new Error("Last day: a date such as YYYY-MM-DD.");
    if (isOver({ until: day }, now)) throw new Error("Last day: today or later.");
    out.until = day;
  }
  return Object.keys(out).length ? out : undefined;
}

type Args = Record<string, unknown>;
const live = (a: Args) => !(a.dry_run == null || a.dry_run === true || a.dry_run === "true");
const upper = (v: unknown) => String(v ?? "").trim().toUpperCase();
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

/** Does this call ask for a new trade that counts towards the day? A preview, a plan that is only logged and a way out don't. */
export const isEntry = (tool: string, a: Args): boolean =>
  PLACES.has(tool) ? live(a) && a.reduce_only !== true : tool === "setup_submit" ? a.arm !== false : tool === "setup_arm" || tool === "setup_release" || tool === "conjecture_submit";

/** Does this call add risk in any way, counted towards the day or not? Ways out, previews, notes and reads don't. */
const addsRisk = async (kv: Kv, tool: string, a: Args): Promise<boolean> => {
  if (isEntry(tool, a) || tool === "setup_update" || tool === "plan_write" || tool === "plan_revise") return true;
  return tool === "propr_algo_action" && a.action === "resume" && (await activeAlgos(kv)).some((x) => x.id === String(a.id ?? "").trim() && !x.reduce);
};

/** The call as this key may make it, or why it may not. */
export async function narrow(kv: Kv, key: Pick<KeyView, "limits">, tool: Tool, args: Args, now = Date.now()): Promise<{ args: Args } | { error: string }> {
  const lim = key.limits;
  if (!lim || (tool.readOnly && !COIN_AT[tool.name])) return { args };
  const at = COIN_AT[tool.name];
  if (!at) return { error: `This key has limits, and ${tool.name} isn't open to one that has.` };
  if (isOver(lim, now) && (await addsRisk(kv, tool.name, args))) return { error: `This key ended on ${lim.until}, so it can't open anything new. It can still close, cancel and read.` };
  let setups: ManualSetup[] | null = null;
  const setup = async (id: unknown) => (setups ??= (await readInbox(kv)).items).find((s) => s.id === upper(id)) ?? null;

  if (lim.coins && at !== "none") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const coins: string[] = [];
    if (at === "symbol") coins.push(upper(args.symbol).replace(/[-/](USDC|USDT|USD|PERP)$/, ""));
    if (at === "coin") coins.push(upper(args.coin));
    if (at === "setup") coins.push((await setup(id))?.coin ?? "");
    if (at === "algo") coins.push((await activeAlgos(kv)).find((x) => x.id === id)?.coin ?? "");
    if (at === "review") coins.push(cleanGuard(await kv.get(GUARD_KEY)).reviews[id]?.coin ?? "");
    if (tool.name === "setup_submit" && Array.isArray(args.replaces)) for (const r of args.replaces) coins.push((await setup(r))?.coin ?? "");
    // An id nobody knows ("") is the tool's own error to give; it changes nothing.
    const other = coins.find((c) => c && !lim.coins!.includes(upper(c)));
    if (other) return { error: `This key may only trade ${lim.coins.join(", ")}, not ${other.slice(0, 20)}.` };
  }

  if (tool.name === "plan_revise" || (tool.name === "plan_write" && (lim.maxRiskPct != null || lim.entriesPerDay != null))) return { error: "This key has limits, and a plan that runs by itself for weeks can't be held to them, so it can't write or change one." };

  const cap = lim.maxRiskPct;
  if (cap != null) {
    const over = `This key may risk at most ${cap}% on one trade.`;
    if (PLACES.has(tool.name) && args.reduce_only !== true) {
      if (args.total_risk_usd != null && args.total_risk_usd !== "") return { error: `${over} Give the risk as risk_pct, not in dollars.` };
      if (args.risk_pct != null && args.risk_pct !== "" && !(num(args.risk_pct) <= cap)) return { error: over };
    }
    if (tool.name === "conjecture_submit") return { error: `${over} The desk sizes a conjecture itself, so this key can't submit one.` };
    if (tool.name === "setup_submit" || tool.name === "setup_update") {
      const asked = args.max_risk_pct;
      if (asked != null && asked !== "" && !(num(asked) <= cap)) return { error: over };
      const now = tool.name === "setup_update" && !("max_risk_pct" in args) ? (await setup(args.id))?.maxRiskPct : null;
      return { args: { ...args, max_risk_pct: asked ?? Math.min(cap, now ?? cap) } };
    }
    if (tool.name === "setup_arm" || tool.name === "setup_release") {
      const s = await setup(args.id);
      if (s && !(s.maxRiskPct != null && s.maxRiskPct <= cap)) return { error: `${over} Set the setup's own limit first.` };
    }
  }
  return { args };
}

/** Why what a key left waiting may not open anything now. `over`: the key is over, so it never will by itself. Else it waits. */
export type Barred = { why: string; over: boolean };
/** Answers that for a key id. Null: it may go on. So may what the owner armed, the routine, the server's own, and a record
 * from before keys were written down. A pause is not here: it stops calls and leaves what already waits alone. */
export type KeyGate = (keyId: string | undefined) => Barred | null;
/** Keys made with KeyStore.create. */
const KEY_ID = /^[0-9a-f]{10}$/;

/** Read once for a pass. When the key list can't be read, nothing of an agent's opens until it can. Never asked for a way out. */
export async function keyGate(kv: Kv, now: number): Promise<KeyGate> {
  const keys = await new KeyStore(kv).all().catch(() => null);
  return (id) => {
    if (!id || !KEY_ID.test(id)) return null;
    const k = keys?.find((x) => x.id === id);
    if (!k) return { why: keys ? "its agent key isn't on the list of keys" : "the agent keys can't be read", over: false };
    if (k.revoked_at) return { why: `its agent key ${k.name} was revoked`, over: true };
    return isOver(k.limits, now) ? { why: `its agent key ${k.name} ended on ${k.limits!.until}`, over: true } : null;
  };
}

/** Run an entry within the key's day. One that was refused gives its place back; one that broke off keeps it, because an
 * order may be out. */
export async function withinDay<T extends { status: number; out: unknown }>(kv: Kv, key: Pick<KeyView, "id" | "limits"> | null, tool: string, args: Args, now: number, run: () => Promise<T>): Promise<T | { status: number; out: unknown }> {
  const most = key?.limits?.entriesPerDay;
  if (!key || most == null || !isEntry(tool, args)) return run();
  const k = `agent:entries:${key.id}:${Math.floor(now / DAY)}`;
  if ((await kv.incrBy(k, 1, 2 * DAY)) > most) {
    await kv.incrBy(k, -1, 2 * DAY);
    return { status: 403, out: { error: most ? `This key has used its ${most} ${most === 1 ? "entry" : "entries"} for today (UTC).` : "This key may not open trades." } };
  }
  const r = await run();
  if ((r.status >= 400 && r.status < 500) || (r.out as { accepted?: unknown } | null)?.accepted === false) await kv.incrBy(k, -1, 2 * DAY);
  return r;
}
