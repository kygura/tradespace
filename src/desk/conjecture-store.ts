// Conjectures in the setups inbox: submit (judge, then store armed), the model's requests afterwards, and the catalogue
// both the agent API and the desk read. A conjecture is an inbox setup with a `conjecture` on it, tied to its ledger
// thesis; there is no second store.
import type { Kv } from "../journal/store.ts";
import { readHistory } from "../chain/history.ts";
import { readChain } from "../chain/index.ts";
import type { CalEvent } from "../intel/events.ts";
import { ThesisStore } from "../thesis/store.ts";
import type { Bar } from "../types.ts";
import { crowdText } from "../gates.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import { buildCatalog, ConjectureSchema, judge, type Catalog, type Conjecture, type ConjectureInput, type ConjectureLive, type QuoteCheck } from "./conjecture.ts";
import { blankSetup, changeInbox, LIVE_STATES, SetupError, withEvent, type ManualSetup } from "./inbox.ts";

/** Hours of 1h bars the catalogue reads: 12 weeks for the range, and enough weeks for a weekly ATR. */
export const CATALOG_HOURS = 24 * 120;

export async function readCatalog(kv: Kv, coin: string, now: number, o: { bars1h: Bar[]; mark: number; events: CalEvent[]; forced?: ForcedFlow | null }): Promise<Catalog> {
  const [chain, history, map] = await Promise.all([readChain(kv).catch(() => null), readHistory(kv).catch(() => null), o.forced === undefined ? readForcedMap(kv).catch(() => null) : null]);
  return buildCatalog({ coin, now, mark: o.mark, bars1h: o.bars1h, chain, history, forced: o.forced === undefined ? map?.coins[coin] ?? null : o.forced, events: o.events });
}

export const isLiveConjecture = (s: ManualSetup) => !!s.conjecture && (LIVE_STATES.includes(s.state) || (!!s.conjecture.live && s.conjecture.live.phase !== "done"));

/** Why the thesis named cannot carry this conjecture; null when it can. */
async function thesisProblem(kv: Kv, x: ConjectureInput): Promise<string | null> {
  const store = new ThesisStore(kv);
  const subject = await store.subjectOf(x.thesis_id);
  if (!subject) return `thesis: ${x.thesis_id} is not in the ledger`;
  const t = (await store.read(subject))?.theses.find((y) => y.thesis.id === x.thesis_id)?.thesis;
  if (!t) return `thesis: ${x.thesis_id} is not in the ledger`;
  if (t.status !== "open") return `thesis: ${t.id} is ${t.status}`;
  if (t.subject.kind === "asset" && t.subject.key.toUpperCase() !== x.coin) return `thesis: ${t.id} is about ${t.subject.key}, not ${x.coin}`;
  if (t.stance !== "neutral" && t.stance !== x.side) return `thesis: ${t.id} is ${t.stance}, the conjecture is ${x.side}`;
  return null;
}

export type Submitted = { accepted: true; setup: ManualSetup } | { accepted: false; refusals: string[] };

