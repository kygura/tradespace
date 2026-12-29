// The waiting instructions (waiting.ts): adding, listing and removing one, and carrying it out when its moment has come.
import { randomBytes } from "node:crypto";
import { Refused, type TradeCtx } from "../core/propr.ts";
import { runnerAlive } from "../algo/store.ts";
import { InputError } from "../core/risk.ts";
import { scrub } from "../exec/propr.ts";
import { loadAssets } from "../watch/assets.ts";
import type { Out } from "./intent.ts";
import { resolve, type Args, type Plan } from "./resolve.ts";
import { understand } from "./index.ts";
import { DONE_KEPT, DONE_KEY, change, end, standing, tell, type Ended, type Standing } from "./waiting.ts";
import { checkCoin, checkWords } from "./words.ts";

const MOST = 20;
const DAY = 86_400_000;
const DAYS = { default: 7, max: 30 };
/** One met longer ago than this is not carried out: the market it was meant for has moved on. */
const LATE_MS = 15 * 60_000;
/** One that was being carried out when the server stopped is never tried twice. */
const CUT_OFF_MS = 2 * 60_000;

const nowOf = (c: TradeCtx) => (c.now ?? Date.now)();
const view = ({ action: _a, positionId: _p, check: _c, ...s }: Standing | Ended) => s;

/** Arms one. `ctx` is the account's own (paper or real); `raw.read_as` is the plain form the rules read, when `raw.text` is the owner's own and they can't. */
export async function addStanding(ctx: TradeCtx, raw: Args) {
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  const symbol = typeof raw.symbol === "string" ? raw.symbol.trim().toUpperCase() : "";
  if (!symbol) throw new InputError("symbol: the coin of the position it is for");
  const days = raw.days == null || raw.days === "" ? DAYS.default : Number(raw.days);
  if (!(days > 0 && days <= DAYS.max)) throw new InputError(`days: above 0, up to ${DAYS.max}`);
  const readAs = typeof raw.read_as === "string" && raw.read_as.trim() ? raw.read_as.trim() : null;
  // The account's context is set already, so the reading runs on it as it is.
  const u = await understand(ctx, { account: raw.account, text: readAs ?? text });
  if (u.status !== "ready") throw new InputError(u.problem ?? "it isn't understood");
  if (!u.check || !u.plan?.position) throw new InputError("This has nothing to wait for: send it as an order.");
  if (u.plan.position.symbol !== symbol) throw new InputError(`symbol: this is about the ${u.plan.position.symbol} position`);
  const on = checkCoin(u.check);
  const tracked = (await loadAssets(ctx.env, ctx.fetch ?? fetch)).map((a) => a.symbol);
  if (!on || !tracked.includes(on)) throw new InputError(`The watch doesn't follow ${on ?? "that"}, so this would never happen. It follows ${tracked.join(", ")}.`);
  if (!(await runnerAlive(ctx))) throw new Refused("The server's order loop is off, so nothing would carry this out.");
  const now = nowOf(ctx);
  const s: Standing = {
    id: `si_${randomBytes(6).toString("hex")}`, created: new Date(now).toISOString(), expires: new Date(now + days * DAY).toISOString(), by: { keyId: ctx.caller.keyId, name: ctx.caller.name },
    account: u.account!, text: text || readAs!, words: u.words!, when: checkWords(u.check), action: u.action as Out, positionId: u.plan.position.position_id, coin: symbol, check: u.check, state: "watching", armed: false, lookedAt: null, saw: null,
  };
  const key = (x: Standing) => JSON.stringify([x.account, x.positionId, x.action, x.check]);
  const r = await change(ctx.kv, (l) => {
    const same = l.find((x) => key(x) === key(s));
    if (same) return { list: l, value: { s: same, existing: true } };
    if (l.length >= MOST) throw new InputError(`${MOST} instructions are waiting already: remove one first`);
    return { list: [...l, s], value: { s, existing: false } };
  });
  return {
    status: "waiting", ...(r!.existing ? { existing: true } : {}), ...view(r!.s),
    note: `Looked at about every 5 minutes, until ${r!.s.expires}. ${ctx.paper ? "It then acts on the paper account." : "It then tells the owner and, on an account in auto, puts it up for approval; nothing is sent by itself."} If the condition is true at the first look, it ends unused.`,
  };
}

export async function listStanding(ctx: TradeCtx, raw: Args) {
  const mine = (x: { account: string }) => raw.account == null || raw.account === "" || x.account === raw.account;
  const [now, done] = [await standing(ctx.kv), (await ctx.kv.list(DONE_KEY, DONE_KEPT)) as Ended[]];
  return { waiting: now.filter(mine).map(view), ended: done.filter(mine).slice(0, 20).map(view) };
}

export async function removeStanding(ctx: TradeCtx, raw: Args) {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const s = (await standing(ctx.kv)).find((x) => x.id === id && (raw.account == null || raw.account === "" || x.account === raw.account));
  if (!s) throw new InputError(`no waiting instruction ${id || "without an id"} here (one on paper needs account: paper)`);
  if (s.state !== "watching") throw new InputError("It is being carried out now.");
  const e = await end(ctx.kv, id, "removed", `removed by ${ctx.caller.name}`, nowOf(ctx));
  if (!e) throw new InputError("It ended a moment ago.");
  return { status: "removed", ...view(e) };
}

/** What carrying it out led to: `proposalId` when the owner has to approve it. */
export type Act = (ctx: TradeCtx, plan: Plan) => Promise<{ outcome: "done" | "asked"; why: string; proposalId?: string }>;

/** The algo loop's part. */
export async function carryOutStanding(ctx: TradeCtx, act: Act): Promise<number> {
  const due = (await standing(ctx.kv)).filter((s) => s.state !== "watching");
  for (const s of due) {
    const now = nowOf(ctx);
    const finish = async (outcome: Ended["outcome"], why: string, proposalId?: string) => {
      const e = await end(ctx.kv, s.id, outcome, why, now);
      if (e && !ctx.paper) await tell(ctx.kv, e, proposalId ? { proposalId } : {});
    };
    if (s.state === "acting") {
      if (now - Date.parse(s.actingAt!) > CUT_OFF_MS) await finish("failed", "The server stopped while it was being done. Look at the account: it may or may not have gone through.");
      continue;
    }
    if (now - Date.parse(s.metAt!) > LATE_MS) {
      await finish("failed", `It happened at ${s.metAt}, and the server only got to it now. That is too late to act on, so nothing was done.`);
      continue;
    }
    // Claimed before anything is done, so two servers never do it twice.
    const mine = await change(ctx.kv, (l) => {
      const x = l.find((y) => y.id === s.id);
      if (x?.state !== "met") return null;
      x.state = "acting";
      x.actingAt = new Date(now).toISOString();
      return { list: l, value: true };
    });
    if (!mine) continue;
    try {
      const r = await resolve(ctx, s.action, { account: s.account, text: s.text });
      if (!r.ok) throw new Error(r.problem);
      if (r.plan.position?.position_id !== s.positionId) await finish("failed", "The position it was for is closed, and this is a later one. Nothing was done.");
      else {
        const out = await act(ctx, r.plan);
        await finish(out.outcome, `${r.plan.words}. ${out.why}`, out.proposalId);
      }
    } catch (e) {
      await finish("failed", scrub(e instanceof Error ? e.message : String(e)));
    }
  }
  return due.length;
}
