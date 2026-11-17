// His own thesis per coin (docs/research-spec.md): bias, a short written thesis, an invalidation price and a review-by
// date. Stored in the journal (`JournalData.theses`). The plan form only compares a plan with it: advice, never a block.
import type { Side } from "./firms.ts";
import { parseNum } from "./util.ts";

export type Bias = "long" | "short" | "neutral";
export type Thesis = { coin: string; bias: Bias; text: string; invalidation: number | null; review_by: string | null; updated: string };
export type ThesisFit = { fit: "with" | "against" | "neutral" | "none" | "stale"; note: string };

export const THESIS_TEXT_MAX = 1000;
const BIASES: readonly Bias[] = ["long", "short", "neutral"];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const cleanCoin = (x: unknown) => String(x ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);

const validDay = (s: unknown): s is string => typeof s === "string" && DAY_RE.test(s) && Number.isFinite(Date.parse(s + "T00:00:00Z"));

/** Stored theses, cleaned: unusable rows dropped, one per coin (the last one wins). */
export function normalizeTheses(raw: unknown): Thesis[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, Thesis>();
  for (const r of raw as Array<Partial<Thesis> | null>) {
    const coin = cleanCoin(r?.coin);
    if (!coin || !BIASES.includes(r?.bias as Bias)) continue;
    out.set(coin, {
      coin,
      bias: r!.bias as Bias,
      text: typeof r!.text === "string" ? r!.text.slice(0, THESIS_TEXT_MAX) : "",
      invalidation: typeof r!.invalidation === "number" && Number.isFinite(r!.invalidation) && r!.invalidation > 0 ? r!.invalidation : null,
      review_by: validDay(r!.review_by) ? r!.review_by : null,
      updated: typeof r!.updated === "string" && Number.isFinite(Date.parse(r!.updated)) ? r!.updated : new Date(0).toISOString(),
    });
  }
  return [...out.values()].sort((a, b) => a.coin.localeCompare(b.coin));
}

/** A PUT body as a thesis, or the reason it can't be one. */
export function parseThesisInput(coinRaw: string, b: Record<string, unknown>, now: number): { thesis: Thesis } | { error: string } {
  const coin = cleanCoin(coinRaw);
  if (!coin) return { error: "Name the coin" };
  if (!BIASES.includes(b.bias as Bias)) return { error: "Bias is long, short or neutral" };
  if (b.text != null && typeof b.text !== "string") return { error: "The thesis is text" };
  const text = String(b.text ?? "").trim().slice(0, THESIS_TEXT_MAX);
  let invalidation: number | null = null;
  if (b.invalidation != null && b.invalidation !== "") {
    const n = parseNum(b.invalidation);
    if (!Number.isFinite(n) || n <= 0) return { error: "Invalidation is a price above zero, or empty" };
    invalidation = n;
  }
  let review_by: string | null = null;
  if (b.review_by != null && b.review_by !== "") {
    if (!validDay(b.review_by)) return { error: "Review-by is a date (YYYY-MM-DD), or empty" };
    review_by = b.review_by;
  }
  return { thesis: { coin, bias: b.bias as Bias, text, invalidation, review_by, updated: new Date(now).toISOString() } };
}

/** Past its review-by date (the whole day counts, UTC). */
export const thesisStale = (t: Thesis, now: number) => t.review_by != null && t.review_by < new Date(now).toISOString().slice(0, 10);

/** How a plan sits against his own thesis for the coin. Advice only. */
export function thesisFit(theses: Thesis[], pair: string, side: Side, now: number): ThesisFit {
  const t = theses.find((x) => x.coin === pair);
  if (!pair || !t) return { fit: "none", note: pair ? `No thesis written for ${pair}.` : "No coin yet." };
  if (thesisStale(t, now)) return { fit: "stale", note: `Your ${pair} thesis was due for review on ${t.review_by}. Worth rereading before leaning on it.` };
  const inv = t.invalidation != null ? ` Invalidation ${t.invalidation}.` : "";
  if (t.bias === "neutral") return { fit: "neutral", note: `Your ${pair} thesis is neutral.${inv}` };
  if (t.bias === side) return { fit: "with", note: `This ${side} agrees with your ${pair} thesis (${t.bias}).${inv}` };
  return { fit: "against", note: `This ${side} goes against your ${pair} thesis (${t.bias}).${inv}` };
}
