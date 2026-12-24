// The desk's owner commands over HTTP (the same ones as `bun run desk <cmd>`, src/desk/cli.ts), so a fill or a balance
// can be reported from the phone with no shell. Mounted by the monolith under /api/desk/ behind the journal password
// (the page's session cookie, or Basic auth with any user name and APP_PASSWORD: src/journal/app.ts).
//
//   GET  /api/desk/status                          accounts, room under each limit, positions, unconfirmed tickets, spend
//   GET  /api/desk/health                          every loop with its note, last error and lease (src/server/main.ts)
//   GET  /api/desk/path                            the Breakout -> USDC -> Propr funding path
//   POST /api/desk/fill     ticket, price [, qty]  a ticket was executed
//   POST /api/desk/ack      ticket [, price, qty]  same as fill, for stop moves, reduces and closes
//   POST /api/desk/skip     ticket                 a ticket was not placed
//   POST /api/desk/close    position, price        a position was closed (stop, target or by hand)
//   POST /api/desk/balance  account, balance [, equity]   sync from the firm's dashboard
//
// Fields come from a JSON body, a form body or the query string (a phone shortcut can send any of them). Answers are
// JSON with a `text` line; `?format=text` (or Accept: text/plain) answers the line alone.
import { hlMids } from "../sources/hyperliquid.ts";
import { closePosition, markFilled, markSkipped, setBalance } from "../desk/ledger.ts";
import type { Desk } from "../desk/main.ts";
import { pathStatus, pathText } from "../desk/path.ts";
import { roomText } from "../desk/prompt.ts";

export const DESK_PREFIX = "/api/desk/";

export interface DeskHttpDeps {
  desk: Desk;
  /** Prices for `status`; default Hyperliquid's mids. */
  mids?: () => Promise<Record<string, number>>;
  /** After every write (the monolith flushes its store mirror here). */
  onChange?: () => Promise<void> | void;
}

class BadInput extends Error {}

async function fieldsOf(req: Request): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URL(req.url).searchParams) out[k] = v;
  if (req.method === "GET" || req.method === "HEAD") return out;
  const type = req.headers.get("content-type") ?? "";
  const text = await req.text();
  if (!text.trim()) return out;
  if (type.includes("application/json") || /^\s*\{/.test(text)) {
    let j: unknown;
    try {
      j = JSON.parse(text);
    } catch {
      throw new BadInput("the body is not valid JSON");
    }
    if (j && typeof j === "object") for (const [k, v] of Object.entries(j)) if (v != null) out[k] = String(v);
  } else {
    for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  }
  return out;
}

const positive = (f: Record<string, string>, k: string, required: boolean): number | undefined => {
  const raw = f[k]?.trim();
  if (!raw) {
    if (required) throw new BadInput(`missing ${k}`);
    return undefined;
  }
  const v = Number(raw.replace(/,/g, ""));
  if (!(v > 0)) throw new BadInput(`${k} needs a positive number`);
  return v;
};
const id = (f: Record<string, string>, k: string, upper = false): string => {
  const v = f[k]?.trim();
  if (!v) throw new BadInput(`missing ${k}`);
  return upper ? v.toUpperCase() : v;
};

/** The handler: a Response for /api/desk/* paths, null for any other. The caller has already checked the owner. */
export function deskHttp(deps: DeskHttpDeps): (req: Request, path: string) => Promise<Response | null> {
  const { desk: d } = deps;
  const L = d.ledger;
  const mids = deps.mids ?? (() => hlMids());
  const reply = (req: Request, text: string, extra: Record<string, unknown> = {}, status = 200) => {
    const wantsText = new URL(req.url).searchParams.get("format") === "text" || (req.headers.get("accept") ?? "").startsWith("text/plain");
    return wantsText
      ? new Response(text + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } })
      : Response.json({ ok: status < 400, text, ...extra }, { status, headers: { "cache-control": "no-store" } });
  };
  const changed = async () => {
    try {
      await deps.onChange?.();
    } catch (e) {
      console.error("desk: mirror after a write failed:", e instanceof Error ? e.message : e);
    }
  };

  return async (req, path) => {
    if (!path.startsWith(DESK_PREFIX)) return null;
    const cmd = path.slice(DESK_PREFIX.length).replace(/\/+$/, "");
    const reads = new Set(["status", "path"]);
    const writes = new Set(["fill", "ack", "skip", "close", "balance"]);
    if (!reads.has(cmd) && !writes.has(cmd)) return reply(req, `unknown desk command ${cmd || "(none)"} (status, path, fill, ack, skip, close, balance)`, {}, 404);
    if (reads.has(cmd) && req.method !== "GET") return reply(req, `${cmd} is a GET`, {}, 405);
    if (writes.has(cmd) && req.method !== "POST") return reply(req, `${cmd} is a POST`, {}, 405);
    try {
      const f = await fieldsOf(req);
      switch (cmd) {
        case "status": {
          const m = await mids().catch(() => ({}) as Record<string, number>);
          const s = d.spend.state;
          const text = `${roomText(d.accounts, d.ctx.book.states(), m, d.ctx.now())}\n\nLLM $${s.usd.toFixed(3)} of $${d.cfg.dailyBudgetUsd} (${d.spend.mode(d.cfg.dailyBudgetUsd)}), ${s.screens} screens, ${s.decisions} decisions | ${d.call ? "LLM mode" : "rules-only (no ANTHROPIC_API_KEY)"}`;
          return reply(req, text, { accounts: d.ctx.book.states(), spend: s });
        }
        case "path": {
          const p = pathStatus(d.accounts, d.ctx.book.states(), d.ctx.path);
          return reply(req, pathText(p), { path: p });
        }
        case "fill":
        case "ack": {
          const t = id(f, "ticket", true);
          const r = markFilled(t, { price: positive(f, "price", false), qty: positive(f, "qty", false) }, L);
          await changed();
          const head = r.position ? `opened ${r.position.id}: ${r.position.side} ${r.position.qty} ${r.position.coin} @${r.position.entry} stop ${r.position.stop}` : r.closed ? `closed ${r.closed.qty} ${r.closed.coin}: P&L $${r.closed.pnl}` : `ticket ${t} done`;
          return reply(req, `${head}\n${r.state.accountId}: balance $${r.state.balance}, equity $${r.state.equity}`, { position: r.position ?? null, closed: r.closed ?? null, state: r.state });
        }
        case "skip": {
          const t = id(f, "ticket", true);
          const s = markSkipped(t, L);
          await changed();
          return reply(req, `ticket ${t} skipped`, { state: s });
        }
        case "close": {
          const price = positive(f, "price", true)!;
          const r = closePosition(id(f, "position", true), { price }, L);
          await changed();
          return reply(req, `closed ${r.closed.side} ${r.closed.qty} ${r.closed.coin} @${price}: P&L $${r.closed.pnl} | ${r.state.accountId} balance $${r.state.balance}`, { closed: r.closed, state: r.state });
        }
        case "balance": {
          const acct = id(f, "account");
          const s = setBalance(acct, positive(f, "balance", true)!, positive(f, "equity", false), L);
          await changed();
          return reply(req, `${acct}: balance $${s.balance}, equity $${s.equity}`, { state: s });
        }
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      // Ledger refusals (no such ticket, missing price, unknown account) are the caller's to fix.
      const status = e instanceof BadInput || /^(ledger|desk-accounts):/.test(m) ? 400 : 500;
      return reply(req, m, {}, status);
    }
    return null;
  };
}
