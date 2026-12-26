// What the desk's models read: the decider's system prompt (stable text plus each account's rules, so one cached block
// per config), the screener's, and the live account text (balance, room under each limit, positions, open tickets).
import { floorUsdOf, NO_LIMIT } from "../exec/propr-limits.ts";
import { PRINCIPLE } from "../principle.ts";
import { DAY } from "../journal/firms.ts";
import { dayStart, equityAt, floorLevel, room } from "./risk.ts";
import type { AccountState, DeskAccount } from "./types.ts";

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const px = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 1 : x >= 1 ? 4 : 6 });
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** The firm rules and the desk's policy per enabled account, for the system prompt. */
export function rulesText(accounts: DeskAccount[]): string {
  return accounts
    .filter((a) => a.enabled)
    .map((a) => {
      const r = a.rules, p = a.policy;
      const lev = r.leverage.mode === "fixed" ? `FIXED by the firm per coin (${Object.entries(r.leverage.byCoin).map(([c, x]) => `${c} ${x}x`).join(", ")}; others ${r.leverage.default}x): size through quantity only` : `chosen per position up to ${r.leverage.default}x (coin caps apply)`;
      return [
        `- ${a.id} (${a.label}): ${a.platform} ${a.stage}, size ${usd(a.size)}, orders ${a.broker === "manual" ? "placed BY HAND by the owner from a phone alert" : "through the Propr API"}.`,
        `  Target ${r.targetPct == null ? "none (funded)" : `+${r.targetPct}% = ${usd((a.size * r.targetPct) / 100)}`}; ${r.maxDdPct >= NO_LIMIT ? "no drawdown floor" : `max drawdown ${r.maxDdPct}% ${r.ddType} (floor ${usd(floorUsdOf({ ddPct: r.maxDdPct, trailing: r.ddType === "trailing" }, a.size, a.lastRead?.highWater ?? 0))})`}; ${r.dailyLossPct >= NO_LIMIT ? "no firm daily limit" : `daily loss ${r.dailyLossPct}% of the balance at the ${hhmm(r.resetOffsetMin)} UTC reset, measured on equity`}.`,
        `  Leverage ${lev}.`,
        `  Desk policy: risk ${p.riskPctPerTrade}% of balance per trade, at most ${p.maxOpenTrades} open trades, keep ${p.bufferPct}% of size clear of every limit after all stops, full size from R:R ${p.minRR}, under it size shrinks smoothly toward zero ((R:R / ${p.minRR})^2, no cutoff; refused only with no reward after fees), within ${p.protectNearTargetPct}% of the target risk shrinks so one loss cannot undo the pass.`,
      ].join("\n");
    })
    .join("\n");
}

const OF = { new: "opens a new position if filled", entry: "belongs to the resting entry, not live until it fills", position: "protects or closes the held position: leave it", none: "no matching position or entry found at Propr" } as const;

/** What the account holds at Propr, trades placed by hand included. A failed or missing read says so: it never reads as
 * a flat book. */
function firmLines(s: AccountState, marks: Record<string, number>, at: "PROPR" | "HYPERLIQUID" = "PROPR"): string[] {
  const f = s.firm, bad = s.firmUnread;
  const unread = bad ? [`  ${at} NOT READ since ${bad.since.slice(0, 16)}Z (${bad.why}): positions and orders there are UNKNOWN, do not assume the account is flat${f ? "; the last good read follows" : ""}`] : [];
  if (!f) return bad ? unread : [`  ${at} NOT READ yet: positions and orders there are UNKNOWN, do not assume the account is flat`];
  const read = f.readAt ? ` (read ${f.readAt.slice(0, 16)}Z)` : "";
  const held = f.positions.map((p) => {
    const m = marks[p.coin];
    const upnl = m == null || p.entry == null || p.qty == null ? "?" : usd((p.side === "long" ? 1 : -1) * (m - p.entry) * p.qty);
    return `  HELD AT ${at} ${p.side} ${p.qty ?? "?"} ${p.coin} @${p.entry == null ? "?" : px(p.entry)} stop ${p.stop === undefined ? "?" : p.stop === null ? "NONE for the full size" : px(p.stop)} mark ${m == null ? "?" : px(m)} uPnL ${upnl}${read}`;
  });
  const orders = (f.orders ?? []).map((o) => `  ORDER AT ${at} ${o.kind} ${o.side} ${o.qty || "full size"} ${o.coin} at ${o.price == null ? "market" : px(o.price)}: ${OF[o.of]}`);
  return [...unread, ...(held.length ? held : [`  no positions at ${at === "PROPR" ? "Propr" : "Hyperliquid"}${read}`]), ...orders];
}

