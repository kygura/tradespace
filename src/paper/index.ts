// The paper account (`paper`, desk id propr-paper): a tool call that names it runs the same code as one on a real Propr
// account, in a context of its own. That context holds one account, a stand-in for Propr (src/paper/venue.ts), a store
// whose writes all sit under `paper:` (src/paper/kv.ts), no real key, and orders on. The server's TRADING_ENABLED
// and account modes are neither used nor changed. The kill switch, the desk's pause and, with PROPR_GUARD=live, the guard's
// entry limits hold here as they do on a real account. A call that does not name it never sees it, and it is in no fan-out.
import type { TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { deskIdOf, discoverPropr, proprReader } from "../desk/propr-accounts.ts";
import { uPnl } from "./book.ts";
import { paperKv } from "./kv.ts";
import { PAPER_ACCOUNT, paperVenue, type PaperVenue } from "./venue.ts";

export const PAPER_ID = deskIdOf(PAPER_ACCOUNT);
const RUNS_KEY = "runs";
const RUNS_KEPT = 20;
const RESET = { min: 1_000, max: 1_000_000, default: 10_000 };

export const isPaperName = (v: unknown) => typeof v === "string" && ["paper", PAPER_ID, PAPER_ACCOUNT].includes(v.trim().toLowerCase());

export function paperCtx(ctx: TradeCtx): TradeCtx & { venue: PaperVenue } {
  const kv = paperKv(ctx.kv, PAPER_ID);
  const now = ctx.now ?? Date.now;
  const venue = paperVenue({ kv, fetch: ctx.fetch ?? fetch, now });
  const env = { ...ctx.env, PROPR_API_KEY: "paper", HYPERLIQUID_AGENT_KEY: undefined, PROPR_API_URL: undefined, PROPR_PLAN: undefined, TRADING_ENABLED: "true" };
  return {
    ...ctx,
    env,
    kv,
    fetch: venue.fetch,
    paper: true,
    venue,
    accounts: async () => {
      const r = await discoverPropr(proprReader(env, venue.fetch)!, { env, now: now(), kv });
      return { accounts: r.accounts, exitOnly: r.exitOnly, manual: [], notes: r.notes, error: null, at: new Date(now()).toISOString() };
    },
  };
}

/** Run a trade tool on the account its arguments name: on paper when `account` or `accounts` is the paper account, else as
 * it is. Paper and real accounts do not share a call. */
export async function onNamedAccount<T>(ctx: TradeCtx, args: Record<string, unknown>, run: (c: TradeCtx, a: Record<string, unknown>) => Promise<T>): Promise<T | (T & { paper: true })> {
  const list = Array.isArray(args.accounts) ? args.accounts : args.accounts == null ? [] : [args.accounts];
  const paper = isPaperName(args.account) || list.some(isPaperName);
  if (!paper) return run(ctx, args);
  if (list.some((x) => !isPaperName(x)) || (args.account != null && args.account !== "" && !isPaperName(args.account))) throw new InputError("the paper account runs on its own: send one call for paper and another for the real accounts");
  const out = await run(paperCtx(ctx), { ...args, ...(list.length ? { accounts: [PAPER_ID] } : {}), ...(args.account != null ? { account: PAPER_ID } : {}) });
  return { paper: true, ...out };
}

/** Start the paper account over. The run it ends is kept (the last 20): its result and its fills. */
export async function paperReset(ctx: TradeCtx, raw: Record<string, unknown>) {
  const start = raw.balance == null || raw.balance === "" ? RESET.default : Number(raw.balance);
  if (!(start >= RESET.min && start <= RESET.max)) throw new InputError(`balance: ${RESET.min} to ${RESET.max}`);
  const c = paperCtx(ctx);
  const { book, marks } = await c.venue.read();
  const equity = book.positions.reduce((t, p) => t + uPnl(p, marks[p.coin] ?? p.entry), book.cash);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const ended = { started_at: book.startedAt, ended_at: new Date((ctx.now ?? Date.now)()).toISOString(), start: book.start, balance: r2(book.cash), equity: r2(equity), fees_usd: r2(book.trades.reduce((t, x) => t + Number(x.fee), 0)), fills: book.trades.length, open_positions: book.positions.length };
  if (book.seq > 0) await c.kv.push(RUNS_KEY, { ...ended, trades: book.trades }, RUNS_KEPT);
  const b = await c.venue.reset(start);
  await c.kv.del(`engine:last:${PAPER_ID}`);
  return { status: "reset", paper: true, account: PAPER_ID, balance: b.start, started_at: b.startedAt, ended };
}
