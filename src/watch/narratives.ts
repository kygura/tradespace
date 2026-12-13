// Narratives as data (docs/radar-watch.md): a pending outcome tied to one or more assets, with odds, a timeline, the
// tells that it could resolve early and the move expected on each asset. One file each, narratives/<slug>.json on the
// default branch. Research and the "tradespace events" routine write and update them; the watch only reads them.
//
// The watch does two things with them, both pure and in this file:
//   - confluence: every event is tagged with the open narratives on its asset and whether its direction is with or
//     against what the narrative expects;
//   - narrative_crowded: a narrative nearing resolution while positioning on its asset is crowded the other way.
import { firstSeenOf, type PricedIn, type PricedInLookup } from "./priced-in.ts";
import type { CoinSnapshot, RadarEvent, Severity, Side } from "./types.ts";

const D = 86_400_000;

export type Direction = "up" | "down";
export type Alignment = "with" | "against" | "none";
/** How far out a narrative plays: "long" for a cycle or regime thesis over weeks to months (it sets the lean and the
 * account), "short" for a dated catalyst within about two weeks (it sets timing and conviction). */
export type Horizon = "long" | "short";

export type NarrativeAsset = {
  /** The asset's id in radar/assets.json (BTC, NVDA, ...). */
  symbol: string;
  /** Where this asset should go if the outcome happens. */
  ifYes: Direction;
  note?: string;
};

export type Narrative = {
  slug: string;
  title: string;
  status: "open" | "resolved" | "dropped";
  /** The pending outcome, phrased so that odds is the chance it happens. */
  outcome: string;
  /** 0..1, the chance the outcome happens. */
  odds: number;
  assets: NarrativeAsset[];
  /** Long or short horizon, when set. A label for the routine's weighing, never a filter. */
  horizon?: Horizon;
  /** ISO date by which it should resolve, when there is one. */
  expectedBy?: string;
  /** Free text when there is no date ("before the Q4 earnings"). */
  window?: string;
  /** What would show it resolving early: board meetings, filings, leaks. */
  tells: string[];
  /** Set by research when a tell has shown: it counts as nearing resolution whatever the date. */
  nearing?: boolean;
  /** How it resolved, when it has. */
  resolvedAt?: string;
  resolution?: string;
  history: Array<{ at: string; note: string; odds?: number }>;
};

/** What an event carries about the narratives on its asset. */
export type NarrativeTag = {
  slug: string;
  title: string;
  odds: number;
  horizon: Horizon | null;
  expected: Direction | null;
  expectedBy: string | null;
  alignment: Alignment;
  /** On watch events: when the narrative was first seen (its earliest history line) and how far price and OI on the
   * event's coin have moved since the 1h bar containing it (src/watch/priced-in.ts); null when not covered. */
  firstSeen?: string | null;
  pricedIn?: PricedIn | null;
};

export type NarrativeConfig = {
  /** Within this many days of expectedBy (or past it, still open) a narrative counts as nearing resolution. */
  nearDays: number;
  /** Positioning that counts as crowded: Hyperliquid funding (annualized %) and Binance's account long/short ratio. */
  crowdLongApr: number;
  crowdShortApr: number;
  crowdLsHigh: number;
  crowdLsLow: number;
};

/** Starting values only; radar/config.json can change each under "narratives". */
export const DEFAULT_NARRATIVE: NarrativeConfig = { nearDays: 7, crowdLongApr: 30, crowdShortApr: -5, crowdLsHigh: 2.5, crowdLsLow: 0.9 };

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x.trim() : undefined);
const isDir = (x: unknown): x is Direction => x === "up" || x === "down";
const isHorizon = (x: unknown): x is Horizon => x === "long" || x === "short";

/** Parse one narratives/<slug>.json. Never throws: a file that can't be used comes back as the reason. */
export function parseNarrative(text: string, slugFromName?: string): { narrative: Narrative | null; problem?: string } {
  let raw: Record<string, unknown>;
  try {
    raw = obj(JSON.parse(text));
  } catch {
    return { narrative: null, problem: "not JSON" };
  }
  const slug = str(raw.slug) ?? slugFromName;
  if (!slug) return { narrative: null, problem: "no slug" };
  const odds = typeof raw.odds === "number" && raw.odds >= 0 && raw.odds <= 1 ? raw.odds : null;
  if (odds == null) return { narrative: null, problem: `${slug}: odds must be 0..1` };
  const assets = (Array.isArray(raw.assets) ? raw.assets : [])
    .map(obj)
    .filter((a) => str(a.symbol) && isDir(a.ifYes))
    .map((a) => ({ symbol: str(a.symbol)!.toUpperCase(), ifYes: a.ifYes as Direction, ...(str(a.note) ? { note: str(a.note) } : {}) }));
  if (!assets.length) return { narrative: null, problem: `${slug}: no assets with symbol and ifYes` };
  const status = raw.status === "resolved" || raw.status === "dropped" ? raw.status : "open";
  const expectedBy = str(raw.expectedBy);
  return {
    narrative: {
      slug,
      title: str(raw.title) ?? slug,
      status,
      outcome: str(raw.outcome) ?? "",
      odds,
      assets,
      ...(isHorizon(raw.horizon) ? { horizon: raw.horizon } : {}),
      ...(expectedBy && Number.isFinite(Date.parse(expectedBy)) ? { expectedBy } : {}),
      ...(str(raw.window) ? { window: str(raw.window) } : {}),
      tells: (Array.isArray(raw.tells) ? raw.tells : []).filter((t): t is string => typeof t === "string"),
      ...(raw.nearing === true ? { nearing: true } : {}),
      ...(str(raw.resolvedAt) ? { resolvedAt: str(raw.resolvedAt) } : {}),
      ...(str(raw.resolution) ? { resolution: str(raw.resolution) } : {}),
      history: (Array.isArray(raw.history) ? raw.history : []).map(obj).filter((h) => str(h.at) && str(h.note)).map((h) => ({ at: str(h.at)!, note: str(h.note)!, ...(typeof h.odds === "number" ? { odds: h.odds } : {}) })),
    },
  };
}

