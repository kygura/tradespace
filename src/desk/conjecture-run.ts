// The desk loop's pass over conjectures (conjecture.ts, docs/conjecture.md), once per poll, all of it code:
//
//   armed     every part is read again. One that asked for `at_level` rests its limit at the zone at once; the others
//             wait for the confirmation, then rest at the level that confirmed. The engine sizes it from each account's own
//             limits and acts as the account's mode says: dry follows it on paper, approve asks, auto sends.
//   resting   the order is kept, moved to where the zone went, or cancelled (the crowd is no longer where the idea said, the fact is gone or
//             stale, the thesis broke, it expired). A move never touches the stop and never adds size.
//   open      the stop rests at the exchange. On a trade with no take-profit it follows the swings of its own chart, tighter
//             only. The owner gets a ping when the crowd is no longer where the idea said or price reaches a likely end of the move.
//             Nothing but the stop, a target set at entry, or a request to reduce or close takes the trade off.
//
// Every write is a compare-and-set against the setup read, and a setup is marked before its orders go out.
import { ProposalStore, claimProposal } from "../exec/approvals.ts";
import { accountLock } from "../exec/lock.ts";
import { floorQty, roundPx } from "../exec/guards.ts";
import { atr } from "../stats.ts";
import { expireNow } from "../engine/expiry.ts";
import { isOrphan, isRouting, loggedFor, ROUTING, whileRouting } from "./routing.ts";
import { closeRequest, stopsOf, tightenTo, type GuardClient, type StopOrder } from "../guard/propr-guard.ts";
import { tightRound } from "../guard/upkeep.ts";
import { readModes } from "../engine/modes.ts";
import type { AccountOutcome } from "../engine/run.ts";
import { keyGate } from "../agent/key-limits.ts";
import type { Kv } from "../journal/store.ts";
import { toLivePositions, type LivePosition } from "../journal/propr-sync.ts";
import { notTaken, statusOf, submitReduce } from "../orders/send.ts";
import { actsOn, coinOf, isEntry, isOpen } from "../exec/match.ts";
import { isEngineId } from "../engine/orders.ts";
import { TF_HOURS } from "../timeframe.ts";
import { crowdMoved, factGone, movedText, restingUpkeep, topZone, trailedStop, type Catalog, type Conjecture, type ConjectureLive, type Ended, type EndPart, type LiveAccount } from "./conjecture.ts";
import { clearOf, edgeOf, marketLine, readMarket } from "../market-read.ts";
import { withLive } from "./conjecture-store.ts";
import { typeOfInbox, changeInbox, freshRead, isAgentKey, modeOf, readInboxIfMoved, withEvent, type ManualSetup } from "./inbox.ts";
import { costsOf } from "./grade.ts";
import { planGate } from "./plan.ts";
import { qtyDecimals } from "./risk.ts";
import { manage, proposeOpen, type DeskCtx, type OpenIn } from "./tools.ts";
import type { DeskAccount } from "./types.ts";

const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
/** The watch rewrites a waiting setup's timing at least every 15m: older than this, nobody is reading the checks. */
export const TIMING_MAX_AGE_MIN = 40;
/** An order just sent may not be in the account's next read yet. */
const SETTLE_MS = 3 * MIN;

/** The position side of a Propr account, for a trade a conjecture opened. */
export interface PositionOps {
  read(proprId: string, coin: string, side: "long" | "short"): Promise<{ pos: LivePosition; stops: StopOrder[] } | null>;
  tighten(proprId: string, pos: LivePosition, stops: StopOrder[], to: number): Promise<string>;
  /** Take off `frac` of the position at market, reduce-only (1: all of it). */
  reduce(proprId: string, pos: LivePosition, frac: number): Promise<string>;
}

export function positionOps(client: GuardClient, o: { kv: Kv; now: () => number; apiUrl?: string }): PositionOps {
  return {
    async read(id, coin, side) {
      const [pos, orders] = await Promise.all([client.positions(id), client.orders(id)]);
      const live = toLivePositions(pos, orders);
      const p = live.find((x) => x.coin === coin && x.side === side);
      return p ? { pos: p, stops: stopsOf(live, pos, orders)[p.key] ?? [] } : null;
    },
    tighten: (id, pos, stops, to) => tightenTo({ kv: o.kv, client, now: o.now(), apiUrl: o.apiUrl }, id, pos, stops, to),
    async reduce(id, pos, frac) {
      const held = async () => toLivePositions(await client.positions(id), await client.orders(id)).find((x) => x.key === pos.key);
      return accountLock({ PROPR_API_URL: o.apiUrl }, async () => {
        // A position being cut does not add size: what still rests of the engine's entry goes first.
        const resting = (await client.orders(id)).filter((x) => isOpen(x) && isEntry(x) && isEngineId(x.intentId) && coinOf(x) === pos.coin && actsOn(x) === pos.side && x.orderId);
        const stuck: string[] = [];
        for (const x of resting) await client.cancelOrder(id, String(x.orderId)).catch(() => stuck.push(String(x.orderId)));
        const rest = stuck.length ? `; entry ${stuck.join(", ")} could NOT be withdrawn` : "";
        // It may have filled more before the cancel landed.
        const now = resting.length ? await held() : pos;
        if (!now) return `no position left${rest}`;
        const qty = frac >= 1 ? now.qty : floorQty(now.qty * frac, qtyDecimals(now.coin, now.mark));
        if (!(qty > 0)) throw new Error("the part to take off rounds to nothing");
        const req = { ...closeRequest(id, now, o.now()), quantity: String(qty), closePosition: frac >= 1 };
        const st = statusOf(await submitReduce(client, id, { orders: [req] }), req.intentId);
        if (notTaken(st)) throw new Error(`Propr ${st} the order, the position is unchanged${rest}`);
        if (st !== "filled") {
          // Taken but not reported filled: the account says what came of it.
          const left = await held().catch(() => now);
          if ((left?.qty ?? 0) > now.qty - qty + 1e-9) return `${frac >= 1 ? "close" : `reduce by ${qty}`} sent, not confirmed yet (${st ?? "no status"})${rest}`;
        }
        return `${frac >= 1 ? "closed" : `reduced by ${qty}`} at market${rest}`;
      }, { kv: o.kv, reduce: true, accountId: id });
    },
  };
}

