// The live desk chart's price levels for one coin (GET /api/levels, MCP levels_read): the live setups' entry, stop and
// take-profits, the liquidation clusters and the stop clusters, each with where it came from. Ported in shape from
// hypertrade's coin page (CoinDecision's setup levels, the liqmap and stopmap boards of routes/platform.ts). Not the
// thesis Levels tables of levels.ts.
//
// Read-time only: it reads keys that already exist (desk:inbox, desk:setups, stops:latest, watch:forced) and writes
// nothing. The assembly below is pure, so tests need no store and no network.
//
// Sources, in the order the chart draws them:
//   setups   his inbox (logged, armed, held and open setups) and the desk's setups log (ready or dry entries not yet
//            lapsed); a log entry that came from an inbox setup still listed is left to the inbox one, and the same
//            levels sized for several accounts are one setup.
//   liq      the measured liquidation map in stops:latest (`liq`, crawled Hyperliquid positions) when it has the coin,
//            else the watch's estimated clusters from watch:forced, marked estimated.
//   stops    the stop map in stops:latest: reduce-only stops of the crawled wallets.
import type { Kv } from "../journal/store.ts";
import { InputError } from "../core/risk.ts";
import { src, type Src } from "../provenance.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import type { Cluster } from "../watch/types.ts";
import { LIVE_STATES, readInbox, type ManualSetup } from "./inbox.ts";
import { readSetupsSince, type SetupEntry } from "./setups.ts";
import type { Side } from "./types.ts";

export const LEVEL_KINDS = ["entry", "stop", "tp", "liq", "stops"] as const;
export type LevelKind = (typeof LEVEL_KINDS)[number];

/** Where a level came from, in one word the chart prints beside it. */
export type LevelTag = "inbox" | "setups log" | "measured" | "estimated" | "stop map";

export interface ChartLevel {
  kind: LevelKind;
  price: number;
  /** Setups: the trade's side. liq and stops: the side forced out (longs' liquidations and stops sit below the mark). */
  side: Side;
  /** Plain words: "entry 2", "take-profit 1", "nearest long liquidations", "biggest short stops". */
  label: string;
  tag: LevelTag;
  /** The setup it belongs to (entry, stop, tp). */
  setupId?: string;
  /** Notional at the cluster, USD (liq, stops). */
  sizeUsd?: number;
  /** The cluster's price band (liq and stops from stops:latest). */
  band?: [number, number];
  src: Src;
}

export interface LevelSetup {
  id: string;
  origin: "inbox" | "log";
  side: Side;
  /** Inbox state (logged, armed, held, open) or log status (ready, dry). */
  state: string;
  /** Desk accounts it was sized or meant for; empty: every enabled account. */
  accounts: string[];
  at: string;
  expiresAt: string | null;
  /** One line: why, as the proposer wrote it. */
  why: string;
}

export interface ChartLevelsView {
  coin: string;
  at: string;
  setups: LevelSetup[];
  levels: ChartLevel[];
  /** Which liquidation map the liq levels are from; null when neither had the coin. */
  liq: { use: "measured" | "estimated"; at: string | null; coverage: number | null } | null;
  stops: { at: string; coverage: number | null; wallets: number } | null;
  notes: string[];
}

/** The parts of stops:latest this reads (src/stops/loop.ts StopsLatest). */
type StopsDoc = {
  coins?: Array<{ coin: string; at: string; coverage: number | null; wallets: number; long: Cluster | null; biggestLong: Cluster | null; short: Cluster | null; biggestShort: Cluster | null }>;
  liq?: Array<{ coin: string; at: string; coverage: number | null; positions: number; long: Cluster | null; biggestLong: Cluster | null; short: Cluster | null; biggestShort: Cluster | null }>;
};

export interface LevelsInput {
  coin: string;
  now: number;
  inbox: readonly ManualSetup[];
  log: readonly SetupEntry[];
  stops: StopsDoc | null;
  forced: { at: string; coins: Record<string, ForcedFlow> } | null;
  /** Log entries without an expiry count this long after they were built (a timeframe). Default 1d. */
  logWindow?: string;
}

const LOG_WINDOW_DEFAULT = "1d";
const windowMsOf = (w?: string) => (parseTimeframe(w ?? LOG_WINDOW_DEFAULT) ?? parseTimeframe(LOG_WINDOW_DEFAULT)!) * 60_000;
/** Whether a log entry's time is up: its own expiry, else the log window (a timeframe, default 1d) from when it was built. Pure. */
export const lapsedEntry = (e: Pick<SetupEntry, "at" | "expiresAt">, now: number, logWindow?: string): boolean =>
  e.expiresAt ? Date.parse(e.expiresAt) <= now : now - Date.parse(e.at) > windowMsOf(logWindow);