/** The move the narrative expects on this asset: the ifYes direction when the outcome is more likely than not. */
export function expectedMove(n: Narrative, symbol: string): Direction | null {
  const a = n.assets.find((x) => x.symbol === symbol.toUpperCase());
  if (!a || n.odds === 0.5) return null;
  if (n.odds > 0.5) return a.ifYes;
  return a.ifYes === "up" ? "down" : "up";
}

/** The direction an event points price, when it has one. Funding, OI and liquidation readings are positioning, not
 * direction: they get none here, and narrative_crowded covers positioning against a narrative. */
export function eventDirection(e: Pick<RadarEvent, "kind" | "side" | "facts">): Direction | null {
  const fromSide = (s?: Side) => (s === "long" ? "up" : s === "short" ? "down" : null);
  switch (e.kind) {
    case "edge":
    case "sweep_a":
    case "sweep_b":
    case "sweep_c":
    case "sweep_abc":
    case "level_sweep":
    case "range_break":
    case "narrative_crowded":
    case "crowded_asymmetry":
      return fromSide(e.side);
    case "move_2sigma": {
      const z = Number(e.facts.z);
      return z > 0 ? "up" : z < 0 ? "down" : null;
    }
    case "line_close": {
      const when = obj(e.facts.line).when;
      return when === "close_above" ? "up" : when === "close_below" ? "down" : null;
    }
    default:
      return null;
  }
}

const openOn = (ns: Narrative[], symbol: string) => ns.filter((n) => n.status === "open" && n.assets.some((a) => a.symbol === symbol.toUpperCase()));

/** Tag an event with the open narratives on its asset. The flag is "with" or "against" only when every narrative
 * with a view agrees; anything else is "none", with the detail per narrative. */
export function tagEvent<E extends RadarEvent>(e: E, ns: Narrative[], priced?: PricedInLookup): E & { narratives: NarrativeTag[]; alignment: Alignment } {
  const dir = eventDirection(e);
  const tags = openOn(ns, e.coin).map((n): NarrativeTag => {
    const expected = expectedMove(n, e.coin);
    const alignment: Alignment = dir && expected ? (dir === expected ? "with" : "against") : "none";
    const tag: NarrativeTag = { slug: n.slug, title: n.title, odds: n.odds, horizon: n.horizon ?? null, expected, expectedBy: n.expectedBy ?? null, alignment };
    if (!priced) return tag;
    const seen = firstSeenOf(n.history);
    return { ...tag, firstSeen: seen == null ? null : new Date(seen).toISOString(), pricedIn: seen == null ? null : priced(e.coin, seen) };
  });
  const views = new Set(tags.map((t) => t.alignment).filter((a) => a !== "none"));
  const alignment: Alignment = views.size === 1 ? [...views][0]! : "none";
  return { ...e, narratives: tags, alignment };
}

/** Nearing resolution: flagged by research, or expectedBy within nearDays (or already past while still open). */
export function nearing(n: Narrative, now: number, cfg: NarrativeConfig = DEFAULT_NARRATIVE): { near: boolean; daysLeft: number | null } {
  const daysLeft = n.expectedBy ? (Date.parse(n.expectedBy) - now) / D : null;
  return { near: n.status === "open" && (n.nearing === true || (daysLeft != null && daysLeft <= cfg.nearDays)), daysLeft };
}

type Candidate = Omit<RadarEvent, "id" | "t"> & { key: string };

/** A narrative nearing resolution while positioning on its asset is crowded the other way: the side that would be
 * forced out if it resolves as expected. Fires on the side the narrative expects. */