export interface ConjectureDeps {
  kv: Kv;
  ctx: DeskCtx;
  /** Fires allowed inside the window, shared with the rest of the inbox. */
  maxFires: number;
  windowMin: number;
  readMaxAgeMin: number;
  maxRiskPct: number | null;
  forcedMaxAgeMin: number;
  catalog: (coin: string, mark: number) => Promise<Catalog>;
  range?: (coin: string, from: number, now: number) => Promise<{ hi: number; lo: number } | null>;
  positions: PositionOps | null;
  wake: (w: { id: string; severity: "low" | "medium" | "high"; text: string; detail: Record<string, unknown> }) => Promise<boolean>;
  /** To the owner's phone. */
  ping: (key: string, title: string, body: string, coin: string) => Promise<void>;
  inspect?: boolean;
}

async function commit(d: ConjectureDeps, s: ManualSetup, fn: (x: ManualSetup) => ManualSetup, what: string): Promise<ManualSetup | null> {
  const now = d.ctx.now();
  return changeInbox(d.kv, now, (doc) => {
    const i = doc.items.findIndex((x) => x.id === s.id);
    const cur = doc.items[i];
    if (!cur || cur.updatedAt !== s.updatedAt) return { doc: null, out: null };
    // A new stamp every time: two writes in one millisecond must not look like the same version.
    const at = iso(Math.max(now, Date.parse(cur.updatedAt) + 1));
    const next = withEvent(fn(cur), at, "desk", what);
    const items = doc.items.slice();
    items[i] = next;
    return { doc: { ...doc, items }, out: next };
  });
}

const said = new Map<string, string>();
/** A waiting reason once, not every poll. */
function once(id: string, why: string): boolean {
  if (said.get(id) === why) return false;
  if (said.size > 500) said.clear();
  said.set(id, why);
  return true;
}

/** Why the model's or the owner's notes stop it, if they do. */
function noted(s: ManualSetup, now: number, maxAgeMin: number): { act: "cancel" | "wait"; why: string } | null {
  const veto = [...s.annotations].reverse().find((a) => a.veto);
  if (veto) return { act: "cancel", why: `vetoed by ${veto.by}: ${veto.text.slice(0, 160)}` };
  const read = freshRead(s, now, maxAgeMin);
  if (read?.verdict === "skip") return { act: "cancel", why: `${read.by}'s read says skip: ${read.thesis.slice(0, 160)}` };
  if (read?.verdict === "hold") return { act: "wait", why: `${read.by}'s read says hold` };
  return null;
}

const thesisBroke = (s: ManualSetup): string | null =>
  s.timingState?.state === "stale" ? s.timingState.reason : s.timingState?.thesis?.invalidationTriggered ? `an invalidation of thesis ${s.thesisId} is triggered` : s.timingState?.thesis?.status === "missing" ? `thesis ${s.thesisId} is not in the ledger` : null;

/** What each account did with the order. An account that refused is left out, with its reason in `no`. */
export function accountsFrom(out: AccountOutcome[], sent: Array<{ accountId: string; orderIds: string[] }>): { accounts: LiveAccount[]; no: string[] } {
  const accounts: LiveAccount[] = [], no: string[] = [];
  for (const o of out) {
    const dec = o.decision;
    if (o.rejected?.length || o.skipped || o.unreadable || !dec?.accepted) { no.push(`${o.accountId}: ${o.rejected?.join("; ") ?? o.skipped ?? o.unreadable ?? "refused"}`); continue; }
    const st = o.result?.status;
    if (st === "failed" || st === "refused") { no.push(`${o.accountId}: ${o.result!.reasons.join("; ") || st}`); continue; }
    const base = { accountId: o.accountId, qty: dec.qty, riskUsd: dec.riskUsd };
    if (st === "placed") accounts.push({ ...base, status: "resting", orderIds: sent.find((x) => x.accountId === o.accountId)?.orderIds ?? o.result!.orderIds ?? [] });
    else if (st === "proposed" || st === "ticketed") accounts.push({ ...base, status: "asked", orderIds: [], note: st === "proposed" ? `proposal ${o.result!.proposalId ?? ""}` : `ticket ${o.result!.ticketId ?? ""}` });
    else accounts.push({ ...base, status: "paper", orderIds: [] });
  }
  return { accounts, no };
}

function order(s: ManualSetup, c: Conjecture, entry: number, now: number, o: { stop: number; accounts?: string[]; why: string; salt: string; riskCap?: OpenIn["riskCap"] }): OpenIn & { outcomes: AccountOutcome[]; sentOrders: Array<{ accountId: string; orderIds: string[] }> } {
  return {
    origin: "conjecture", coin: s.coin, side: s.side, orderType: "limit", entry, stop: o.stop, targets: s.targets, ...(c.exit.kind === "owner" ? { exit: "owner" as const } : {}), timeframe: c.timeframe,
    reason: `conjecture ${s.id}: ${o.why} | ${s.rationale}`.slice(0, 480), ...(s.stopAtCluster ? { stopAtCluster: s.stopAtCluster } : {}), setup: `inbox_${s.id}`, setupType: typeOfInbox(s), horizonH: c.horizonH, trigger: c.rest ? `limit at ${c.zone.id}` : `confirmed at ${c.confirm.levelId}`, invalidation: `kill ${c.kill.id} at ${c.kill.px}`,
    expiryMin: Math.max(10, Math.round((Date.parse(s.expiresAt!) - now) / MIN)), idSalt: o.salt, ...(o.accounts ? { accounts: o.accounts } : {}), ...(o.riskCap ? { riskCap: o.riskCap } : {}), outcomes: [], sentOrders: [],
  };
}

