// The relay: one public read for every routine that follows the desk (GET /api/public/relay, src/journal/app.ts). It holds
//   runs     the last summaries of the tradespace execution routine, saved by the routine itself with its key
//            (POST /api/v1/relay, the relay_save tool), cleaned by src/relay/scrub.ts when saved and again when read
//   setups   the setups inbox's live setups, built field by field from an allowlist (publicSetup)
//   market   on request, the replies of the other public routes (desk-snapshot, tape, briefing), and `missing`: every
//            field of them that has no value, with why, so a routine knows what to fetch itself
// Nobody needs a key to read it, so it carries setups and levels only: no account, size, balance, position, id of an
// account or key. A stored run keeps its clean
// lines and a count of the rest; the full text is only in the private audit log, as for every agent API call.
//
// Store key: relay:runs, a list, newest first, capped at RUNS_MAX.
import { randomBytes } from "node:crypto";
import { InputError } from "../core/risk.ts";
import { LIVE_STATES, readInbox } from "../desk/inbox-store.ts";
import { planGate } from "../desk/plan.ts";
import type { ManualSetup } from "../desk/inbox.ts";
import { ROSTER_KEY } from "../desk/roster.ts";
import type { Kv } from "../journal/store.ts";
import type { Briefing } from "../news/briefing.ts";
import type { DeskSnapshot } from "../sources/desk-snapshot.ts";
import type { Tape } from "../sources/hl-tape.ts";
import { accountWords, publicLines } from "./scrub.ts";

export const RUNS_KEY = "relay:runs";
export const RUNS_MAX = 50;
/** Runs in a reply that names no `after`; with one, every newer run still kept. */
export const RUNS_DEFAULT = 5;
export const SUMMARY_MAX = 6000;
/** The same summary sent again within this long is the same run (a retry). */
const RESEND_MS = 10 * 60_000;

export interface RelayRun { id: string; savedAt: string; lines: string[]; withheld: number }

/** The ids and names of the desk's accounts, to match in text. An old roster still names them, so its age is not checked. */
async function names(kv: Kv): Promise<string[]> {
  const v = (await kv.get(ROSTER_KEY)) as { accounts?: unknown } | null;
  return accountWords(Array.isArray(v?.accounts) ? (v.accounts.filter((a) => a && typeof a === "object") as Array<{ id?: unknown; label?: unknown }>) : []);
}

const isRun = (x: unknown): x is RelayRun => !!x && typeof x === "object" && typeof (x as RelayRun).id === "string" && typeof (x as RelayRun).savedAt === "string" && Array.isArray((x as RelayRun).lines);

/** Save a run's final summary. Returns what the public will read. */
export async function saveRun(kv: Kv, args: Record<string, unknown>, now: number): Promise<RelayRun> {
  const extra = Object.keys(args).filter((k) => k !== "summary");
  if (extra.length) throw new InputError(`unknown field ${extra.join(", ")}: send {"summary": "..."}`);
  const text = args.summary;
  if (typeof text !== "string" || !text.trim()) throw new InputError("summary: the run's final message, as text");
  if (text.length > SUMMARY_MAX) throw new InputError(`summary: at most ${SUMMARY_MAX} characters`);
  const clean = publicLines(text, await names(kv));
  const [last] = (await kv.list(RUNS_KEY, 1)).filter(isRun);
  if (last && now - Date.parse(last.savedAt) < RESEND_MS && last.withheld === clean.withheld && last.lines.join("\n") === clean.lines.join("\n")) return last;
  const savedAt = new Date(now).toISOString();
  const run: RelayRun = { id: `run_${savedAt.replace(/[-:.]/g, "")}_${randomBytes(3).toString("hex")}`, savedAt, ...clean };
  await kv.push(RUNS_KEY, run, RUNS_MAX);
  return run;
}

/** One live setup as anyone may read it. Every field is named here: a field added to ManualSetup stays private. The free
 * text (rationale, invalidation, reads, notes) is not served, since it can name accounts and sizes. */
export function publicSetup(s: ManualSetup) {
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const nums = (x: unknown) => (Array.isArray(x) ? x.map(n).filter((v): v is number => v != null) : []);
  return {
    id: s.id,
    savedAt: s.updatedAt,
    createdAt: s.createdAt,
    state: s.state,
    coin: s.coin,
    side: s.side,
    orderType: s.orderType,
    entries: nums(s.entries),
    stop: n(s.stop),
    targets: nums(s.targets),
    timeframe: s.timeframe ?? null,
    trigger: s.trigger ? { op: s.trigger.op, level: n(s.trigger.level) } : null,
    invalidationLevel: n(s.invalidationLevel),
    timing: s.timingState?.state ?? null,
    expiresAt: s.expiresAt ?? null,
  };
}
export type PublicSetup = ReturnType<typeof publicSetup>;

const RUN_ID = /^run_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z_[0-9a-f]{6}$/;

/** The time `after` stands for: a run's id (it holds its time, so one no longer kept still works), a setup's id, or an
 * ISO time such as the last reply's `cursor`. */
