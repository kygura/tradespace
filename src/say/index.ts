// "Twap into 1 BTC over 2 hours, stop 2% below" → the call that does it, and what that call would do now. Used by the agent
// tool propr_read_order and by the order box on the owner's screen (src/orders/screen.ts). It sends nothing and stores
// nothing: whoever asked sends the call it returns, as they would have without this.
import { placeAlgo, setExits, trailingStop } from "../algo/api.ts";
import { proprClose, type TradeCtx } from "../core/propr.ts";
import { proprOrder } from "../core/ladder.ts";
import { InputError } from "../core/risk.ts";
import { onNamedAccount } from "../paper/index.ts";
import { plainReasons } from "../engine/words.ts";
import { scrub } from "../exec/propr.ts";
import type { ThesisCheck } from "../thesis/contract.ts";
import { MAX_TEXT, read } from "./grammar.ts";
import type { Out, Reading, Say } from "./intent.ts";
import { rewrite } from "./model.ts";
import { markets, resolve, type Args, type Extra, type Need, type Plan } from "./resolve.ts";
import { checkWords } from "./words.ts";

export type Read = { ok: true; say: Say; /** Claude's sentence, when the rules couldn't read the owner's own. */ reread?: string } | { ok: false; problem: string; unread: string[] };

/** Reads the words, by the rules and then, with an API key, with Claude's help. `ctx`: the real one, whose store counts Claude's calls. */
export async function readText(ctx: TradeCtx, text: string, coins: string[]): Promise<Read> {
  const first: Reading = read(text, coins);
  // Only words nobody knew are worth another try: a sentence that is short of something, or says two things, is his to finish.
  if (first.ok || !first.unread.length || first.unread.includes("smart money") || text.length > MAX_TEXT) return first;
  let r: Awaited<ReturnType<typeof rewrite>>;
  try {
    r = await rewrite(text, { env: ctx.env, kv: ctx.kv, ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
  } catch (e) {
    return { ...first, problem: `${first.problem} Claude couldn't help: ${scrub(e instanceof Error ? e.message : String(e))}` };
  }
  if (!r) return first;
  if ("problem" in r) return { ...first, problem: r.problem };
  const again = read(r.sentence, coins);
  if (!again.ok) return first;
  return { ok: true, reread: r.sentence, say: { ...again.say, assumptions: [...r.assumptions, ...again.say.assumptions] } };
}

const RUN: Record<string, (c: TradeCtx, a: Args) => Promise<unknown>> = { propr_place_order: proprOrder, propr_place_algo: placeAlgo, propr_close: proprClose, propr_set_exits: setExits, propr_trailing_stop: trailingStop };
/** Runs a plan's call: a preview, or for real by whoever may (src/say/standing.ts on paper). */
export const runPlan = (ctx: TradeCtx, p: Pick<Plan, "tool" | "args">, dry: boolean): Promise<unknown> => RUN[p.tool]!(ctx, { ...p.args, dry_run: dry });

type Sized = { status?: string; reasons?: string[]; accounts?: Array<{ status?: string; reasons?: string[]; decision?: { accepted?: boolean; qty?: number; notionalUsd?: number; riskUsd?: number; leverage?: number; ceilingSource?: string | null; budgetSource?: string; sizedBy?: string } }> };
/** The engine's names for a cap (src/engine/size.ts), where they don't speak for themselves. */
const HELD: Record<string, string> = { desk: "the desk's risk for one trade", "desk near target": "the desk's smaller risk near the account's target", exec: "the server's own limit", api: "the limit for agent orders", journal: "the journal's risk rule", "journal plan": "the journal's risk for one plan", guard: "the guard", regime: "the market regime's leverage limit" };
/** "Asked for 1 BTC, this account gets 0.4", when a limit cut the size. */
export function cutWords(p: Pick<Plan, "asked" | "args">, preview: unknown): string | null {
  const d = (preview as Sized).accounts?.[0]?.decision;
  if (p.asked == null || !d?.accepted || !(d.qty! < p.asked * 0.995)) return null;
  const by = d.sizedBy === "risk" ? d.budgetSource : d.ceilingSource;
  return `Asked for ${Number(p.asked.toPrecision(8))} ${String(p.args.symbol)}, and this account gets ${d.qty}${by ? `. What holds it: ${HELD[by] ?? by}` : ""}.`;
}

export type Answer = {
  /** refused: it was understood, and the checks say no (`problem`). */
  status: "ready" | "refused" | "needs" | "unclear";
  text: string;
  account?: string;
  /** What the sentence comes to, in one line. */
  words?: string;
  reread?: string;
  assumptions: string[];
  notes?: string[];
  needs?: Need[];
  problem?: string;
  unread?: string[];
  /** What it waits for. */
  when?: string;
  /** Said when the account gets less than was asked. */
  cut?: string;
  /** An entry as the account would get it now. */
  gets?: { quantity: number; notional_usd: number; risk_usd: number; leverage: number };
  call?: { tool: string; args: Args };
  preview?: unknown;
};

/** The whole reading, for either side. `plan` is for the screen, which has its own way to send (src/orders/screen.ts). */
export async function understand(ctx: TradeCtx, raw: Args): Promise<Answer & { plan?: Plan; action?: Say["action"]; check?: ThesisCheck }> {
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (!text) throw new InputError("text: the order in words, e.g. \"twap into 1 BTC over 2 hours, stop 2% below\"");
  const extra = extraOf(raw);
  const account = typeof raw.account === "string" && raw.account.trim() ? raw.account.trim() : undefined;
  const list = await markets(ctx);
  const r = await readText(ctx, text, list.map((m) => m.coin));
  if (!r.ok) return { status: "unclear", text, assumptions: [], problem: r.problem, unread: r.unread };
  const base = { text, ...(r.reread ? { reread: r.reread } : {}), assumptions: r.say.assumptions };
  const { action, when } = r.say;
  const on = <T>(run: (c: TradeCtx, a: Args) => Promise<T>) => (ctx.paper ? run(ctx, { account }) : onNamedAccount(ctx, { account }, run));
  return on(async (c, a) => {
    const x = await resolve(c, action, { account: a.account as string | undefined, text, list, extra });
    if (!x.ok) return { ...base, status: "needs" as const, account: x.account, words: x.words, notes: x.notes, needs: x.needs, problem: x.problem };
    const { plan } = x;
    const preview = await runPlan(c, plan, true);
    const no = (preview as Sized)?.status === "refused" ? plainReasons((preview as Sized).reasons ?? []) : null;
    const cut = cutWords(plan, preview);
    const notes = plan.notes;
    const d = (preview as Sized)?.accounts?.[0]?.decision;
    const gets = d?.accepted ? { quantity: d.qty!, notional_usd: d.notionalUsd!, risk_usd: d.riskUsd!, leverage: d.leverage! } : null;
    if (no) return { ...base, status: "refused" as const, account: x.account, words: plan.words, notes, problem: no.join(" ") || "The checks refused it.", preview };
    if (when) {
      const out: Out = { ...(action as Out), coin: plan.position!.symbol, side: plan.position!.side };
      return { ...base, status: "ready" as const, account: x.account, when: checkWords(when), words: plan.words, notes: [...notes, "Prices and size are worked out again when it happens."], call: { tool: "propr_standing_add", args: { text, ...(r.reread ? { read_as: r.reread } : {}), symbol: plan.position!.symbol, account: x.account } }, preview, plan, action: out, check: when };
    }
    return { ...base, status: "ready" as const, account: x.account, words: plan.words, notes, ...(cut ? { cut } : {}), ...(gets ? { gets } : {}), call: { tool: plan.tool, args: plan.args }, preview, plan, action };
  });
}

function extraOf(raw: Args): Extra {
  const n = (k: string) => {
    if (raw[k] == null || raw[k] === "") return undefined;
    const v = Number(raw[k]);
    if (!(v > 0) || !Number.isFinite(v)) throw new InputError(`${k}: above 0`);
    return v;
  };
  const [stop, target, risk_usd, risk_pct] = [n("stop"), n("target"), n("risk_usd"), n("risk_pct")];
  if (risk_usd != null && risk_pct != null) throw new InputError("give risk_usd or risk_pct, not both");
  return { ...(stop != null ? { stop } : {}), ...(target != null ? { target } : {}), ...(risk_usd != null ? { risk_usd } : {}), ...(risk_pct != null ? { risk_pct } : {}), ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}) };
}

/** propr_read_order. */
export async function readOrder(ctx: TradeCtx, raw: Args): Promise<Answer> {
  const { plan: _p, action: _a, check: _c, ...out } = await understand(ctx, raw);
  return out;
}