/** One pass over every conjecture. Returns journal lines; one conjecture's failure never stops the rest. */
export async function runConjectures(d: ConjectureDeps, mids: Record<string, number>): Promise<string[]> {
  const doc = await readInboxIfMoved(d.kv);
  const out: string[] = [];
  const fires = doc.items.filter((x) => x.fired && d.ctx.now() - Date.parse(x.fired.at) < d.windowMin * MIN).length;
  let placed = 0;
  for (const s of doc.items.filter((x) => x.conjecture)) {
    const c = s.conjecture!, mark = mids[s.coin] ?? 0;
    if (d.inspect || !(mark > 0)) continue;
    try {
      if (!c.live) {
        if (s.state !== "armed" || s.needsPreview) continue;
        if (await arm(d, s, c, mark, fires + placed >= d.maxFires, out)) placed++;
      } else if (c.live.phase === "resting" && !c.live.accounts.length && isRouting(s)) {
        if (isOrphan(s, d.ctx.now())) await cutOff(d, s, c.live, out);
      } else if (c.live.phase === "resting") await rest(d, s, c, c.live, mark, out);
      else if (c.live.phase === "open") await open(d, s, c, c.live, mark, out);
    } catch (e) {
      out.push(`conjecture ${s.id}: ${(e as Error).message}`);
    }
  }
  return out;
}

/** Its send was cut off by a restart. What the engine logged is taken up again; what it did not log is unknown, so any
 * order from it is withdrawn at the next expiry sweep (a fill keeps its stop) and the owner is told. */
async function cutOff(d: ConjectureDeps, s: ManualSetup, live: ConjectureLive, out: string[]): Promise<void> {
  const now = d.ctx.now();
  const sent = await loggedFor(d.kv, s);
  const accounts: LiveAccount[] = [];
  for (const r of sent) {
    const base = { accountId: r.accountId, qty: r.riskUsd / Math.abs(live.entry - live.stop), riskUsd: r.riskUsd };
    if (r.status === "placed") accounts.push({ ...base, status: "resting", orderIds: r.orderIds ?? [] });
    else if (r.status === "proposed") accounts.push({ ...base, status: "asked", orderIds: [], note: `proposal ${r.proposalId ?? ""}` });
    else if (r.status === "ticketed") accounts.push({ ...base, status: "asked", orderIds: [], note: `ticket ${r.ticketId ?? ""}` });
  }
  await expireNow(d.kv, { coin: s.coin, side: s.side, since: Date.parse(s.fired!.at), ...(accounts.length ? { except: accounts.map((a) => a.accountId) } : {}) }, now);
  const what = accounts.length ? `sent before the restart: ${accounts.map((a) => `${a.accountId} ${a.status}`).join(", ")}` : "a restart cut its send off and nothing was logged: any order from it is being withdrawn";
  if (!(await commit(d, s, (x) => ({ ...(accounts.length ? withLive(x, { ...live, accounts }) : end(x, "cancelled", live, { at: iso(now), part: "account", why: what })), fired: { at: x.fired!.at, lines: [what] } }), what))) return;
  if (!accounts.length) await d.ping(`conjecture-cut-${s.id}`, `${s.coin} ${s.side}: send interrupted`, `Conjecture ${s.id} was being sent when the server restarted. Any resting order is withdrawn; check ${s.coin} at the firm for a fill.`, s.coin);
  out.push(`conjecture ${s.id}: ${what}`);
}

/** An armed conjecture: read everything again, then rest its order or say what it waits for. True when an order went out. */
/** Whether the key that submitted it may still open trades. What the owner armed or released is his. */
const barredBy = async (d: ConjectureDeps, s: ManualSetup) => {
  const key = s.armKey ?? s.submitKey;
  return isAgentKey(key) ? (await keyGate(d.kv, d.ctx.now()))(key) : null;
};