export function narrativeCandidates(s: CoinSnapshot, ns: Narrative[], now: number, cfg: NarrativeConfig = DEFAULT_NARRATIVE): Candidate[] {
  const out: Candidate[] = [];
  for (const n of openOn(ns, s.coin)) {
    const expected = expectedMove(n, s.coin);
    const { near, daysLeft } = nearing(n, now, cfg);
    if (!expected || !near) continue;
    const ls = s.longShort.accounts ?? s.longShort.binanceAccounts;
    const lsVenue = s.longShort.accounts != null ? (s.longShort.accountsVenue ?? "binance") : "binance";
    // Crowded the other way: for an expected rise, shorts crowded (funding below crowdShortApr, accounts tilted short);
    // for an expected fall, longs crowded.
    const fundingCrowded = expected === "up" ? s.funding.hl <= cfg.crowdShortApr : s.funding.hl >= cfg.crowdLongApr;
    const lsCrowded = ls != null && (expected === "up" ? ls <= cfg.crowdLsLow : ls >= cfg.crowdLsHigh);
    if (!fundingCrowded && !lsCrowded) continue;
    const soon = n.nearing === true || (daysLeft != null && daysLeft <= 2);
    const severity: Severity = soon && fundingCrowded && lsCrowded ? "high" : "medium";
    const crowd = expected === "up" ? "shorts" : "longs";
    const when = n.nearing ? "a tell has shown" : daysLeft == null ? "no date" : daysLeft < 0 ? `${Math.round(-daysLeft)}d overdue` : `${daysLeft.toFixed(1)}d left`;
    const parts = [fundingCrowded ? `HL funding ${s.funding.hl.toFixed(0)}% APR` : null, lsCrowded ? `${lsVenue[0]!.toUpperCase()}${lsVenue.slice(1)} accounts L/S ${ls!.toFixed(2)}` : null].filter(Boolean);
    out.push({
      key: `${s.coin}|narrative_crowded|${n.slug}`,
      coin: s.coin,
      kind: "narrative_crowded",
      severity,
      side: expected === "up" ? "long" : "short",
      text: `${s.coin}: "${n.title}" nearing resolution (${when}, ${Math.round(n.odds * 100)}% odds, expects ${expected}) with ${crowd} crowded: ${parts.join(", ")}`,
      facts: { narrative: n.slug, odds: n.odds, expected, expectedBy: n.expectedBy ?? null, daysLeft, funding: s.funding, longShort: s.longShort },
    });
  }
  return out;
}

/** Which way the crowd leans on an asset, read from funding, against the move a narrative expects: "with" when the crowd
 * is already positioned for that move, "against" when it is positioned the other way, null when it is not crowded. */
export type Crowd = "with" | "against" | null;

/** A scanner idea's view of one open narrative on its coin. */
export type IdeaNarrativeTag = NarrativeTag & { outcome: string; crowd: Crowd };

/** What a scanner idea carries about the open narratives on its coin. Information only: it never changes the score,
 * the stop, the size or whether the idea is reported. */
export type IdeaNarratives = { tags: IdeaNarrativeTag[]; alignment: Alignment; note: string };

/** The crowd from Hyperliquid funding (annualized %), using the same thresholds as narrative_crowded. */
export function crowdOn(expected: Direction | null, fundingApr: number | null | undefined, cfg: NarrativeConfig = DEFAULT_NARRATIVE): Crowd {
  if (!expected || fundingApr == null || !Number.isFinite(fundingApr)) return null;
  const crowded: Direction | null = fundingApr >= cfg.crowdLongApr ? "up" : fundingApr <= cfg.crowdShortApr ? "down" : null;
  if (!crowded) return null;
  return crowded === expected ? "with" : "against";
}

/** Tag a scanner idea with the open narratives on its coin: for each, whether the idea's side goes with or against the
 * move the narrative expects, its odds and where the crowd leans. Null when no open narrative touches the coin. */
export function tagIdea(idea: { coin: string; side: Side }, ns: Narrative[], fundingApr: number | null | undefined, cfg: NarrativeConfig = DEFAULT_NARRATIVE): IdeaNarratives | null {
  const dir: Direction = idea.side === "long" ? "up" : "down";
  const tags = openOn(ns, idea.coin).map((n): IdeaNarrativeTag => {
    const expected = expectedMove(n, idea.coin);
    const alignment: Alignment = expected ? (dir === expected ? "with" : "against") : "none";
    return { slug: n.slug, title: n.title, outcome: n.outcome, odds: n.odds, horizon: n.horizon ?? null, expected, expectedBy: n.expectedBy ?? null, alignment, crowd: crowdOn(expected, fundingApr, cfg) };
  });
  if (!tags.length) return null;
  const views = new Set(tags.map((t) => t.alignment).filter((a) => a !== "none"));
  const alignment: Alignment = views.size === 1 ? [...views][0]! : "none";
  const crowdWord = (t: IdeaNarrativeTag) => (t.crowd == null ? "" : t.crowd === "with" ? `, crowd already ${t.expected === "up" ? "long" : "short"} for it` : `, crowd ${t.expected === "up" ? "short" : "long"} against it`);
  const one = (t: IdeaNarrativeTag) =>
    `${t.alignment === "none" ? "no view on" : t.alignment} ${t.horizon ? `${t.horizon}-term ` : ""}"${t.title}" (${Math.round(t.odds * 100)}%${t.expected ? `, expects ${t.expected}` : ""}${t.expectedBy ? ` by ${t.expectedBy}` : ""}${crowdWord(t)})`;
  return { tags, alignment, note: `Narratives: ${tags.map(one).join("; ")}` };
}