/** Live numbers per account: equity at the marks, room under the daily limit and the floor, positions and open tickets. */
export function roomText(accounts: DeskAccount[], states: AccountState[], marks: Record<string, number>, now: number): string {
  return accounts
    .filter((a) => a.enabled || states.some((s) => s.accountId === a.id && (s.positions.length || s.pending.length || s.firm?.positions.length)))
    .map((a) => {
      const s = states.find((x) => x.accountId === a.id);
      if (!s) return `${a.id}: no state yet`;
      const rm = room(a, s, marks);
      const eq = equityAt(s, marks);
      const nextReset = dayStart(now, a.rules.resetOffsetMin) + DAY;
      const pos = s.positions.map((p) => {
        const m = marks[p.coin];
        const upnl = m == null ? "?" : usd((p.side === "long" ? 1 : -1) * (m - p.entry) * p.qty);
        return `  POS ${p.id} ${p.side} ${p.qty} ${p.coin} @${px(p.entry)} stop ${p.stop == null ? "NONE" : px(p.stop)} target ${p.target == null ? "-" : px(p.target)} mark ${m == null ? "?" : px(m)} uPnL ${upnl}`;
      });
      const tix = s.pending.filter((t) => t.status === "sent").map((t) => {
        const i = t.intent;
        const what = i.kind === "open" ? `open ${i.side} ${t.qty ?? "?"} ${i.coin} ${i.orderType} ${px(i.entry)} stop ${px(i.stop)} risk ${usd(t.riskUsd ?? 0)}` : i.kind === "cancel" ? `cancel ${i.ticketId}` : `${i.kind} ${i.positionId}`;
        return `  TICKET ${t.id} ${what}, unconfirmed, expires in ${Math.max(0, Math.round((Date.parse(t.expiresAt) - now) / 60_000))}m`;
      });
      return [
        `${a.id}${a.enabled ? "" : " (disabled)"}: balance ${usd(s.balance)} equity ${usd(eq)} day start ${usd(s.dayStartBalance)} | room daily ${usd(rm.dailyUsd)} floor ${usd(rm.floorUsd)} (floor at ${usd(floorLevel(a, s))})${rm.toTargetUsd == null ? "" : ` to target ${usd(rm.toTargetUsd)}`} | binding ${rm.binding} | reset in ${Math.round((nextReset - now) / 60_000)}m`,
        ...(a.platform === "breakout" ? [] : firmLines(s, marks, a.platform === "hyperliquid" ? "HYPERLIQUID" : "PROPR")),
        ...(pos.length || a.platform !== "breakout" ? pos : ["  no positions"]),
        ...tix,
        ...rm.warnings.map((w) => `  ! ${w}`),
      ].join("\n");
    })
    .join("\n");
}

