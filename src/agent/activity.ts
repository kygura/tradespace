// What the agents did, in plain sentences, from the audit log (src/core/auth.ts). The page gets a sentence and, for a
// call that was refused, the reason: never the arguments, the results or the tool's name. Pure, except readActivity.
import { createHash } from "node:crypto";
import { readAudit, type AuditRow } from "../core/auth.ts";
import { plainReasons } from "../engine/words.ts";
import type { Kv } from "../journal/store.ts";

export type Activity = { id: string; at: string; agent_id: string | null; agent: string; text: string; ok: boolean; why: string | null };
export type ActivityPage = { items: Activity[]; next: string | null };

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const word = (v: unknown, max = 24) => (typeof v === "string" ? v.replace(/[^\w:.\- ]/g, "").trim().slice(0, max) : "");
const coinOf = (a: Row) => word(a.symbol ?? a.coin, 12).toUpperCase();

/** What each tool does, as [done, tried]: "Placed a ladder" and "Tried to place a ladder". `$` is the coin and side. */
const SAY: Record<string, [done: string, tried: string]> = {
  ask_read: ["Read a question the desk asked", "read a question the desk asked"],
  ask_image: ["Read a question’s screenshot", "read a question’s screenshot"],
  ask_tool: ["Worked on a question the desk asked", "work on a question the desk asked"],
  ask_answer: ["Answered a question the desk asked", "answer a question the desk asked"],
  relay_save: ["Saved the summary of a run", "save the summary of a run"],
  mandates_read: ["Read the mandates", "read the mandates"], run_log_read: ["Read the run log", "read the run log"], run_log_write: ["Wrote the run log", "write the run log"],
  thesis_list: ["Read the theses", "read the theses"], thesis_read: ["Read a thesis", "read a thesis"], thesis_revise: ["Revised a thesis", "revise a thesis"],
  signals_list: ["Read the signals", "read the signals"], signals_ack: ["Marked signals as read", "mark signals as read"],
  setups_list: ["Read the desk’s setups", "read the desk’s setups"], setups_board: ["Read every setup, coin by coin", "read every setup, coin by coin"], desk_frames_read: ["Read the research", "read the research"], desk_frame_write: ["Wrote research", "write research"], desk_research_check: ["Checked the research against the market", "check the research against the market"],
  timeframes_read: ["Read which charts are due", "read which charts are due"], timeframe_packet: ["Read one chart’s packet", "read one chart’s packet"], timeframe_write: ["Save a chart’s read", "save a chart’s read"],
  verdicts_list: ["Read how past calls turned out", "read how past calls turned out"], calibration: ["Read how sure the calls were", "read how sure the calls were"],
  options_read: ["Read the options board", "read the options board"], macro_read: ["Read the macro figures", "read the macro figures"], forced_flow: ["Read who is trapped$", "read who is trapped$"], sectors_read: ["Read the sectors", "read the sectors"], levels_read: ["Read the levels$", "read the levels$"], tape_read: ["Read the market", "read the market"], windows_read: ["Read the volatile hours", "read the volatile hours"],
  goals_list: ["Read the goals", "read the goals"], goal_read: ["Read a goal", "read a goal"], goal_create: ["Made a goal", "make a goal"], goal_revise: ["Changed a goal", "change a goal"], plan_write: ["Started a plan$", "start a plan$"], plan_revise: ["Changed a plan", "change a plan"],
  lines_list: ["Read the price lines", "read the price lines"], line_add: ["Added a price line$", "add a price line$"], line_remove: ["Removed a price line", "remove a price line"],
  journal_add_entry: ["Wrote in the journal", "write in the journal"], journal_update_entry: ["Changed a journal entry", "change a journal entry"], journal_search: ["Searched the journal", "search the journal"], journal_get_entry: ["Read a journal entry", "read a journal entry"], journal_link_trade: ["Linked a trade to a journal entry", "link a trade to a journal entry"],
  propr_account: ["Read the account", "read the account"], propr_positions: ["Read the positions", "read the positions"], propr_orders: ["Read the orders$", "read the orders$"], propr_algos: ["Read the running orders", "read the running orders"],
  propr_place_ladder: ["Sent a ladder$", "send a ladder$"], propr_place_order: ["Sent an order$", "send an order$"], propr_place_algo: ["Started an order worked over time$", "start an order worked over time$"], propr_algo_action: ["Changed a running order", "change a running order"],
  propr_read_order: ["Read an order in words", "read an order in words"], propr_standing_add: ["Left an instruction that waits$", "leave an instruction that waits$"], propr_standing_list: ["Read the waiting instructions", "read the waiting instructions"], propr_standing_remove: ["Took a waiting instruction off", "take a waiting instruction off"],
  propr_set_exits: ["Moved the stop or target$", "move the stop or target$"], propr_trailing_stop: ["Set a trailing stop$", "set a trailing stop$"], propr_paper_reset: ["Started the paper account over", "start the paper account over"], propr_cancel: ["Cancelled orders$", "cancel orders$"], propr_close: ["Closed the position$", "close the position$"],
  guard_upkeep_verdict: ["Answered a review of a position", "answer a review of a position"],
  setups_inbox: ["Read the plans", "read the plans"], setup_get: ["Read a plan", "read a plan"], setup_submit: ["Wrote a plan$", "write a plan$"], setup_update: ["Changed a plan", "change a plan"], setup_annotate: ["Added a note to a plan", "add a note to a plan"], setup_read: ["Wrote its view on a plan", "write its view on a plan"], plan_checks: ["Read which plans to check", "read which plans to check"], plan_check: ["Checked a plan", "check a plan"], checker_score: ["Read how the checker did", "read how the checker did"], setup_hold: ["Put a plan on hold", "put a plan on hold"], setup_release: ["Took a plan off hold", "take a plan off hold"], setup_arm: ["Switched a plan on", "switch a plan on"], setup_cancel: ["Cancelled a plan", "cancel a plan"],
  conjecture_catalog: ["Read the facts for an idea$", "read the facts for an idea$"], conjecture_submit: ["Handed in an idea$", "hand in an idea$"], conjecture_request: ["Asked for less risk on an idea", "ask for less risk on an idea"], conjecture_different: ["Said what is different about an idea", "say what is different about an idea"], cases_list: ["Read the trade record", "read the trade record"], case_review: ["Wrote why a trade went as it did", "write why a trade went as it did"],
  trade_fill: ["Logged a fill", "log a fill"], trade_close: ["Logged the end of a trade", "log the end of a trade"], trade_log: ["Logged a trade$", "log a trade$"],
  desk_mode_set: ["Changed an account’s mode", "change an account’s mode"], session_end_sweep: ["Took off the entries left at the end of the session", "take off the entries left at the end of the session"],
};
export const SAID_TOOLS = Object.keys(SAY);
const PLACES = new Set(["propr_place_ladder", "propr_place_order", "propr_place_algo"]);
const PREVIEWS = new Set([...PLACES, "propr_set_exits", "propr_trailing_stop", "propr_cancel", "propr_close"]);

