// Small helpers: number parsing that accepts Spanish formats ("91.200" = 91200, "1,5" = 1.5) and the one-line trade
// parser ("propr eth long 1850 sl 1810 tp 1940 5x").
import type { AcctId, Side } from "./firms.ts";

/** Dollars of slack on the firm-limit checks, so rounding never blocks a trade that fits. */
export const ACCT_ROOM_EPS = 0.5;

export const round2 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

export function parseNum(raw: unknown): number {
  if (typeof raw === "number") return raw;
  let s = String(raw ?? "").trim().replace(/[\s$€]/g, "");
  if (!s) return NaN;
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  if (hasDot && hasComma) s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  // A lone separator followed by three digits groups thousands (91.200 is 91200), unless the first group starts with
  // a zero: 0.105 and 0,105 are decimals.
  else if (hasComma) s = /^[1-9]\d{0,2}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if (hasDot && /^[1-9]\d{0,2}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

const SIDE: Record<string, Side> = { long: "long", buy: "long", l: "long", largo: "long", short: "short", sell: "short", s: "short", corto: "short" };
const ORDER: Record<string, "market" | "limit"> = { limit: "limit", lmt: "limit", market: "market", mkt: "market", mercado: "market" };
const LABEL: Record<string, "stop" | "tp" | "entry" | "risk"> = {
  sl: "stop", stop: "stop", stoploss: "stop", tp: "tp", target: "tp", tgt: "tp", objetivo: "tp", entry: "entry", at: "entry", "@": "entry", e: "entry", entrada: "entry", risk: "risk", riesgo: "risk", r: "risk",
};
const ACCT: Record<string, AcctId> = { propr: "propr", proper: "propr", breakout: "breakout", bo: "breakout" };

export type ParsedLine = { account?: AcctId; pair?: string; side?: Side; order?: "market" | "limit" | "stop"; entry?: number; stop?: number; tp?: number; riskPct?: number; lev?: number };

export function parseLine(raw: string): ParsedLine {
  const out: ParsedLine = {};
  const s = raw
    .toLowerCase()
    .replace(/([a-z@])(?=\d)/g, "$1 ")
    .replace(/(\d)(?=(sl|tp|stop|target|entry)\b)/g, "$1 ")
    .replace(/[:=]/g, " ");
  const toks = s.split(/[\s/]+/).filter(Boolean);
  const loose: number[] = [];
  let pending: "stop" | "tp" | "entry" | "risk" | null = null;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!.replace(/,$/, "");
    const prev = toks[i - 1];
    if (ACCT[t] && !out.account) {
      out.account = ACCT[t];
      continue;
    }
    if (t === "stop" && prev && (SIDE[prev] || /^(buy|sell)$/.test(prev))) {
      out.order = "stop";
      continue;
    }
    if (LABEL[t]) {
      pending = LABEL[t]!;
      continue;
    }
    if (SIDE[t]) {
      out.side = SIDE[t];
      continue;
    }
    if (ORDER[t]) {
      out.order = ORDER[t];
      continue;
    }
    if (/^[a-z]{2,8}(usdt|usdc|usd|perp|-perp)?$/.test(t) && !out.pair) {
      out.pair = t.replace(/(usdt|usdc|usd|-?perp)$/, "").toUpperCase();
      continue;
    }
    if (/^\d[\d.,]*x$/.test(t)) {
      const lv = parseNum(t.slice(0, -1));
      if (Number.isFinite(lv)) out.lev = lv;
      continue;
    }
    const isPct = /%$/.test(t);
    const n = parseNum(t.replace(/%$/, ""));
    if (!Number.isFinite(n)) continue;
    if (isPct || pending === "risk") {
      out.riskPct = n;
      pending = null;
      continue;
    }
    if (pending) {
      out[pending === "tp" ? "tp" : pending] = n;
      pending = null;
      continue;
    }
    loose.push(n);
  }
  for (const k of ["entry", "stop", "tp"] as const) if (out[k] == null && loose.length) out[k] = loose.shift();
  if (!out.side && out.entry != null && out.stop != null) out.side = out.stop < out.entry ? "long" : "short";
  return out;
}

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
