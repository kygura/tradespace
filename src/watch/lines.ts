// Price lines he draws: "tell me when BTC closes above this on the 1d". Live input kept in the desk store, never in a
// file: each has the date it was set and the date it ends. The watch reads them every tick and queues a high
// `line_close` when a closed bar is beyond one (src/watch/triggers.ts lineCandidates). An alert, never an order.
//
//   watch:lines   { lines: Line[] }, written by compare-and-set; added and removed through the agent tools
//                 (line_add, line_remove, lines_list). The store starts with none.
import { randomBytes } from "node:crypto";
import { InputError } from "../core/risk.ts";
import type { Kv } from "../journal/store.ts";
import type { Asset } from "./assets.ts";
import type { Line } from "./types.ts";

export const LINES_KEY = "watch:lines";
export const LINES_MAX = 100;
export const LINE_DAYS = 30;
export const LINE_DAYS_MAX = 365;
export const LINE_TFS = ["1h", "4h", "1d"] as const;
export const LINE_WHEN = ["close_above", "close_below"] as const;
const DAY = 86_400_000;

export const lineLive = (l: Line, now: number): boolean => now < Date.parse(l.validUntil);

/** The coin as the watch names it: "XYZ:NVDA" is NVDA. Undefined when the watch does not follow it. */
export const watchedCoin = (coin: string, assets: readonly Pick<Asset, "symbol" | "hl">[]): string | undefined => {
  const c = coin.trim().toUpperCase();
  return assets.find((a) => a.symbol === c || a.hl.toUpperCase() === c)?.symbol;
};

const linesOf = (v: unknown): Line[] => {
  const l = (v as { lines?: unknown } | null)?.lines;
  return Array.isArray(l) ? (l as Line[]) : [];
};

/** The lines that still stand at `now`, newest first. */
export async function readLines(kv: Kv, now: number): Promise<Line[]> {
  return linesOf((await kv.getVersioned(LINES_KEY)).value).filter((l) => lineLive(l, now));
}

/** Read, change, compare-and-set. Lines past their end are dropped with any write. */
async function change<T>(kv: Kv, now: number, fn: (lines: Line[]) => { lines: Line[]; out: T }): Promise<T> {
  for (let i = 0; i < 8; i++) {
    const { value, version } = await kv.getVersioned(LINES_KEY);
    const r = fn(linesOf(value).filter((l) => lineLive(l, now)));
    if (await kv.setIfVersion(LINES_KEY, version, { lines: r.lines })) return r.out;
  }
  throw new Error("the lines kept changing; retry");
}

const oneOf = <T extends string>(v: unknown, field: string, of: readonly T[]): T => {
  const x = of.find((y) => y === v);
  if (!x) throw new InputError(`${field}: ${of.join(", ")}`);
  return x;
};

/** Adds a line. The same coin, price, direction and timeframe again renews the one there: one alert, not two. */
export async function addLine(kv: Kv, raw: Record<string, unknown>, assets: readonly Pick<Asset, "symbol" | "hl">[], now: number): Promise<Line> {
  const coin = typeof raw.coin === "string" ? watchedCoin(raw.coin, assets) : undefined;
  if (!coin) throw new InputError(`coin: one the watch follows (${assets.map((a) => a.symbol).join(", ")})`);
  const px = raw.price;
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) throw new InputError("price: a positive number");
  const when = oneOf(raw.when, "when", LINE_WHEN);
  const tf = oneOf(raw.timeframe, "timeframe", LINE_TFS);
  const days = raw.expires_in_days ?? LINE_DAYS;
  if (typeof days !== "number" || !(days > 0 && days <= LINE_DAYS_MAX)) throw new InputError(`expires_in_days: over 0, at most ${LINE_DAYS_MAX}`);
  if (raw.label != null && (typeof raw.label !== "string" || raw.label.trim().length > 120)) throw new InputError("label: text up to 120 characters");
  const label = (raw.label as string | undefined)?.trim() || "his line";
  return change(kv, now, (lines) => {
    const same = lines.find((l) => l.coin === coin && l.px === px && l.when === when && l.tf === tf);
    if (!same && lines.length >= LINES_MAX) throw new InputError(`at most ${LINES_MAX} lines; remove one first`);
    const line: Line = { id: same?.id ?? `L${randomBytes(3).toString("hex")}`, coin, label, px, when, tf, setAt: new Date(now).toISOString(), validUntil: new Date(now + days * DAY).toISOString() };
    return { lines: [line, ...lines.filter((l) => l !== same)], out: line };
  });
}

/** Removes a line; null when there is none by that id. */
export async function removeLine(kv: Kv, id: string, now: number): Promise<Line | null> {
  return change(kv, now, (lines) => ({ lines: lines.filter((l) => l.id !== id), out: lines.find((l) => l.id === id) ?? null }));
}