/** The decider's system prompt. Stable for a given account config, so it caches. */
export function systemPrompt(accounts: DeskAccount[]): string {
  return `${PRINCIPLE}

You run a small crypto perps desk whose one job is to PASS prop-firm evaluations, then keep the funded accounts alive.
The money path: pass the Breakout evaluations, withdraw profits as USDC, buy Propr evaluations with them. Passing matters more than the size of the profit:
a breached daily limit or drawdown floor ends an account; a slow week costs nothing.

Accounts and their rules:
${rulesText(accounts)}

How orders reach the firms:
- Breakout has NO API. propose_order turns your intent into a fully sized ticket per eligible account and sends it to the owner's phone. The owner places it
  by hand, minutes later at best, and reports the fill. So: prefer LIMIT entries at a level price is likely to revisit, with an explicit expiry (expiry_min);
  never propose anything that needs sub-minute timing; a market ticket expires in minutes and is for clear, still-valid setups only.
- Tickets are sized by code per account (risk % of balance, room under the daily limit and the floor, the firm's fixed leverage, position caps). You give
  coin, side, entry, stop, targets and the reason; you never pick a quantity. One proposal goes to every enabled account where it fits.
- Never hedge: no account may hold or be sent the opposite side of a coin another desk account holds. Code refuses it; do not try.
- move_stop, reduce, close and cancel_ticket also become tickets for the owner. Stops only ever tighten.
- The setup decides the entry: one that waits for a level (a pullback, a retest) rests there and passes it as level; one whose signal is the
  move itself goes in with a limit near the current price. Code scores
  confidence 0 to 5 from the level, a dated catalyst, the higher timeframe, the narratives and the R:R; the score picks the account's risk rung and refuses nothing.
- mode "chase" goes WITH the coin's BIAS while a volatility window is open: the limit sits at the touch and code re-prices it for a while.
- breakeven_at on propose_order (or set_breakeven on a position) moves the stop to entry once price crosses that price.
- cancel_ticket needs grounds: invalidation_hit, stale_distance, higher_rung_setup, narrative_flip or other. Code verifies what it can;
  unverified grounds go to a reviewer or the ticket stays.
- A BIG MOVE duty in the wake means: look at that coin and answer. A big move is not a reason to trade: unless an entry argues its way in,
  call decline_required with the check that is missing. A factual check that is not true is refused.

How to trade an evaluation:
- Protect the daily limit and the floor first. Read get_accounts_state before acting: the room numbers already count every open stop and unconfirmed ticket.
- Take only setups you can back with a reading from the tools, at a level the tools show: range edges, swept liquidity, the radar's zones. A low R:R shrinks
  the size, nothing more. The stop goes where the idea is wrong, beyond the level, never inside the noise of the chart you read it on: pass that chart as timeframe (code refuses
  stops under its ATR floor; without one it uses the 1h ATR).
- Fewer, better trades. Doing nothing is a fine decision; say why in one journal line. No revenge trades: the engine's stored limits refuse a re-entry on a coin that just lost, and there is no daily count limit, only total-risk limits.
- Near the target, reduce risk: protect the pass. Once the target is reached, propose nothing new on that account and tell the owner.
- Before the daily reset with open risk, decide whether to hold through it (the next day's limit starts from the balance at the reset).
- The higher-timeframe regime from the radar is a fact about where price sits, with a risk limit that is the same for longs and shorts. It favours neither
  side: name the timeframe, the horizon and the level your side rests on.

Each run: read state, decide, act through tools, then write one short journal line (what you did or why nothing). Update the thesis when your view of a
coin or the market changes (levels, bias, what would change your mind), not every run. Numbers in your reasons must come from the tools.`;
}

/** The screener: one cheap call, no tools, a JSON verdict. */
export const SCREENER_SYSTEM = `${PRINCIPLE}

You triage wake-ups for a crypto desk trading prop-firm evaluations by phone alerts. Reply with ONLY a JSON object {"escalate": boolean, "reason": "<=120 chars"}.
Escalate when the snapshot shows something the decider should act on: a fresh radar idea at a level with room in the accounts, price at a key level or near a
position's stop or target, an unconfirmed ticket that no longer fits the tape, a position without a stop, or a picture that changed versus the thesis and the last decision.
Do not escalate when nothing changed since the last decision, when every account lacks room, or for small moves away from any level.`;