/** Judge a conjecture and, when nothing is missing, store it armed. A refusal lists every reason and stores nothing. */
export async function submitConjecture(kv: Kv, raw: unknown, o: { now: number; by: string; catalog: (coin: string) => Promise<Catalog>; quote: (url: string, quote: string) => Promise<QuoteCheck>; forcedMaxAgeMin?: number }): Promise<Submitted> {
  const x = ConjectureSchema.parse(raw);
  const n = x.not_priced_in;
  const [cat, thesis, quote] = await Promise.all([o.catalog(x.coin), thesisProblem(kv, x), "url" in n ? o.quote(n.url, n.quote) : undefined]);
  const j = judge(x, cat, { quote, forcedMaxAgeMin: o.forcedMaxAgeMin });
  if (!j.ok || thesis) return { accepted: false, refusals: [...(thesis ? [thesis] : []), ...(j.ok ? [] : j.refusals)] };
  const c = j.conjecture;
  const fact = c.fact.kind === "series" ? `${c.fact.id} over ${c.fact.windowD}d ${c.fact.value} ${c.fact.unit}, above ${Math.round(c.fact.rank * 100)}% of its last ${c.fact.lookbackD} days (${c.fact.src.venue}, ${c.fact.asOf.slice(0, 10)})` : c.fact.kind === "event" ? `${c.fact.name} on ${c.fact.asOf.slice(0, 10)}` : `"${c.fact.quote}" (${c.fact.src.venue}, ${c.fact.asOf.slice(0, 10)})`;
  const setup = await changeInbox(kv, o.now, (doc) => {
    // One conjecture per coin. One that already has an order or a trade stays; one still waiting is replaced. The
    // owner's own setups are never touched.
    const same = doc.items.filter((s) => s.coin === x.coin && isLiveConjecture(s));
    const busy = same.find((s) => s.conjecture!.live && s.conjecture!.live.phase !== "done");
    if (busy) throw new SetupError(`conjecture ${busy.id} on ${x.coin} already has ${busy.conjecture!.live!.phase === "open" ? "an open trade" : "an order resting"}`);
    const at = new Date(o.now).toISOString();
    const s: ManualSetup = {
      ...blankSetup({ now: o.now, by: o.by, taken: new Set(doc.items.map((y) => y.id)) }),
      state: "armed", coin: x.coin, side: x.side, orderType: "limit", entries: [j.entry], stop: j.stop, targets: j.targets, timeframe: x.timeframe,
      expiresAt: new Date(o.now + j.expiresH * 3_600_000).toISOString(),
      rationale: `Priced in: ${crowdText(c.pricedIn.crowd)}${c.pricedIn.stance === "none" ? "" : `, trade ${c.pricedIn.stance} them`}: ${c.pricedIn.why}. Not priced in: ${fact}. ${c.fact.why}`,
      invalidation: `${c.kill.id} at ${c.kill.px}`, tags: ["conjecture"], thesisId: x.thesis_id, timing: { checks: j.checks, forced: false },
      replaces: same.map((y) => y.id), conjecture: c,
    };
    const made = withEvent(s, at, o.by, `conjecture armed: ${c.rest ? `limit rests at ${c.zone.id}` : `waits for ${c.confirm.levelId} and the flow`}`);
    const items = doc.items.map((y) => (made.replaces!.includes(y.id) ? withEvent({ ...y, state: "cancelled" as const, replacedBy: made.id }, at, o.by, `replaced by ${made.id}`) : y));
    return { doc: { ...doc, items: [made, ...items] }, out: made };
  });
  return { accepted: true, setup };
}

export const REQUESTS = ["cancel", "close", "reduce"] as const;
/** What the model may ask for once a conjecture is accepted: less, never more. The desk carries it out on its next pass. */
export function requestOn(s: ManualSetup, action: (typeof REQUESTS)[number], reason: string, o: { now: number; by: string }): ManualSetup {
  const live = s.conjecture?.live;
  if (!s.conjecture) throw new SetupError(`${s.id} is not a conjecture`);
  const at = new Date(o.now).toISOString();
  if (!live) {
    if (action !== "cancel" || !LIVE_STATES.includes(s.state)) throw new SetupError(`${s.id} is ${s.state}: there is ${action === "cancel" ? "nothing to cancel" : `no trade to ${action}`}`);
    return withEvent({ ...s, state: "cancelled" }, at, o.by, `cancelled: ${reason}`);
  }
  if (live.phase === "done") throw new SetupError(`${s.id} is over`);
  if (action === "cancel" ? live.phase !== "resting" : live.phase !== "open") throw new SetupError(`${s.id} is ${live.phase}: ${action} does not apply`);
  return withEvent({ ...s, conjecture: { ...s.conjecture, live: { ...live, request: { at, action, reason } } } }, at, o.by, `asked to ${action}: ${reason}`);
}

export const withLive = (s: ManualSetup, live: ConjectureLive, more: Partial<Conjecture> = {}): ManualSetup => ({ ...s, conjecture: { ...s.conjecture!, ...more, live } });