function afterTime(after: string, setups: ManualSetup[]): number {
  const r = RUN_ID.exec(after);
  const at = r ? `${r[1]}-${r[2]}-${r[3]}T${r[4]}:${r[5]}:${r[6]}.${r[7]}Z` : (setups.find((s) => s.id === after)?.updatedAt ?? (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(after) ? after : ""));
  const t = Date.parse(at);
  if (!Number.isFinite(t)) throw new InputError("after: a run id, a setup id or the cursor of an earlier reply. This one is unknown: read once without it.");
  return t;
}

/** The runs and live setups, all or only those saved after `after`. `live` names every live setup either way, so a
 * reader sees which ones ended. */
export async function readRelay(kv: Kv, after: string | null) {
  const [doc, list, words] = await Promise.all([readInbox(kv), kv.list(RUNS_KEY, RUNS_MAX), names(kv)]);
  const since = after ? afterTime(after, doc.items) : null;
  const newer = (at: string) => since == null || Date.parse(at) > since;
  // A coin is a market's name; anything else in that field is not served. A plan the checker has not passed is not either.
  const live = doc.items.filter((s) => LIVE_STATES.includes(s.state) && !planGate(s) && /^[A-Z0-9][A-Z0-9:._-]{0,19}$/i.test(s.coin));
  const all = list.filter(isRun);
  const runs = all.filter((r) => newer(r.savedAt)).slice(0, since == null ? RUNS_DEFAULT : RUNS_MAX).map((r): RelayRun => {
    // Cleaned again: the rules or the accounts may have changed since it was saved.
    const c = publicLines(r.lines.join("\n"), words);
    return { id: r.id, savedAt: r.savedAt, lines: c.lines, withheld: (Number(r.withheld) || 0) + c.withheld };
  });
  const last = Math.max(since ?? 0, ...[...all.map((r) => r.savedAt), ...live.map((s) => s.updatedAt)].map((t) => Date.parse(t)).filter(Number.isFinite));
  return { cursor: last > 0 ? new Date(last).toISOString() : null, runs, setups: live.filter((s) => newer(s.updatedAt)).map(publicSetup), live: live.map((s) => s.id) };
}

// ---------- market ----------

export const MARKET_PARTS = ["snapshot", "tape", "briefing"] as const;
export type MarketPart = (typeof MARKET_PARTS)[number];
export interface Market { snapshot?: DeskSnapshot | null; tape?: Tape | null; briefing?: Briefing | null }
export interface Missing { field: string; why: string }

/** ?market=1 is every part; else a comma list of them. Null: none asked. */
export function marketParts(q: string | null): MarketPart[] | null {
  if (!q || q === "0") return null;
  if (q === "1" || q === "all") return [...MARKET_PARTS];
  const want = q.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = want.filter((s) => !(MARKET_PARTS as readonly string[]).includes(s));
  if (bad.length || !want.length) throw new InputError(`market: 1 for everything, or any of ${MARKET_PARTS.join(", ")}`);
  return MARKET_PARTS.filter((p) => want.includes(p));
}

/** Every null under `x`, by path. A read value ({v, src, at, note}) is one field, whose note says why it is null; list
 * items go by their symbol. */
function nulls(x: unknown, path: string, why: string, out: Missing[]): void {
  if (x === null) out.push({ field: path, why });
  else if (Array.isArray(x)) x.forEach((v, i) => nulls(v, `${path}.${(v as { sym?: string } | null)?.sym ?? i}`, why, out));
  else if (typeof x === "object" && x) {
    const o = x as Record<string, unknown>;
    const note = typeof o.note === "string" ? o.note : why;
    if ("v" in o && "src" in o) nulls(o.v, path, note, out);
    else for (const [k, v] of Object.entries(o)) if (k !== "at") nulls(v, `${path}.${k}`, note, out);
  }
}

/** What the market parts do not have, each with why: failed parts, null fields, unknown coins, dead feeds, and what no
 * free API serves (`byHand`). */
export function missingOf(m: Market, failed: Partial<Record<MarketPart, string>> = {}): Missing[] {
  const out: Missing[] = Object.entries(failed).map(([field, why]) => ({ field, why }));
  const none = "no value from the source";
  if (m.snapshot) {
    const { assets, equities, fearGreed, etf, byHand } = m.snapshot;
    for (const a of assets) nulls(a, `snapshot.assets.${a.sym}`, none, out);
    for (const e of equities) nulls(e, `snapshot.equities.${e.sym}`, none, out);
    nulls(fearGreed, "snapshot.fearGreed", none, out);
    nulls(etf, "snapshot.etf", none, out);
    for (const h of byHand) out.push({ field: `by hand: ${h}`, why: "no free API serves it" });
  }
  if (m.tape) {
    for (const s of m.tape.missing) out.push({ field: `tape.rows.${s}`, why: "not listed on Hyperliquid" });
    for (const r of m.tape.rows) nulls(r, `tape.rows.${r.sym}`, none, out);
  }
  if (m.briefing) {
    const b = m.briefing;
    for (const f of b.feeds) if (!f.ok) out.push({ field: `briefing.headlines from ${f.name}`, why: "the feed did not answer" });
    if (b.macro.error) out.push({ field: "briefing.macro", why: b.macro.error });
    for (const g of b.macro.gaps) out.push({ field: `briefing.macro: ${g.source}`, why: g.reason });
    if (/^failed/i.test(b.calendar.note)) out.push({ field: "briefing.calendar", why: b.calendar.note });
  }
  return out;
}