async function arm(d: ConjectureDeps, s: ManualSetup, c: Conjecture, mark: number, full: boolean, out: string[]): Promise<boolean> {
  const now = d.ctx.now();
  const wait = (why: string) => { if (once(s.id, why)) out.push(`conjecture ${s.id} waits: ${why}`.slice(0, 300)); return false; };
  const drop = async (why: string, part: EndPart) => { if (await commit(d, s, (x) => ({ ...x, state: "cancelled", conjecture: { ...x.conjecture!, ended: { at: iso(now), part, why } } }), `cancelled before any order: ${why}`)) out.push(`conjecture ${s.id} cancelled: ${why}`); return false; };
  const broke = thesisBroke(s);
  if (broke) return drop(broke, "thesis");
  const barred = await barredBy(d, s);
  if (barred) return barred.over ? drop(barred.why, "asked") : wait(barred.why);
  const n = noted(s, now, d.readMaxAgeMin);
  if (n) return n.act === "cancel" ? drop(n.why, "note") : wait(n.why);
  const t = s.timingState;
  if (!t || now - Date.parse(t.at) > TIMING_MAX_AGE_MIN * MIN) return wait("the watch has not read its checks");
  const blind = t.checks.filter((x) => x.status === "unknown");
  if (blind.length || t.checks.length < 2) return wait(`not checkable now: ${blind.map((x) => x.check.kind).join(", ") || "no checks read"}`);
  if (s.decision?.holdUntil && Date.parse(s.decision.holdUntil) > now) return false;

  const cat = await d.catalog(s.coin, mark);
  let entry = s.entries[0]!;
  const u = restingUpkeep(c, s.side, entry, cat, d.forcedMaxAgeMin);
  if (u.act === "cancel") return drop(u.why, u.part);
  if (!c.rest) {
    if (t.state !== "triggered") {
      if (!c.sawUnmet && t.checks.some((x) => x.status === "contradicted")) await commit(d, s, (x) => ({ ...x, conjecture: { ...x.conjecture!, sawUnmet: true } }), "seen unconfirmed");
      return wait(t.reason);
    }
    if (!c.sawUnmet) return drop("its confirmation was already true when it was written, so it confirms nothing", "note");
  }
  if (u.act === "move") entry = u.entry;
  if (s.side === "long" ? entry > mark : entry < mark) return wait(`price ${mark} is already through the entry ${r2(entry)}`);
  // Last, so its confirmation is watched meanwhile: the checker's answer, or the owner's when it says drop.
  const g = planGate(s);
  if (g) return wait(g.why);
  if (full) return wait(`the most orders for ${Math.round(d.windowMin / 60)}h have gone out`);

  // Marked before anything goes out, so a restart never sends it twice.
  const live: ConjectureLive = { phase: "resting", since: iso(now), stopSince: iso(now), entry, stop: s.stop, moves: 0, accounts: [], pings: [] };
  const zone = u.act === "move" ? { zone: { ...c.zone, px: u.entry, asOf: u.zoneAsOf } } : {};
  const marked = await commit(d, s, (x) => ({ ...withLive(x, live, { ...zone, entry }), entries: [entry], state: "fired", fired: { at: iso(now), lines: [ROUTING] } }), `resting a limit at ${r2(entry)}, stop ${s.stop}`);
  if (!marked) return false;
  const oin = order(marked, c, entry, now, { stop: s.stop, why: c.rest ? `rests at ${c.zone.id}` : "confirmed, rests at the retest", salt: "c0", ...(d.maxRiskPct != null ? { riskCap: { pct: d.maxRiskPct } } : {}) });
  const text = await whileRouting(s.id, () => proposeOpen(d.ctx, oin)).catch((e) => `routing failed: ${(e as Error).message}`);
  const { accounts, no } = accountsFrom(oin.outcomes, oin.sentOrders);
  const lines = text.split("\n").slice(0, 10);
  const unsure = oin.outcomes.filter((o) => o.result?.unsure).map((o) => o.accountId);
  if (unsure.length) await d.ping(`conjecture-unsure-${s.id}-${now}`, `${s.coin} ${s.side}: send not confirmed`, `Conjecture ${s.id}: Propr gave no clear answer on ${unsure.join(", ")}. The order is withdrawn if it shows up; check ${s.coin} at the firm for a fill.`, s.coin);
  if (!accounts.length) {
    const why = `no account took it: ${(no.join(" | ") || text).slice(0, 220)}`;
    await commit(d, marked, (x) => ({ ...x, state: "armed", fired: null, conjecture: { ...x.conjecture!, live: null }, decision: { at: iso(now), by: "engine", decision: "hold", reason: why, accounts: null, holdUntil: iso(now + 4 * 60 * MIN) } }), why);
    out.push(`conjecture ${s.id}: ${why}`);
    return false;
  }
  const done = await commit(d, marked, (x) => ({ ...withLive(x, { ...x.conjecture!.live!, accounts }), fired: { at: iso(now), lines } }), `orders: ${accounts.map((a) => `${a.accountId} ${a.status}`).join(", ")}${no.length ? `; refused: ${no.join(" | ")}` : ""}`);
  // The setup changed under the send (a cancel, a note): the orders are out, so they are recorded whatever it says now.
  if (!done) await force(d, s.id, (x) => (x.conjecture?.live ? withEvent(withLive(x, { ...x.conjecture.live, accounts }), iso(Date.parse(x.updatedAt) + 1), "desk", "orders recorded") : x));
  await d.wake({ id: `conjecture-${s.id}`, severity: "high", text: `Conjecture ${s.id} ${s.side} ${s.coin}: limit resting at ${r2(entry)}, stop ${s.stop}. ${lines.join(" | ")}`.slice(0, 900), detail: { type: "conjecture_resting", setupId: s.id, coin: s.coin } });
  out.push(`conjecture ${s.id} rests at ${r2(entry)}: ${lines.join(" || ")}`.slice(0, 400));
  return true;
}

/** A paper trade in R after costs: the entry is a resting limit, each exit pays the fee, and one at market (a stop, a
 * close at the mark) also the slippage. The same costs as the graded setups (grade.ts costsOf). Pure. */
export function paperR(side: "long" | "short", entry: number, stop: number, exits: Array<{ px: number; frac: number; market: boolean }>, costs: { feeBpsPerSide: number; slippageBps: number }): number {
  const dir = side === "long" ? 1 : -1, fee = costs.feeBpsPerSide / 1e4, slip = costs.slippageBps / 1e4;
  return exits.reduce((t, x) => t + x.frac * (dir * (x.px - entry) - fee * (entry + x.px) - (x.market ? slip * x.px : 0)), 0) / Math.abs(entry - stop);
}

const force = (d: ConjectureDeps, id: string, fn: (x: ManualSetup) => ManualSetup) =>
  changeInbox(d.kv, d.ctx.now(), (doc) => ({ doc: { ...doc, items: doc.items.map((x) => (x.id === id ? fn(x) : x)) }, out: null }));

const deskAccount = (d: ConjectureDeps, id: string): DeskAccount | undefined => d.ctx.accounts.find((a) => a.id === id);

/** Take one account's unfilled order back. False: it could not be withdrawn, most likely because it filled. */
async function withdraw(d: ConjectureDeps, s: ManualSetup, a: LiveAccount, why: string): Promise<{ ok: boolean; note: string }> {
  if (a.status === "paper") return { ok: true, note: "paper" };
  if (a.status === "asked") {
    const id = a.note?.split(" ")[1] ?? "";
    if (a.note?.startsWith("ticket")) return { ok: true, note: await manage(d.ctx, { kind: "cancel", ticketId: id, reason: why }).catch((e) => (e as Error).message) };
    const res = await new ProposalStore(d.kv).mutate((l) => claimProposal(l, id, "rejected", d.ctx.now()));
    // Being sent or already placed: the next pass reads what came of it.
    return "error" in res && !/expired|rejected|refused|failed|superseded|No such/.test(res.error) ? { ok: false, note: res.error } : { ok: true, note: "proposal withdrawn" };
  }
  const acc = deskAccount(d, a.accountId);
  if (!acc) return { ok: false, note: "account not found" };
  return (await d.ctx.broker(acc).cancelOrders?.(acc, s.coin, a.orderIds)) ?? { ok: false, note: "no cancel by order id on this account" };
}

