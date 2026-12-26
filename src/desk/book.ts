// What changed on the book between two reads, in words the owner can act on: which account, which position opened,
// closed or was resized, its side, size, entry and stop, and the balance before and after.
//
// A Propr account's positions are the ones Propr itself holds (state.firm), trades placed by hand included; the desk's
// own ledger only knows its tickets. A balance that moved with no position change is not a fill: funding and rounding
// move it by cents all day, so it is reported only once it is worth half of one of the account's own trades (balanceJumpUsd),
// under its own kind.
// The day-start balance is never compared: the daily reset is not a trade.
import type { ClosedTrade } from "./ledger.ts";
import type { Trigger } from "./loop.ts";
import type { AccountState, DeskAccount, Side, Ticket } from "./types.ts";

/** A balance move with no position change wakes the desk from half of what the account risks on one trade: its own size
 * and its own riskPctPerTrade, so it follows each account's settings. */
export const balanceJumpUsd = (a: DeskAccount) => (a.size * a.policy.riskPctPerTrade) / 100 / 2;

/** One coin and side on one account. `stop`: null is none for the full size, undefined is not known. */
export interface Holding { coin: string; side: Side; qty: number | null; entry: number | null; stop: number | null | undefined }

type WithHistory = AccountState & { closed?: ClosedTrade[]; history?: Ticket[] };

const num = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 1 : x >= 1 ? 4 : 8 });
const usd = (x: number) => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (x: number) => `${x < 0 ? "-" : "+"}${usd(Math.abs(x))}`;
const same = (a: number | null | undefined, b: number | null | undefined) => a === b || (a != null && b != null && Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b)));

/** What the account holds, one row per coin and side; null when it is a Propr or Hyperliquid account not read yet (unknown, not flat). */
export function holdings(s: AccountState, a?: DeskAccount): Map<string, Holding> | null {
  if (a && a.platform !== "breakout" && !s.firm) return null;
  const out = new Map<string, Holding>();
  for (const p of s.firm?.positions ?? s.positions) {
    const row: Holding = { coin: p.coin, side: p.side, qty: p.qty ?? null, entry: p.entry ?? null, stop: p.stop };
    const k = `${p.coin}:${p.side}`, was = out.get(k);
    if (!was) { out.set(k, row); continue; }
    const qty = was.qty != null && row.qty != null ? was.qty + row.qty : null;
    out.set(k, {
      ...row, qty,
      entry: qty && was.entry != null && row.entry != null ? (was.entry * was.qty! + row.entry * row.qty!) / qty : null,
      // Several stops on one side: the nearest to the entries is the one that trades first; one missing means not covered.
      stop: was.stop == null || row.stop == null ? (was.stop === null || row.stop === null ? null : undefined) : p.side === "long" ? Math.max(was.stop, row.stop) : Math.min(was.stop, row.stop),
    });
  }
  return out;
}

const waiting = (s: AccountState) => s.pending.filter((t) => t.status === "sent");

/** Positions and unconfirmed tickets as one string, for "did anything change since the last evaluation". No balance:
 * funding moves it by cents and would make every review look new. */
export const bookKey = (states: AccountState[]) =>
  states.map((s) => [s.accountId, ...[...(holdings(s) ?? new Map<string, Holding>())].map(([k, h]) => `${k}:${h.qty == null ? "?" : Number(h.qty.toPrecision(6))}:${h.stop}`).sort(), ...waiting(s).map((t) => t.id)].join(",")).sort().join("|");

const stopText = (stop: Holding["stop"]) => (stop === null ? "NO STOP" : stop === undefined ? "stop not known" : `stop ${num(stop)}`);
const sizeText = (h: Holding) => `${h.side} ${h.qty == null ? "?" : num(h.qty)} ${h.coin}`;
const entryText = (h: Holding) => (h.entry == null ? "entry not known" : `entry ${num(h.entry)}`);

const ticketText = (t: Ticket) => {
  const i = t.intent;
  return `ticket ${t.id} (${i.kind === "open" ? `${i.side} ${i.coin} ${i.orderType} ${num(i.entry)}, stop ${num(i.stop)}` : i.kind === "cancel" ? `cancel ${i.ticketId}` : `${i.kind} ${i.positionId}`})`;
};

