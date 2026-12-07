#!/usr/bin/env bun
// The desk (docs/desk.md): the agentic loop for the owner's evaluation accounts, and the owner's side of manual
// execution. Breakout has no API: the desk sends tickets to the phone, the owner places them and reports back here.
//
//   bun run desk                                  the loop, forever (health on PORT when set)
//   bun run desk --once                           one manual tick, dry: tickets are printed, nothing recorded or sent
//   bun run desk status                           accounts, room under each limit, positions, unconfirmed tickets, spend
//   bun run desk fill <ticket> --price P [--qty Q]   a ticket was executed (open: creates the position)
//   bun run desk ack <ticket> [--price P]         same as fill, for stop moves, reduces and closes
//   bun run desk skip <ticket>                    a ticket was not placed
//   bun run desk close <positionId> --price P     a position was closed (stop, target or by hand)
//   bun run desk balance <accountId> <balance> [--equity E] [--day-start D]   sync from the firm's dashboard
//   bun run desk path                             Breakout -> USDC -> Propr funding path
import { hlMids } from "../sources/hyperliquid.ts";
import { closePosition, markFilled, markSkipped, setBalance } from "./ledger.ts";
import { runDesk, setupDesk } from "./main.ts";
import { pathStatus, pathText } from "./path.ts";
import { roomText } from "./prompt.ts";

const env = process.env as Record<string, string | undefined>;
const argv = process.argv.slice(2);

/** `--name value` from the arguments, as a positive number, or undefined. Throws on a value that is not one. */
export function flag(args: string[], name: string): number | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = Number((args[i + 1] ?? "").replace(/,/g, ""));
  if (!(v > 0)) throw new Error(`--${name} needs a positive number`);
  return v;
}
const need = (v: string | undefined, what: string) => {
  if (!v || v.startsWith("--")) throw new Error(`missing ${what}`);
  return v;
};

async function main(): Promise<void> {
  const cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : null;
  if (!cmd) return runDesk(env, argv.includes("--once"));
  const d = setupDesk(env, { dry: false });
  const L = d.ledger;
  switch (cmd) {
    case "status": {
      const mids = await hlMids().catch(() => ({}) as Record<string, number>);
      const s = d.spend.state;
      console.log(roomText(d.accounts, d.ctx.book.states(), mids, Date.now()));
      console.log(`\nentries proposed today ${s.entriesToday}/${d.cfg.guards.maxEntriesPerDay} | LLM $${s.usd.toFixed(3)} of $${d.cfg.dailyBudgetUsd} (${d.spend.mode(d.cfg.dailyBudgetUsd)}), ${s.screens} screens, ${s.decisions} decisions | ${d.call ? "LLM mode" : "rules-only (no ANTHROPIC_API_KEY)"}`);
      return;
    }
    case "fill":
    case "ack": {
      const id = need(argv[1], "ticket id").toUpperCase();
      const r = markFilled(id, { price: flag(argv, "price"), qty: flag(argv, "qty") }, L);
      console.log(r.position ? `opened ${r.position.id}: ${r.position.side} ${r.position.qty} ${r.position.coin} @${r.position.entry} stop ${r.position.stop}` : r.closed ? `closed ${r.closed.qty} ${r.closed.coin}: P&L $${r.closed.pnl}` : `ticket ${id} done`);
      console.log(`${r.state.accountId}: balance $${r.state.balance}, equity $${r.state.equity}`);
      return;
    }
    case "skip": {
      const id = need(argv[1], "ticket id").toUpperCase();
      markSkipped(id, L);
      console.log(`ticket ${id} skipped`);
      return;
    }
    case "close": {
      const price = flag(argv, "price");
      if (!price) throw new Error("close needs --price");
      const r = closePosition(need(argv[1], "position id"), { price }, L);
      console.log(`closed ${r.closed.side} ${r.closed.qty} ${r.closed.coin} @${price}: P&L $${r.closed.pnl} | ${r.state.accountId} balance $${r.state.balance}`);
      return;
    }
    case "balance": {
      const id = need(argv[1], "account id");
      const bal = Number(need(argv[2], "balance").replace(/,/g, ""));
      const s = setBalance(id, bal, flag(argv, "equity"), L, flag(argv, "day-start"));
      console.log(`${id}: balance $${s.balance}, equity $${s.equity}, day start $${s.dayStartBalance}`);
      return;
    }
    case "path":
      console.log(pathText(pathStatus(d.accounts, d.ctx.book.states(), d.ctx.path)));
      return;
    default:
      throw new Error(`unknown command ${cmd} (status, fill, ack, skip, close, balance, path)`);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(`desk: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