/** Has this account's order filled, or gone? */
async function look(d: ConjectureDeps, s: ManualSetup, live: ConjectureLive, a: LiveAccount, range: { hi: number; lo: number } | null, mark: number): Promise<LiveAccount> {
  const long = s.side === "long", now = d.ctx.now();
  if (a.status === "paper") {
    const ext = long ? Math.min(range?.lo ?? mark, mark) : Math.max(range?.hi ?? mark, mark);
    // A touch may leave a resting limit unfilled behind the queue: paper counts it only when price trades through.
    return (long ? ext < live.entry : ext > live.entry) ? { ...a, status: "open", note: "paper" } : a;
  }
  const st = d.ctx.book.states().find((x) => x.accountId === a.accountId);
  if (a.status === "asked" && a.note?.startsWith("proposal")) {
    const p = (await new ProposalStore(d.kv).list(now)).find((x) => x.id === a.note!.split(" ")[1]);
    if (p?.status === "pending" || p?.status === "sending") return a;
    if (p?.status !== "placed") return { ...a, status: "done", note: `proposal ${p?.status ?? "gone"}` };
    return { ...a, status: "resting", orderIds: (p.result ?? []).map((x) => x.orderId).filter((x): x is string => !!x), note: "approved" };
  }
  if (!st || st.firmUnread) return a;
  // Its own fill sits at the limit price; a position the owner opened by hand on the same coin does not count as one.
  const held = (st.firm?.positions ?? st.positions).some((p) => p.coin === s.coin && p.side === s.side && (p.entry == null || Math.abs(p.entry / live.entry - 1) < 0.005));
  if (held) return { ...a, status: "open" };
  if (a.status === "asked") return st.pending.some((t) => t.id === a.note?.split(" ")[1] && t.status === "sent") ? a : { ...a, status: "done", note: "the ticket is gone" };
  if (now - Date.parse(live.since) < SETTLE_MS || !st.firm?.orders) return a;
  return st.firm.orders.some((o) => o.coin === s.coin && o.side === s.side && o.kind === "entry") ? a : { ...a, status: "done", note: "no order and no position at the firm: filled and closed, or cancelled by hand" };
}

const end = (x: ManualSetup, state: ManualSetup["state"], live: ConjectureLive, ended: Ended): ManualSetup => ({ ...withLive(x, { ...live, phase: "done", request: null }, { ended }), state });

async function rest(d: ConjectureDeps, s: ManualSetup, c: Conjecture, live: ConjectureLive, mark: number, out: string[]): Promise<void> {
  const now = d.ctx.now();
  const range = d.range ? await d.range(s.coin, Date.parse(live.since), now).catch(() => null) : null;
  const seen = await Promise.all(live.accounts.map((a) => (a.status === "open" || a.status === "done" ? a : look(d, s, live, a, range, mark))));
  const changed = JSON.stringify(seen) !== JSON.stringify(live.accounts);
  if (seen.some((a) => a.status === "open")) {
    // Price can go through the entry and the stop between two passes: to reach the stop it must have crossed the entry
    // first, so on paper the stop is then checked from when the order went out, not from this pass.
    const lo = Math.min(range?.lo ?? mark, mark), hi = Math.max(range?.hi ?? mark, mark);
    return filled(d, s, c, { ...live, accounts: seen }, out, s.side === "long" ? lo <= live.stop : hi >= live.stop);
  }
  if (seen.every((a) => a.status === "done")) {
    const why = seen.map((a) => `${a.accountId}: ${a.note ?? "gone"}`).join("; ");
    if (await commit(d, s, (x) => end(x, "cancelled", { ...live, accounts: seen }, { at: iso(now), part: "account", why }), `over without a trade: ${why}`)) out.push(`conjecture ${s.id} over: ${why}`);
    return;
  }
  const cat = await d.catalog(s.coin, mark);
  const n = noted(s, now, d.readMaxAgeMin);
  const broke = thesisBroke(s);
  const u = live.request?.action === "cancel" ? { act: "cancel" as const, part: live.request.part ?? ("asked" as const), why: live.request.reason }
    : Date.parse(s.expiresAt!) <= now ? { act: "cancel" as const, part: "expired" as const, why: "expired" }
    : broke ? { act: "cancel" as const, part: "thesis" as const, why: broke }
    : n ? { act: "cancel" as const, part: "note" as const, why: n.why }
    : restingUpkeep(c, s.side, live.entry, cat, d.forcedMaxAgeMin);
  // A move is a new order. One whose key may open nothing stays where it rests.
  if (u.act === "keep" || (u.act === "move" && (await barredBy(d, s)))) {
    if (changed) await commit(d, s, (x) => withLive(x, { ...live, accounts: seen }), "accounts read");
    return;
  }
  const seen0 = marketLine(await readMarket(d.kv, s.coin, mark, now, d.forcedMaxAgeMin), s.side, { stop: live.stop, atr: cat.atr[c.timeframe] });
  // Withdraw first. One that cannot be withdrawn is left alone with its stop: the next pass reads whether it filled.
  const back: LiveAccount[] = [], stuck: LiveAccount[] = [];
  const notes: string[] = [];
  for (const a of seen.filter((x) => x.status !== "done")) {
    const w = await withdraw(d, s, a, u.why).catch((e) => ({ ok: false, note: (e as Error).message }));
    notes.push(`${a.accountId}: ${w.note}`);
    (w.ok ? back : stuck).push(a);
  }
  const over = seen.filter((x) => x.status === "done");
  if (u.act === "cancel") {
    const accounts = [...over, ...stuck, ...back.map((a) => ({ ...a, status: "done" as const, orderIds: [], note: "withdrawn" }))];
    const next = await commit(d, s, (x) => (stuck.length ? withLive(x, { ...live, accounts, request: { at: iso(now), action: "cancel", reason: u.why, part: u.part } }) : end(x, u.why === "expired" ? "expired" : "cancelled", { ...live, accounts }, { at: iso(now), part: u.part, why: u.why })), `${stuck.length ? "withdrawing" : "withdrawn"}: ${u.why} (${notes.join("; ")})${seen0 ? ` | market: ${seen0}` : ""}`);
    if (!next) await force(d, s.id, (x) => (x.conjecture?.live ? withLive(x, { ...x.conjecture.live, accounts, request: { at: iso(now), action: "cancel", reason: u.why, part: u.part } }) : x));
    if (once(s.id, `withdrawn ${u.why}`)) {
      out.push(`conjecture ${s.id} ${stuck.length ? "could not withdraw every order" : "withdrawn"}: ${u.why}`);
      await d.wake({ id: `conjecture-off-${s.id}`, severity: "medium", text: `Conjecture ${s.id} ${s.side} ${s.coin} withdrawn: ${u.why}`, detail: { type: "conjecture_withdrawn", setupId: s.id, coin: s.coin } });
    }
    return;
  }
  // Move: the same stop, and per account no more coins than the order it replaces.
  const moves = live.moves + 1, moved: LiveAccount[] = [];
  const dist = Math.abs(u.entry - live.stop);
  for (const a of back) {
    if (a.status === "asked") { moved.push({ ...a, status: "done", note: "withdrawn: the zone moved" }); }
    const oin = order(s, c, u.entry, now, { stop: live.stop, accounts: [a.accountId], why: u.why, salt: `c${moves}`, riskCap: { usd: a.qty * dist, ...(d.maxRiskPct != null ? { pct: d.maxRiskPct } : {}) } });
    await proposeOpen(d.ctx, oin).catch((e) => notes.push(`${a.accountId}: ${(e as Error).message}`));
    const got = accountsFrom(oin.outcomes, oin.sentOrders);
    notes.push(...got.no);
    const g = got.accounts[0];
    const i = moved.findIndex((x) => x.accountId === a.accountId);
    const entry = g ?? { ...a, status: "done" as const, orderIds: [], note: "refused at the new price" };
    if (i >= 0) moved[i] = entry; else moved.push(entry);
  }
  const accounts = [...over, ...stuck, ...moved];
  const next: ConjectureLive = { ...live, entry: moved.some((a) => a.status !== "done") ? u.entry : live.entry, since: iso(now), moves, accounts };
  const write = (x: ManualSetup) => ({ ...withLive(x, next, { entry: next.entry, zone: { ...c.zone, px: u.entry, asOf: u.zoneAsOf } }), entries: [next.entry] });
  const what = `moved ${r2(live.entry)} to ${r2(u.entry)}, stop still ${live.stop}: ${u.why}`;
  if (!(await commit(d, s, write, what))) await force(d, s.id, (x) => (x.conjecture?.live ? write(x) : x));
  out.push(`conjecture ${s.id} ${what} (${notes.join("; ")})`.slice(0, 400));
}