/** The wake triggers for what changed on the book from `last` to `cur`. Pure. An account missing from either read, or a
 * Propr account whose first read this is, has nothing to compare and says nothing. */
export function bookChanges(last: AccountState[], cur: AccountState[], accounts: DeskAccount[]): Trigger[] {
  const out: Trigger[] = [];
  for (const s of cur as WithHistory[]) {
    const was = last.find((x) => x.accountId === s.accountId);
    if (!was) continue;
    const a = accounts.find((x) => x.id === s.accountId), who = a?.label ?? s.accountId;
    const before = holdings(was, a), now = holdings(s, a);
    const fills: string[] = [];
    if (before && now) {
      for (const [k, h] of before) {
        if (now.has(k)) continue;
        const rows = s.firm ? [] : (s.closed ?? []).filter((c) => c.coin === h.coin && c.side === h.side && !((was as WithHistory).closed ?? []).some((x) => x.positionId === c.positionId && x.closedAt === c.closedAt));
        const exit = rows.length ? `, exit ${rows.map((c) => num(c.exit)).join(" and ")}, P&L ${signed(rows.reduce((t, c) => t + c.pnl, 0))}` : "";
        fills.push(`closed ${sizeText(h)} (${entryText(h)}${exit})`);
      }
      for (const [k, h] of now) {
        const p = before.get(k);
        if (!p) { fills.push(`opened ${sizeText(h)}, ${entryText(h)}, ${stopText(h.stop)}`); continue; }
        const stopMoved = h.stop !== undefined && p.stop !== undefined && !same(p.stop, h.stop);
        const key = `${s.accountId}:${k}`;
        if (!same(p.qty, h.qty) && p.qty != null && h.qty != null) {
          fills.push(`${h.qty > p.qty ? "added to" : "reduced"} ${h.side} ${h.coin}: size ${num(p.qty)} -> ${num(h.qty)}, ${entryText(h)}, ${stopText(h.stop)}${stopMoved ? ` (was ${p.stop === null ? "none" : num(p.stop!)})` : ""}`);
        } else if (stopMoved && h.stop === null) {
          out.push({ tier: "hard", kind: "nostop", key: `nostop:${key}`, reason: `${who}: stop REMOVED from ${sizeText(h)}, ${entryText(h)} (was ${num(p.stop!)}): it has NO stop now` });
        } else if (stopMoved) {
          out.push({ tier: "soft", kind: "stopmove", key: `stopmove:${key}:${h.stop}`, reason: `${who}: stop on ${sizeText(h)}, ${entryText(h)}, ${p.stop === null ? `set at ${num(h.stop!)} (had none)` : `moved ${num(p.stop!)} -> ${num(h.stop!)}`}` });
        }
      }
    }
    const d = s.balance - was.balance;
    const cents = Math.abs(d) < 0.005;
    if (fills.length) {
      out.push({ tier: "hard", kind: "fill", key: `fill:${s.accountId}:${bookKey([s])}`, reason: `${who}: ${fills.join("; ")}; balance ${cents ? `${usd(s.balance)}, unchanged` : `${usd(was.balance)} -> ${usd(s.balance)} (${signed(d)})`}` });
    } else if (a && Math.abs(d) >= balanceJumpUsd(a)) {
      out.push({ tier: "hard", kind: "balance", key: `balance:${s.accountId}:${s.balance}`, reason: `${who}: balance ${usd(was.balance)} -> ${usd(s.balance)} (${signed(d)}), ${before && now ? "no open position changed" : "positions at Propr not read"}` });
    }
    const old = new Set(waiting(was).map((t) => t.id)), open = new Set(waiting(s).map((t) => t.id));
    for (const t of waiting(s)) if (!old.has(t.id)) out.push({ tier: "soft", kind: "ticket", key: `ticket:${t.id}:sent`, reason: `${who}: ${ticketText(t)} sent, not confirmed filled yet` });
    for (const t of waiting(was)) {
      if (open.has(t.id)) continue;
      const status = s.history?.find((x) => x.id === t.id)?.status;
      // A filled ticket is the position or stop change above.
      if (status !== "filled") out.push({ tier: "soft", kind: "ticket", key: `ticket:${t.id}:gone`, reason: `${who}: ${ticketText(t)} ${status ?? "no longer waiting"}` });
    }
  }
  return out;
}