/** How far back the chart reads the log at least (a log entry with an expiry may outlive the window): two days. */
const LIVE_LOG_MIN = parseTimeframe("2d")!;
const pct = (x: number | null) => (x == null ? "unknown" : `${Math.round(x * 1000) / 10}%`);
const good = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/** The four clusters of a set, the same cluster once with both names ("nearest and biggest"). */
function clusterLines(set: { long: Cluster | null; biggestLong: Cluster | null; short: Cluster | null; biggestShort: Cluster | null }): Array<{ c: Cluster; side: Side; which: string }> {
  const out: Array<{ c: Cluster; side: Side; which: string }> = [];
  for (const [c, side, which] of [[set.long, "long", "nearest"], [set.biggestLong, "long", "biggest"], [set.short, "short", "nearest"], [set.biggestShort, "short", "biggest"]] as const) {
    if (!c || !good(c.priceLo) || !good(c.priceHi)) continue;
    const same = out.find((x) => x.side === side && x.c.priceLo === c.priceLo);
    if (same) same.which = `${same.which} and ${which}`;
    else out.push({ c, side, which });
  }
  return out;
}

function inboxSetup(s: ManualSetup): { setup: LevelSetup; levels: ChartLevel[] } {
  const id = `inbox:${s.id}`;
  const at = s.updatedAt || s.createdAt;
  const lv = (kind: LevelKind, price: number, label: string, field: string): ChartLevel => ({ kind, price, side: s.side, label, tag: "inbox", setupId: id, src: src(`setups inbox ${s.id} ${field}`, "tradespace", at, price) });
  const levels: ChartLevel[] = [];
  if (s.state === "open" && s.fill && good(s.fill.price)) levels.push({ ...lv("entry", s.fill.price, "filled entry", "fill.price"), src: src(`setups inbox ${s.id} fill.price`, "tradespace", s.fill.at, s.fill.price) });
  else s.entries.filter(good).forEach((p, i, all) => levels.push(lv("entry", p, all.length > 1 ? `entry ${i + 1}` : "entry", `entries[${i}]`)));
  if (good(s.stop)) levels.push(lv("stop", s.stop, "stop", "stop"));
  s.targets.filter(good).forEach((p, i, all) => levels.push(lv("tp", p, all.length > 1 ? `take-profit ${i + 1}` : "take-profit", `targets[${i}]`)));
  return { setup: { id, origin: "inbox", side: s.side, state: s.state, accounts: s.accounts, at, expiresAt: s.expiresAt, why: s.rationale.slice(0, 240) }, levels };
}