/** The first account filled: the trade is on. Orders still resting elsewhere stay with it. */
async function filled(d: ConjectureDeps, s: ManualSetup, c: Conjecture, live: ConjectureLive, out: string[], ranStop = false): Promise<void> {
  const at = iso(d.ctx.now());
  const paper = live.accounts.every((a) => a.status === "done" || a.note === "paper" || a.status === "paper");
  const next: ConjectureLive = { ...live, phase: "open", filledAt: at, stopSince: paper && ranStop ? live.since : at };
  const ok = await commit(d, s, (x) => ({ ...withLive(x, next), state: "open", fill: { at, price: live.entry, qty: paper ? null : live.accounts.find((a) => a.status === "open")!.qty, accountId: paper ? null : live.accounts.find((a) => a.status === "open")!.accountId, note: paper ? "paper: no order was sent" : "" } }), `${paper ? "paper fill" : "filled"} at ${r2(live.entry)}, stop ${live.stop}`);
  if (!ok) return;
  out.push(`conjecture ${s.id} ${paper ? "filled on paper" : "filled"} at ${r2(live.entry)}`);
  if (!paper) await d.ping(`conj-fill-${s.id}`, `${s.coin} ${s.side} filled at ${r2(live.entry)}`, `Stop ${live.stop} rests at the exchange. ${c.exit.kind === "owner" ? "No take-profit: when to sell is your call." : `Target ${c.exit.px}.`}`, s.coin);
}

