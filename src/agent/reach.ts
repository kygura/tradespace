// One key, one account. A key tied to an account (ApiKey.account) acts there and nowhere else, checked once here for
// every tool before it runs (src/agent/api.ts invoke). A call that names no account gets the key's own; one that names
// another, or an algo, setup or guard review that belongs to another, is refused. The paper account stays open to every
// key on the propr tools. A key with no account (made before this, or one for the journal) is not limited.
import type { KeyView } from "../core/auth.ts";
import { InputError } from "../core/risk.ts";
import { readInbox } from "../desk/inbox.ts";
import { deskIdOf } from "../desk/propr-accounts.ts";
import { GUARD_KEY, cleanGuard } from "../guard/propr-guard.ts";
import { activeAlgos } from "../algo/store.ts";
import { isHlAccount } from "../hyperliquid/ids.ts";
import type { Kv } from "../journal/store.ts";
import { PAPER_ID, isPaperName } from "../paper/index.ts";
import type { Tool } from "./tools.ts";

/**
 * How a tool reaches an account:
 *   one      `account`                       many     `accounts`
 *   algo     either: `account` to get out, `accounts` to get in
 *   algo_id  a running algo                  paper    the paper account only
 *   mode     `account`, a real one only      review   a guard review
 *   plan     a setup's `accounts`            plan_id  a setup by id (and the `accounts` or `account` it is changed to)
 *   log      a logged trade's `account`      every    every account at once, by design
 *   none     no account: the journal, theses, goals, the desk's shared documents
 */
type Reach = "one" | "many" | "algo" | "algo_id" | "paper" | "mode" | "review" | "plan" | "plan_id" | "log" | "every" | "none";

/** Every tool that trades or writes. One that is missing is refused to a tied key (test/key-account.test.ts lists them). */
export const REACH: Record<string, Reach> = {
  propr_account: "one", propr_positions: "one", propr_orders: "one", propr_algos: "one", propr_cancel: "one", propr_close: "one", propr_set_exits: "one", propr_trailing_stop: "one", propr_read_order: "one", propr_standing_add: "one", propr_standing_list: "one", propr_standing_remove: "one",
  propr_place_ladder: "many", propr_place_order: "many", propr_place_algo: "algo", propr_algo_action: "algo_id", propr_paper_reset: "paper", desk_mode_set: "mode",
  guard_upkeep_verdict: "review", setup_submit: "plan", trade_log: "log", conjecture_submit: "every",
  setup_update: "plan_id", setup_annotate: "plan_id", setup_read: "plan_id", plan_check: "plan_id", setup_hold: "plan_id", setup_release: "plan_id", setup_arm: "plan_id", setup_cancel: "plan_id",
  trade_fill: "plan_id", trade_close: "plan_id", conjecture_request: "plan_id", conjecture_different: "plan_id",
  relay_save: "none", thesis_revise: "none", desk_frame_write: "none", desk_research_check: "none", timeframe_write: "none", desk_source_write: "none", signals_ack: "none", goal_create: "none", goal_revise: "none", plan_write: "paper", plan_revise: "paper", line_add: "none", line_remove: "none",
  journal_add_entry: "none", journal_update_entry: "none", journal_link_trade: "none", case_review: "none", ask_tool: "none", ask_answer: "none",
};

export type Reached = { args: Record<string, unknown> } | { error: string };

const none = (v: unknown) => v == null || v === "" || (Array.isArray(v) && !v.length);

export async function reach(kv: Kv, key: Pick<KeyView, "account">, tool: Tool, args: Record<string, unknown>): Promise<Reached> {
  const own = key.account;
  if (!own) return { args };
  const how = REACH[tool.name];
  if (!how && tool.readOnly && !tool.scope.startsWith("trade:")) return { args };
  if (how === "none") return { args };
  const onPaper = own === PAPER_ID;
  const no = (what: string): Reached => ({ error: `this key is tied to ${own}: ${what}` });
  if (!how) return no(`${tool.name} is not open to a key with one account`);
  if (how === "every") return no(`${tool.name} runs on every account: it needs a key with no account`);
  if (how === "paper") return { args };

  const trades = tool.name.startsWith("propr_");
  /** A name as sent, as the id the tools use: the key's own account, the paper account, or null for any other. */
  const resolve = (v: unknown): string | null => {
    if (typeof v !== "string" || !v.trim()) throw new InputError("account: a desk account id such as propr-nung1btt");
    const w = v.trim();
    if (trades && isPaperName(w)) return PAPER_ID;
    return w.toLowerCase() === own || ((w.startsWith("urn:prp-account:") || isHlAccount(w.toLowerCase())) && deskIdOf(w) === own) ? own : null;
  };
  // Whatever the call names, in either field, must be reachable. What the tool then makes of the field is its own check.
  const out = { ...args };
  for (const field of ["account", "accounts"] as const) {
    if (none(args[field])) {
      delete out[field];
      continue;
    }
    const list = Array.isArray(args[field]) ? args[field] : [args[field]];
    const ids = list.map(resolve);
    const bad = ids.indexOf(null);
    if (bad >= 0) return no(`it cannot act on ${String(list[bad]).slice(0, 80)}`);
    out[field] = Array.isArray(args[field]) ? ids : ids[0];
  }

  // A plan, a mode or a guard review is about a real account.
  if (!trades && onPaper) return no(`${tool.name} does not run on paper`);
  const id = typeof args.id === "string" ? args.id.trim() : "";
  switch (how) {
    case "one":
    case "mode":
    case "log":
      return { args: { ...out, account: out.account ?? own } };
    case "many":
    case "plan":
      return { args: { ...out, accounts: out.accounts ?? [own] } };
    case "algo":
      return { args: args.reduce_only === true ? { ...out, account: out.account ?? own } : { ...out, accounts: out.accounts ?? [own] } };
    case "algo_id": {
      // One that is not in the real store is a paper one, or none: the tool says which.
      const a = (await activeAlgos(kv)).find((x) => x.id === id);
      return a && a.accountId !== own ? no(`algo ${id} runs on ${a.accountId}`) : { args: out };
    }
    case "review": {
      const r = cleanGuard(await kv.get(GUARD_KEY)).reviews[id];
      return r && r.accountId !== own ? no(`review ${id} is about ${r.accountId}`) : { args: out };
    }
    case "plan_id": {
      const s = (await readInbox(kv)).items.find((x) => x.id === id.toUpperCase());
      if (s && !(s.accounts.length === 1 && s.accounts[0]!.toLowerCase() === own)) return no(`setup ${s.id} is for ${s.accounts.length ? s.accounts.join(", ") : "every account"}`);
      // An empty list means every account.
      return { args: "accounts" in args ? { ...out, accounts: out.accounts ?? [own] } : out };
    }
  }
}