/** Pure: everything the chart draws for one coin. */
export function assembleLevels(i: LevelsInput): ChartLevelsView {
  const coin = i.coin.trim().toUpperCase();
  const notes: string[] = [];
  const setups: LevelSetup[] = [];
  const levels: ChartLevel[] = [];

  // Setups: his inbox first, then the desk's log.
  // A reader's plan nobody armed is on the board, not on the chart.
  const inbox = i.inbox.filter((s) => s.coin.toUpperCase() === coin && !(s.plan?.from === "reader" && s.state === "logged") && (LIVE_STATES.includes(s.state) || s.state === "open"));
  const inboxIds = new Set(inbox.map((s) => s.id));
  for (const s of inbox) {
    const x = inboxSetup(s);
    setups.push(x.setup);
    levels.push(...x.levels);
  }
  const byKey = new Map<string, LevelSetup>();
  for (const e of i.log) {
    if (e.coin.toUpperCase() !== coin || (e.status !== "ready" && e.status !== "dry")) continue;
    if (e.setup?.startsWith("inbox_") && inboxIds.has(e.setup.slice(6))) continue;
    if (lapsedEntry(e, i.now, i.logWindow)) continue;
    const key = `${e.side}|${e.entry}|${e.stop}|${e.targets.join(",")}`;
    const seen = byKey.get(key);
    if (seen) {
      if (e.accountId && !seen.accounts.includes(e.accountId)) seen.accounts.push(e.accountId);
      continue;
    }
    const id = `log:${e.id}`;
    const setup: LevelSetup = { id, origin: "log", side: e.side, state: e.status, accounts: e.accountId ? [e.accountId] : [], at: e.at, expiresAt: e.expiresAt ?? null, why: e.reason.slice(0, 240) };
    byKey.set(key, setup);
    setups.push(setup);
    const lv = (kind: LevelKind, price: number, label: string, field: string): ChartLevel => ({ kind, price, side: e.side, label, tag: "setups log", setupId: id, src: src(`setups log ${e.id} ${field}`, "tradespace", e.at, price) });
    if (good(e.entry)) levels.push(lv("entry", e.entry, "entry", "entry"));
    if (good(e.stop)) levels.push(lv("stop", e.stop, "stop", "stop"));
    e.targets.filter(good).forEach((p, k, all) => levels.push(lv("tp", p, all.length > 1 ? `take-profit ${k + 1}` : "take-profit", `targets[${k}]`)));
  }

  // Liquidation clusters: measured when the stop map's pass has the coin, else the watch's estimate.
  let liq: ChartLevelsView["liq"] = null;
  const measured = i.stops?.liq?.find((c) => c.coin.toUpperCase() === coin) ?? null;
  if (measured) {
    liq = { use: "measured", at: measured.at, coverage: measured.coverage };
    for (const { c, side, which } of clusterLines(measured)) {
      levels.push({
        kind: "liq",
        price: (c.priceLo + c.priceHi) / 2,
        side,
        label: `${which} ${side} liquidations`,
        tag: "measured",
        sizeUsd: Math.round(c.notionalUsd),
        band: [c.priceLo, c.priceHi],
        src: src(`measured liquidation cluster ${c.priceLo}-${c.priceHi}, summed from ${measured.positions} crawled positions, coverage ${pct(measured.coverage)} of both sides of OI (stops:latest liq)`, "hyperliquid", measured.at, Math.round(c.notionalUsd)),
      });
    }
  } else {
    const f = i.forced?.coins[coin] ?? null;
    const items = (f?.pressure ?? []).filter((p) => p.kind === "liq_cluster" && good(p.level));
    if (items.length) {
      liq = { use: "estimated", at: f!.at, coverage: null };
      for (const p of items) {
        const which = /^(nearest|biggest)/.exec(p.note)?.[1] ?? "";
        const est = !/\bmeasured\b/.test(p.note);
        levels.push({
          kind: "liq",
          price: p.level!,
          side: p.side,
          label: `${which ? `${which} ` : ""}${p.side} liquidations`,
          tag: est ? "estimated" : "measured",
          ...(good(p.sizeUsd) ? { sizeUsd: p.sizeUsd } : {}),
          src: p.src[0] ?? src(`liquidation cluster from the trapped-side map (watch:forced)`, "hyperliquid", f!.at, p.level!),
        });
      }
      notes.push("Liquidation clusters are the watch's estimate (modelled from OI added at price): the measured map has no reading for this coin.");
    } else notes.push(`No liquidation clusters for ${coin}: neither the measured map nor the watch's estimate has it.`);
  }

  // Stop clusters from the stop map.
  let stops: ChartLevelsView["stops"] = null;
  const sm = i.stops?.coins?.find((c) => c.coin.toUpperCase() === coin) ?? null;
  if (sm) {
    stops = { at: sm.at, coverage: sm.coverage, wallets: sm.wallets };
    for (const { c, side, which } of clusterLines(sm)) {
      levels.push({
        kind: "stops",
        price: (c.priceLo + c.priceHi) / 2,
        side,
        label: `${which} ${side} stops`,
        tag: "stop map",
        sizeUsd: Math.round(c.notionalUsd),
        band: [c.priceLo, c.priceHi],
        src: src(`resting reduce-only stops ${c.priceLo}-${c.priceHi} of ${sm.wallets} crawled wallets, coverage ${pct(sm.coverage)} of both sides of OI (stops:latest)`, "hyperliquid", sm.at, Math.round(c.notionalUsd)),
      });
    }
  } else notes.push(`No stop map for ${coin}: the stops loop tracks STOPS_COINS only.`);

  return { coin, at: new Date(i.now).toISOString(), setups, levels, liq, stops, notes };
}

/** Reads the four keys and assembles. `window`: how long a log entry with no expiry stays on the chart (a timeframe).
 * `live`: asked for the coin, says which log entries are still alive (src/desk/live-setups.ts); without it only time ends one. */
export async function readLevels(kv: Kv, args: Record<string, unknown>, now = Date.now(), live?: (coin: string) => Promise<(e: SetupEntry) => boolean>): Promise<ChartLevelsView> {
  const coin = typeof args.coin === "string" ? args.coin.trim().toUpperCase() : "";
  if (!/^[A-Z0-9:._-]{1,24}$/i.test(coin)) throw new InputError("coin: a coin symbol, e.g. BTC");
  const window = typeof args.window === "string" && args.window.trim() ? args.window.trim() : undefined;
  if (window && parseTimeframe(window) == null) throw new InputError("window: a timeframe, e.g. 4h or 1d");
  // Only the live log entries matter, and they lapse within a day or two (the log is newest first): read the newest 50,
  // and up to 100 only when all 50 are newer than the window or two days, whichever is longer.
  const windowMin = Math.max(parseTimeframe(window ?? LOG_WINDOW_DEFAULT) ?? 0, LIVE_LOG_MIN);
  const [doc, entries, stops, forced, keep] = await Promise.all([
    readInbox(kv),
    readSetupsSince(kv, now - windowMin * 60_000, { first: 50, cap: 100 }),
    kv.get("stops:latest") as Promise<StopsDoc | null>,
    readForcedMap(kv),
    live?.(coin),
  ]);
  return assembleLevels({ coin, now, inbox: doc.items, log: keep ? entries.filter(keep) : entries, stops, forced, logWindow: window });
}