/** An open trade: look for its end, carry out a request to take risk off, follow the swings with the stop, and ping. */
async function open(d: ConjectureDeps, s: ManualSetup, c: Conjecture, live: ConjectureLive, mark: number, out: string[]): Promise<void> {
  const now = d.ctx.now(), long = s.side === "long";
  const paper = live.accounts.filter((a) => a.note === "paper" && a.status === "open"), real = live.accounts.filter((a) => a.note !== "paper" && a.status === "open");
  const risk0 = Math.abs(live.entry - s.stop);
  const inR = (px: number) => r2(((long ? px - live.entry : live.entry - px) / risk0));
  const modes = await readModes(d.kv);
  const say = async (key: string, title: string, body: string) => { if (real.length) await d.ping(`${key}-${s.id}`, title, body, s.coin); out.push(`conjecture ${s.id}: ${title}`); };
  // The dearest account's costs, when several follow it.
  const costs = live.accounts.map((a) => costsOf({ coin: s.coin, platform: deskAccount(d, a.accountId)?.platform ?? null })).sort((a, b) => b.feeBpsPerSide - a.feeBpsPerSide)[0] ?? costsOf({ coin: s.coin, platform: null });
  const cuts = live.cuts ?? [], left = 1 - cuts.reduce((t, x) => t + x.frac, 0);
  // Only a paper trade closes at a price known here; a real one's result is the firm's. Only a target is a limit fill.
  const close = async (accounts: LiveAccount[], px: number | null, part: EndPart, how: string) => {
    const res = px == null ? null : r2(paperR(s.side, live.entry, s.stop, [...cuts.map((x) => ({ px: x.px, frac: x.frac, market: true })), { px, frac: left, market: part !== "target" }], costs));
    const ok = await commit(d, s, (x) => ({ ...end(x, "closed", { ...live, accounts, resultR: res }, { at: iso(now), part, why: how }), ...(px != null ? { close: { at: iso(now), price: px, pnlUsd: null, resultPct: r2((res! * risk0 / live.entry) * 100), note: `${how}, ${res}R after fees${cuts.length ? `, ${Math.round((1 - left) * 100)}% taken off before` : ""}${real.length ? "" : " (paper)"}` } } : {}) }), `closed: ${how}${res != null ? ` ${res}R` : ""}`);
    if (ok) await say("conj-end", `${s.coin} ${s.side} closed: ${how}`, res != null ? `${res}R from the entry ${r2(live.entry)}, after fees.` : `Entry ${r2(live.entry)}.`);
  };

  // Orders on other accounts that never filled are not left behind an open trade once the zone is gone.
  const late = live.accounts.filter((a) => a.status === "resting" || a.status === "asked" || a.status === "paper");
  if (late.length && (Date.parse(s.expiresAt!) <= now || live.request || thesisBroke(s))) {
    const w = await Promise.all(late.map((a) => withdraw(d, s, a, "the conjecture is over for new entries").catch(() => ({ ok: false, note: "" }))));
    const off = new Set(late.filter((_, i) => w[i]!.ok).map((a) => a.accountId));
    if (off.size) { await commit(d, s, (x) => withLive(x, { ...live, accounts: live.accounts.map((a) => (off.has(a.accountId) ? { ...a, status: "done", note: "withdrawn" } : a)) }), "unfilled orders withdrawn"); return; }
  } else if (late.length) {
    const range = d.range ? await d.range(s.coin, Date.parse(live.since), now).catch(() => null) : null;
    const seen = await Promise.all(live.accounts.map((a) => (late.includes(a) ? look(d, s, live, a, range, mark) : a)));
    if (JSON.stringify(seen) !== JSON.stringify(live.accounts)) { await commit(d, s, (x) => withLive(x, { ...live, accounts: seen }), "accounts read"); return; }
  }

  // The end. On paper: the stop first, when both traded since the last change.
  if (!real.length && paper.length) {
    const rg = d.range ? await d.range(s.coin, Date.parse(live.stopSince), now).catch(() => null) : null;
    const hi = Math.max(rg?.hi ?? 0, mark), lo = Math.min(rg?.lo ?? Infinity, mark);
    if (long ? lo <= live.stop : hi >= live.stop) return close(live.accounts.map((a) => ({ ...a, status: "done" })), live.stop, live.stop === s.stop ? "kill" : "trailed_stop", live.stop === s.stop ? "the kill traded" : "the trailed stop traded");
    if (c.exit.kind === "target" && (long ? hi >= c.exit.px : lo <= c.exit.px)) return close(live.accounts.map((a) => ({ ...a, status: "done" })), c.exit.px, "target", "target reached");
    if (live.request && live.request.action !== "cancel") {
      if (live.request.action === "close") return close(live.accounts.map((a) => ({ ...a, status: "done" })), mark, "asked", `closed on request: ${live.request.reason.slice(0, 120)}`);
      await commit(d, s, (x) => withLive(x, { ...live, request: null, cuts: [...cuts, { at: iso(now), px: mark, frac: left / 2 }] }), `paper: half taken off at ${mark}`);
      return;
    }
  }
  const held = new Map<string, { pos: LivePosition; stops: StopOrder[] }>();
  if (real.length) {
    const gone = new Set<string>();
    for (const a of real) {
      const acc = deskAccount(d, a.accountId);
      const st = d.ctx.book.states().find((x) => x.accountId === a.accountId);
      if (!acc || !st || st.firmUnread) continue;
      if (acc.proprAccountId && d.positions) {
        const p = await d.positions.read(acc.proprAccountId, s.coin, s.side);
        if (p) held.set(a.accountId, p); else gone.add(a.accountId);
      } else if (!(st.firm?.positions ?? st.positions).some((p) => p.coin === s.coin && p.side === s.side)) gone.add(a.accountId);
    }
    if (gone.size) {
      // What never filled of its entry does not outlive the trade; one already gone is refused, which is fine.
      for (const a of real) if (gone.has(a.accountId) && a.orderIds.length) await d.ctx.broker(deskAccount(d, a.accountId)!).cancelOrders?.(deskAccount(d, a.accountId)!, s.coin, a.orderIds).catch(() => null);
      const accounts = live.accounts.map((a) => (gone.has(a.accountId) ? { ...a, status: "done" as const, note: "position closed" } : a));
      if (gone.size === real.length) return close(accounts, null, "firm", "no position left at the firm");
      await commit(d, s, (x) => withLive(x, { ...live, accounts }), `closed on ${[...gone].join(", ")}`);
      return;
    }
  }
  /** An order goes out only on an account the owner set to auto, with trading on; anywhere else he is asked to do it. */
  const canSend = (a: LiveAccount) => !d.ctx.dry && !!d.positions && held.has(a.accountId) && modeOf(modes, a.accountId) === "auto";
  if (live.request && live.request.action !== "cancel" && real.length) {
    const q = live.request, notes: string[] = [];
    let failed = false;
    // Cleared before it is sent: a request is carried out once.
    const cleared = await commit(d, s, (x) => withLive(x, { ...live, request: null }), `carrying out ${q.action}`);
    if (!cleared) return;
    for (const a of real) {
      const h = held.get(a.accountId);
      if (canSend(a)) notes.push(`${a.accountId}: ${await d.positions!.reduce(deskAccount(d, a.accountId)!.proprAccountId!, h!.pos, q.action === "close" ? 1 : 0.5).catch((e) => ((failed = true), `failed: ${(e as Error).message}`))}`);
      else notes.push(`${a.accountId}: ${q.action === "close" ? "close it" : "take half off"} by hand`);
    }
    const around = marketLine(await readMarket(d.kv, s.coin, mark, now, d.forcedMaxAgeMin), s.side, { stop: live.stop });
    await say(`conj-${q.action}-${now}`, `${s.coin} ${s.side}: ${q.action} ${failed ? "FAILED" : "asked"}`, `${q.reason} | ${notes.join(" | ")}${around ? ` | market: ${around}` : ""}`.slice(0, 700));
    return;
  }

  // The stop follows swings of the trade's own chart, only when no take-profit rests.
  if (c.exit.kind === "owner") {
    const span = TF_HOURS[c.timeframe] * 60 * MIN;
    const bars = (await d.ctx.market.candles(s.coin, c.timeframe, 60).catch(() => [])).filter((b) => b.t + span <= now);
    const raw = trailedStop(s.side, live.stop, Date.parse(live.filledAt!), bars, mark);
    let to = raw == null ? null : tightRound(roundPx(raw, qtyDecimals(s.coin, mark)), s.side);
    let where = `behind the last ${c.timeframe} swing`, around = "";
    if (to != null) {
      // A swing that sits at a cluster: the stop goes past it, or stays where it is when that is no tighter.
      const read = await readMarket(d.kv, s.coin, mark, now, d.forcedMaxAgeMin), a = atr(bars, Math.min(14, Math.max(2, bars.length - 1)));
      const { px, past } = clearOf(read, s.side, to, edgeOf(to, a));
      if (past.length) {
        const names = past.map((z) => z.name).join(" and ");
        const clear = tightRound(px, long ? "short" : "long");
        if (!(long ? clear > live.stop : clear < live.stop)) {
          if (once(s.id, `held ${to}`)) out.push(`conjecture ${s.id}: stop stays at ${live.stop}, the last ${c.timeframe} swing ${to} sits at ${names} and past it is no tighter`);
          to = null;
        } else [to, where] = [clear, `past ${names}, where the last ${c.timeframe} swing sits`];
      }
      if (to != null) around = marketLine(read, s.side, { stop: to, atr: a });
    }
    if (to != null && (long ? to > live.stop && to < mark : to < live.stop && to > mark)) {
      const notes: string[] = [];
      let failed = false;
      for (const a of real) {
        const h = held.get(a.accountId);
        if (h?.pos.stop != null && (long ? h.pos.stop >= to : h.pos.stop <= to)) { notes.push(`${a.accountId}: already at ${h.pos.stop}`); continue; }
        if (canSend(a)) notes.push(`${a.accountId}: ${await d.positions!.tighten(deskAccount(d, a.accountId)!.proprAccountId!, h!.pos, h!.stops, to).catch((e) => ((failed = true), `failed: ${(e as Error).message}`))}`);
        else notes.push(`${a.accountId}: move it by hand`);
      }
      if (failed) { if (once(s.id, `trail ${to}`)) await say(`conj-trail-failed-${to}`, `${s.coin} stop not moved to ${to}`, notes.join(" | ")); return; }
      if (await commit(d, s, (x) => withLive(x, { ...live, stop: to, stopSince: iso(now) }), `stop ${live.stop} to ${to}, ${where}${around ? ` | market: ${around}` : ""}`)) await say(`conj-trail-${to}`, `${s.coin} ${s.side} stop to ${to} (${inR(to)}R)`, `${where[0]!.toUpperCase()}${where.slice(1)}. ${notes.join(" | ")}`);
      return;
    }
  }

  const cat = await d.catalog(s.coin, mark);
  const top = c.exit.kind === "owner" ? topZone(s.side, live.entry, s.stop, c.timeframe, cat) : null;
  const gone = factGone(c.fact, c.horizonH, cat);
  const news: Array<[string, string, string]> = [];
  if (s.timingState?.state === "triggered" && !live.confirmedAt) news.push(["confirmed", `${s.coin} ${s.side} confirmed`, `${s.timingState.reason}. Entry ${r2(live.entry)}, now ${inR(mark)}R.`]);
  const moved = crowdMoved(c.pricedIn, s.side, cat, d.forcedMaxAgeMin);
  if (moved) news.push(["crowd", `${s.coin}: the crowd is ${moved} now`, `Your ${s.side} is at ${inR(mark)}R; ${movedText(c.pricedIn, moved)}. Nothing is sold for you; the stop is ${live.stop}.`]);
  if (top) news.push([`top:${top.id}`, `${s.coin} is at ${top.id} (${r2(top.px)})`, `A likely ${long ? "top" : "bottom"} zone, ${inR(mark)}R from the entry. Nothing is sold for you; the stop is ${live.stop}.`]);
  if (gone) news.push(["fact", `${s.coin} ${s.side}: the reason for the trade is gone`, `${gone}. ${inR(mark)}R from the entry, stop ${live.stop}.`]);
  const broke = thesisBroke(s);
  if (broke) news.push(["thesis", `${s.coin} ${s.side}: its thesis broke`, `${broke}. ${inR(mark)}R from the entry, stop ${live.stop}.`]);
  const fresh = news.filter(([k]) => !live.pings.includes(k));
  if (!fresh.length) return;
  const ok = await commit(d, s, (x) => withLive(x, { ...live, pings: [...live.pings, ...fresh.map(([k]) => k)], ...(fresh.some(([k]) => k === "confirmed") ? { confirmedAt: iso(now) } : {}) }), fresh.map(([, t]) => t).join("; "));
  if (!ok) return;
  for (const [k, title, body] of fresh) {
    await say(`conj-${k}`, title, body);
    await d.wake({ id: `conjecture-${k}-${s.id}`, severity: "high", text: `Conjecture ${s.id}: ${title}. ${body} You may reduce or close (conjecture_request); never add.`, detail: { type: "conjecture_open", setupId: s.id, coin: s.coin, what: k } });
  }
}
