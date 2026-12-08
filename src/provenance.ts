// Provenance for every number code measures and every number a record cites (his rule, Dec 8: "Everything that is
// data and has provenance needs to be backed up and traced by actual data"). A `Src` says where one reading came from:
// the endpoint or computation, the venue, when it was read, and the raw value. No imports: the watch image installs no
// packages and reads this file.
//
// A value is backed when at least one Src with a venue, a valid time and a raw value stands behind it. The model's own
// words (a consensus line, a thesis) are never a source: code stores what the data said beside them and marks the
// model's claim backed only when the data agrees.

export type Src = {
  /** What was read: the endpoint or the computation, e.g. "funding (metaAndAssetCtxs)". */
  source: string;
  /** Who answered: hyperliquid, binance, okx, bybit, calendar, model. */
  venue: string;
  /** When the reading was taken (the watch tick, the bar's close, the fill's time), ISO. */
  at: string;
  /** The raw value as read, before any rounding into a sentence. */
  raw: number | string | null;
};

const iso = (t: number | string) => (typeof t === "number" ? new Date(t).toISOString() : t);

export const src = (source: string, venue: string, at: number | string, raw: Src["raw"]): Src => ({ source, venue, at: iso(at), raw });

/** One reading is backed: a venue other than the model, a parseable time and a raw value. */
export const isBacked = (s: Src | null | undefined): s is Src =>
  !!s && !!s.venue && s.venue !== "model" && !!s.source && Number.isFinite(Date.parse(s.at)) && s.raw !== null && s.raw !== undefined && s.raw !== "";

/** Every source behind a value is backed, and there is at least one. */
export const allBacked = (xs: readonly (Src | null | undefined)[] | null | undefined): boolean => !!xs?.length && xs.every(isBacked);

/** A line of evidence and the readings it was written from. */
export type Proof = { line: string; src: Src[] };