/** What the owner did to a key, on the page or in the terminal. */
function onKey(row: AuditRow): string | null {
  const name = word(obj(row.args).name, 40) || "a key";
  switch (row.tool) {
    case "key_create": return `Made the key ${name}`;
    case "key_revoke": return `Revoked the key ${name}`;
    case "key_account": return `Tied the key ${name} to one account`;
    case "key_pause": return `Paused ${name}`;
    case "key_resume": return `Let ${name} go on`;
    case "key_limits": return `Changed the limits of ${name}`;
    case "keys_pause": return "Paused every agent";
    case "keys_resume": return "Let the agents go on";
  }
  return null;
}

/** Text a person can read as it is: one or two sentences, with no code name, path or JSON in it. */
const reads = (s: string) => s.length >= 4 && s.length <= 220 && !/[_{}[\]<>`|=]|https?:|\/api\/|\b[a-z]+[A-Z]\w*\b|\b(undefined|null|NaN|HTTP|ECONN\w*)\b/.test(s);
const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, " ");
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
};
const SCOPE: Record<string, string> = { "journal:read": "read the journal", "journal:write": "write in the journal", "trade:read": "read the accounts", "trade:execute": "trade" };
const BY_STATUS: Record<number, string> = { 400: "Something in the request was missing or wrong.", 403: "This key may not do that.", 404: "It isn’t there.", 409: "It no longer fits what is there now.", 422: "A check refused it.", 429: "Too many calls in a short time.", 502: "It broke off, so check whether it went through." };

/** Why a call didn't go through, in plain words. */
export function whyNot(row: Pick<AuditRow, "status" | "result">): string {
  const r = obj(row.result);
  const error = typeof r.error === "string" ? r.error : "";
  const lacks = /^this key lacks ([a-z:]+)/.exec(error);
  if (lacks) return `This key may not ${SCOPE[lacks[1]!] ?? "do that"}.`;
  if (/^this key is tied to /.test(error)) return "This key works on another account only.";
  if (/^rate limit:/.test(error)) return BY_STATUS[429]!;
  if (/^request_id was used/.test(error)) return "The same request was already used for something else.";
  if (/request_id has no known outcome/.test(error)) return "The first try has no known outcome yet, so it wasn’t sent again.";
  const said = Array.isArray(r.reasons) ? r.reasons : Array.isArray(r.accounts) ? r.accounts.flatMap((a) => (Array.isArray(obj(a).reasons) ? (obj(a).reasons as unknown[]) : [])) : [];
  const reasons = plainReasons(said.filter((x): x is string => typeof x === "string")).filter(reads);
  if (reasons.length) return reasons.slice(0, 3).map(sentence).join(" ");
  if (reads(error)) return sentence(error);
  return BY_STATUS[row.status] ?? "It didn’t go through.";
}

const idOf = (r: AuditRow) => createHash("sha256").update(JSON.stringify([r.at, r.key_id, r.tool, r.ms, r.args])).digest("hex").slice(0, 16);

/** One row of the log as a sentence, or null for what isn't the agents' (the owner's own orders, the engine's). */
export function activityOf(row: AuditRow): Activity | null {
  const own = onKey(row);
  if (!own && row.via !== "rest" && row.via !== "mcp" && row.via !== "cron") return null;
  const base = { id: idOf(row), at: row.at, agent_id: own ? null : row.key_id, ok: row.ok, why: null };
  if (own) return { ...base, agent: "You", text: `${own}.` };
  const a = obj(row.args);
  const r = obj(row.result);
  const about = [coinOf(a), a.side === "long" || a.side === "short" ? String(a.side) : ""].filter(Boolean).join(" ");
  const [done, tried] = SAY[row.tool] ?? ["Used a tool", "use a tool"];
  const fill = (s: string) => s.replace("$", about ? ` on ${about}` : "").replace(/ on (\S+) (long|short)$/, PLACES.has(row.tool) || /submit|log/.test(row.tool) ? " to go $2 on $1" : " on $1 $2");
  let text = fill(done);
  if (!row.ok) text = `Tried to ${fill(tried)}`;
  else if (PREVIEWS.has(row.tool) && (a.dry_run == null || a.dry_run === true || a.dry_run === "true")) text = `Previewed: ${fill(tried)}`;
  else if (r.status === "proposed") text = `Asked you to approve: ${fill(tried)}`;
  else if (r.status === "dry_run") text = `Wrote down, nothing sent: ${fill(tried)}`;
  else if (r.accepted === false) return { ...base, ok: false, agent: nameOf(row), text: `Tried to ${fill(tried)}.`, why: whyNot({ status: 422, result: { reasons: r.reasons ?? r.missing } }) };
  return { ...base, agent: nameOf(row), text: `${text}.`, why: row.ok ? null : whyNot(row) };
}
const nameOf = (r: AuditRow) => (r.key_name === "AGENT_KEY" ? "Research routine" : r.via === "cron" ? "The server" : (r.key_name ?? "An agent"));

export const ACTIVITY_PAGE = 50;
/** How much of the log is read at a time: the first page is almost always in the newest few hundred rows. */
const READS = [300, 1_500, 6_000, 20_000];

/** A page of the log, newest first. The cursor names the last row shown, so calls that arrive in between move nothing. */
export async function readActivity(kv: Kv, q: { agent?: string | null; refused?: boolean; cursor?: string | null }): Promise<ActivityPage> {
  const [lastId, lastAt] = (q.cursor ?? "").split("~") as [string, string | undefined];
  for (const n of READS) {
    const rows = (await readAudit(kv, n)) as AuditRow[];
    const whole = rows.length < n || n === READS.at(-1);
    let from = 0;
    if (q.cursor) {
      const at = rows.findIndex((r) => r && (r.at === lastAt ? idOf(r) === lastId : false));
      // The row itself may have left the log: go on from its time.
      from = at >= 0 ? at + 1 : rows.findIndex((r) => r && lastAt != null && r.at < lastAt);
      if (from < 0) {
        if (whole) return { items: [], next: null };
        continue;
      }
      if (at < 0 && !whole) continue;
    }
    const items: Activity[] = [];
    for (const r of rows.slice(from)) {
      if (!r?.at || (q.agent && r.key_id !== q.agent)) continue;
      const x = activityOf(r);
      if (!x || (q.refused && x.ok)) continue;
      items.push(x);
      if (items.length > ACTIVITY_PAGE) break;
    }
    if (items.length <= ACTIVITY_PAGE && !whole) continue;
    const page = items.slice(0, ACTIVITY_PAGE);
    const end = page.at(-1);
    return { items: page, next: items.length > ACTIVITY_PAGE && end ? `${end.id}~${end.at}` : null };
  }
  return { items: [], next: null };
}
