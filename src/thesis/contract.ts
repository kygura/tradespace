// Thesis ledger contract (docs/THESIS.md): one living thesis per subject (an asset or a theme), revised by a research
// agent or the operator. Revisions and evidence are append-only; claims keep a stable id from the revision that added
// them to the one that retired them. Code evaluates every claim's check against the watch's tape (src/thesis/checks.ts):
// no LLM call ever sets a status.
//
// Same shapes, field names and enums as hypertrade's ledger (src/shared/thesisLedger.ts there), so one research prompt
// can target either app. Validated here at the trust boundary with hand-written guards, the way the rest of tradespace
// validates input (src/core/journal.ts): strict objects, unknown fields refused, every error names its field.
import { InputError } from "../core/risk.ts";
import { cleanCoin } from "../journal/thesis.ts";

export const THESIS_LIMITS = { summary: 2000, reason: 1000, claimText: 600, note: 500, addClaims: 12, retireClaims: 50, evidence: 30 } as const;
/** Evidence rows kept per thesis; the oldest are trimmed past this. Revisions are never trimmed. */
export const EVIDENCE_CAP = 200;
/** What an agent reads back before its next run (newest first). */
export const MEMORY_WINDOW = { revisions: 10, evidence: 40 } as const;
export const MAX_LIST = 200;

export type SubjectKind = "asset" | "theme";
/** Asset key: the coin symbol as the rest of tradespace spells it (cleanCoin: "eth" → "ETH"). Theme key: a lowercase slug. */
export type ThesisSubject = { kind: SubjectKind; key: string };

export const THESIS_STATUSES = ["open", "invalidated", "closed"] as const;
export type LedgerThesisStatus = (typeof THESIS_STATUSES)[number];
export const STANCES = ["long", "short", "neutral"] as const;
export type ThesisStance = (typeof STANCES)[number];
export type ThesisAuthor = "agent" | "operator" | "system";

/** The living view. `stance` and `headRev` mirror the head revision. At most one `open` thesis per subject. */
export type LedgerThesis = { id: string; subject: ThesisSubject; status: LedgerThesisStatus; stance: ThesisStance; headRev: number; createdAt: string; updatedAt: string };

/** Append-only: rev 1..n per thesis. `reason` says what changed and why. `runId` null for operator and system revisions. */
export type ThesisRevision = { thesisId: string; rev: number; at: string; author: ThesisAuthor; runId: string | null; stance: ThesisStance; summary: string; reason: string };

export const CMP_OPS = [">", ">=", "<", "<="] as const;
export type CmpOp = (typeof CMP_OPS)[number];

/**
 * A claim's machine check. For an invalidation the check is TRUE when the thesis is wrong. The same kinds, field names
 * and bounds as hypertrade's `ThesisCheckSchema` (src/shared/intel.ts there), so one research prompt targets either app.
 * What each reads here is in src/thesis/checks.ts; a kind this app has no data for (`event_exists`, `funding_z` without
 * a funding history) is accepted and reads unknown, never contradicted. `metric_threshold` series are this app's own.
 */
export type ThesisCheck =
  | { kind: "metric_threshold"; series: string; op: CmpOp; value: number }
  | { kind: "price_vs_level"; asset: string; op: CmpOp; level: number }
  | { kind: "funding_sign"; asset: string; sign: "positive" | "negative" }
  /** price_dir: the price change over the same window must also be up (> 0) or down (< 0). */
  | { kind: "oi_change"; asset: string; window_h: number; op: CmpOp; pct: number; price_dir?: "up" | "down" }
  /** Every closed 1h close in the last window_h hours `op` level. */
  | { kind: "price_held"; asset: string; op: CmpOp; level: number; window_h: number }
  /** The asset's % return minus BTC's over window_h, in percentage points (5 = beats BTC by 5). */
  | { kind: "vs_btc"; asset: string; window_h: number; op: CmpOp; pct: number }
  /** Robust z of the latest hourly funding against the lookback_h hours before it. */
  | { kind: "funding_z"; asset: string; lookback_h: number; op: CmpOp; z: number }
  /** Summed USD liquidation notional of one side over window_h. */
  | { kind: "liquidations"; asset: string; side: "long" | "short"; window_h: number; op: CmpOp; usd: number }
  | { kind: "event_exists"; query: string; since_h: number }
  | { kind: "unknown"; reason?: string };
export type CheckKind = ThesisCheck["kind"];
export const CHECK_KINDS = ["price_vs_level", "price_held", "funding_sign", "funding_z", "oi_change", "vs_btc", "liquidations", "metric_threshold", "event_exists", "unknown"] as const satisfies readonly CheckKind[];

/** `metric_threshold` series: `<metric>:<COIN>`, read from the watch's snapshot of that coin (src/thesis/checks.ts). */
export const METRICS = [
  "funding_apr", // Hyperliquid funding, annualized %
  "funding_apr_binance",
  "funding_apr_bybit",
  "funding_apr_okx",
  "funding_spread", // max − min annualized funding across the four venues, %
  "z_15m", // robust z of the last closed 15m return
  "z_1h",
  "atr_1h_pct", // ATR(14) as % of mark
  "atr_1d_pct",
  "chg_1h", // % price change
  "chg_4h",
  "chg_24h",
  "oi_1h", // % OI change (Hyperliquid in coins, else the CEX one)
  "oi_4h",
  "oi_24h",
  "ls_accounts", // account long/short ratio: OKX, else Binance, else Bybit (snapshot.longShort.accountsVenue)
  "ls_top", // Binance top-trader position ratio
  "taker_buy_1h", // taker buy share of volume, %: Hyperliquid trades, else OKX, else Binance
  "taker_buy_4h",
  "liq_long_1h_usd", // OKX liquidations, USD
  "liq_short_1h_usd",
] as const;
export type Metric = (typeof METRICS)[number];

/** What a check evaluated to, and where the number came from. */
export type ThesisEvidence = { value: number | string | null; source: { label: string; url?: string }; ts: string };

export type LedgerClaimStatus = "supported" | "contradicted" | "unknown" | "triggered" | "clear";
type ClaimBase = {
  /** Stable for the claim's whole life, across revisions. */
  id: string;
  thesisId: string;
  text: string;
  check: ThesisCheck;
  addedRev: number;
  /** The revision that retired it; null while live. */
  retiredRev: number | null;
  checkedAt: string | null;
  /** The observation behind the last check. */
  lastValue: number | string | null;
};
export type LedgerClaim = (ClaimBase & { kind: "claim"; status: "supported" | "contradicted" | "unknown" }) | (ClaimBase & { kind: "invalidation"; status: "triggered" | "clear" | "unknown" });
export type LedgerClaimKind = LedgerClaim["kind"];

export const POLARITIES = ["confirms", "contradicts", "neutral"] as const;
export type EvidencePolarity = (typeof POLARITIES)[number];

/** Where a `record` row points: a watch signal file (signals/<day>/<file>.json) or a narrative (narratives/<slug>.json). */
export const EVIDENCE_RECORD_TABLES = ["signals", "narratives"] as const;
export type EvidenceRecordRef = { table: (typeof EVIDENCE_RECORD_TABLES)[number]; id: string };
/** `observed` is always stored false: nothing in the app fetched the page; the agent says it read it. */
export type WebSource = { url: string; ts: string | null; title: string; observed: boolean };

type EvidenceBase = { id: string; thesisId: string; claimId: string | null; polarity: EvidencePolarity; at: string; runId: string | null; note: string; dedupeKey: string };
/** Append-only. `kind` picks the `source` shape. */
export type LedgerEvidence = (EvidenceBase & { kind: "web"; source: WebSource }) | (EvidenceBase & { kind: "tape"; source: ThesisEvidence }) | (EvidenceBase & { kind: "record"; source: EvidenceRecordRef });

export type NewClaim = { kind: LedgerClaimKind; text: string; check: ThesisCheck };
/** `claimRef`: a live claim id, an index into `addClaims`, or null for the thesis as a whole. */
export type RevisionEvidence = { claimRef: string | number | null; polarity: EvidencePolarity; source: { url: string; title: string; ts: string | null; observed: boolean }; note: string };
/** What an agent (or the operator) submits to revise a subject's thesis, parsed (defaults applied). */
export type RevisionInput = { stance: ThesisStance; summary: string; reason: string; runId: string | null; author: Exclude<ThesisAuthor, "system">; addClaims: NewClaim[]; retireClaimIds: string[]; evidence: RevisionEvidence[] };

/** What an agent reads back before its next run. `revisions` and `evidence` newest first; `claims` live, oldest first. */
export type ThesisMemory = { thesis: LedgerThesis; head: ThesisRevision; claims: LedgerClaim[]; revisions: ThesisRevision[]; evidence: LedgerEvidence[] };
export type ThesisListItem = { thesis: LedgerThesis; head: ThesisRevision; claims: LedgerClaim[] };

// ---------- guards ----------

/** Input that fails the contract: 400 `{error, field}`. An InputError, so the agent API maps it like its own. */
export class ThesisInputError extends InputError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`${field}: ${message}`);
  }
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const fail = (field: string, msg: string): never => {
  throw new ThesisInputError(field, msg);
};
function strict(x: unknown, field: string, allowed: readonly string[]): Obj {
  if (!isObj(x)) return fail(field || "body", "send a JSON object");
  const extra = Object.keys(x).filter((k) => !allowed.includes(k));
  if (extra.length) fail(field ? `${field}.${extra[0]}` : extra[0]!, "unknown field");
  return x;
}
const at = (field: string, k: string) => (field ? `${field}.${k}` : k);
function text(o: Obj, field: string, k: string, max: number, opts: { min?: number; optional?: boolean } = {}): string {
  const v = o[k];
  if (v === undefined && opts.optional) return "";
  if (typeof v !== "string") return fail(at(field, k), "a string");
  const s = v.trim();
  if (s.length < (opts.min ?? 1)) fail(at(field, k), "required");
  if (s.length > max) fail(at(field, k), `at most ${max} characters`);
  return s;
}
function oneOf<T extends string>(o: Obj, field: string, k: string, values: readonly T[]): T {
  const v = o[k];
  if (!values.includes(v as T)) fail(at(field, k), `one of ${values.join(", ")}`);
  return v as T;
}
function num(o: Obj, field: string, k: string, opts: { positive?: boolean } = {}): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) return fail(at(field, k), "a finite number");
  if (opts.positive && v <= 0) fail(at(field, k), "above zero");
  return v;
}
function hours(o: Obj, field: string, k: string, max: number): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) fail(at(field, k), `a whole number of hours, 1 to ${max}`);
  return v as number;
}
const isIso = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s) && Number.isFinite(Date.parse(s));
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
/** Whole hours a windowed check may span (hypertrade's bound). A window past the watch's data (45 days of 1h bars, a
 * 25h OI ring, 24h of OKX liquidations) is accepted and reads unknown. */
export const MAX_WINDOW_H = 2160;

function asset(o: Obj, field: string, k: string): string {
  const v = o[k];
  const c = typeof v === "string" ? cleanCoin(v) : "";
  if (!c || typeof v !== "string" || v.trim().length > 20) fail(at(field, k), "a coin symbol, e.g. ETH");
  return c;
}

/** A subject from path or tool arguments. */
export function parseSubject(kind: unknown, key: unknown): ThesisSubject {
  if (kind !== "asset" && kind !== "theme") return fail("kind", "asset or theme");
  if (typeof key !== "string" || !key.trim()) return fail("key", "required");
  if (kind === "asset") return { kind, key: asset({ key }, "", "key") };
  const k = key.trim();
  if (k.length > 64 || !SLUG.test(k)) fail("key", "a theme key is a lowercase slug (eth-etf-flows), at most 64 characters");
  return { kind, key: k };
}

export const subjectId = (s: ThesisSubject) => `${s.kind}:${s.key}`;

export function parseCheck(x: unknown, field: string): ThesisCheck {
  if (!isObj(x)) return fail(field, "a check object with a kind");
  const kind = x.kind;
  switch (kind) {
    case "metric_threshold": {
      const o = strict(x, field, ["kind", "series", "op", "value"]);
      const s = typeof o.series === "string" ? o.series.trim() : "";
      const m = /^([a-z0-9_]+):([A-Za-z0-9]{1,20})$/.exec(s);
      if (!m || !METRICS.includes(m[1] as Metric)) fail(at(field, "series"), `<metric>:<COIN> with metric one of ${METRICS.join(", ")}`);
      return { kind, series: `${m![1]}:${cleanCoin(m![2])}`, op: oneOf(o, field, "op", CMP_OPS), value: num(o, field, "value") };
    }
    case "price_vs_level": {
      const o = strict(x, field, ["kind", "asset", "op", "level"]);
      return { kind, asset: asset(o, field, "asset"), op: oneOf(o, field, "op", CMP_OPS), level: num(o, field, "level", { positive: true }) };
    }
    case "funding_sign": {
      const o = strict(x, field, ["kind", "asset", "sign"]);
      return { kind, asset: asset(o, field, "asset"), sign: oneOf(o, field, "sign", ["positive", "negative"] as const) };
    }
    case "oi_change": {
      const o = strict(x, field, ["kind", "asset", "window_h", "op", "pct", "price_dir"]);
      const out = { kind, asset: asset(o, field, "asset"), window_h: hours(o, field, "window_h", MAX_WINDOW_H), op: oneOf(o, field, "op", CMP_OPS), pct: num(o, field, "pct") };
      return o.price_dir === undefined ? out : { ...out, price_dir: oneOf(o, field, "price_dir", ["up", "down"] as const) };
    }
    case "price_held": {
      const o = strict(x, field, ["kind", "asset", "op", "level", "window_h"]);
      return { kind, asset: asset(o, field, "asset"), op: oneOf(o, field, "op", CMP_OPS), level: num(o, field, "level", { positive: true }), window_h: hours(o, field, "window_h", MAX_WINDOW_H) };
    }
    case "vs_btc": {
      const o = strict(x, field, ["kind", "asset", "window_h", "op", "pct"]);
      return { kind, asset: asset(o, field, "asset"), window_h: hours(o, field, "window_h", MAX_WINDOW_H), op: oneOf(o, field, "op", CMP_OPS), pct: num(o, field, "pct") };
    }
    case "funding_z": {
      const o = strict(x, field, ["kind", "asset", "lookback_h", "op", "z"]);
      const v = o.lookback_h;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 24 || v > MAX_WINDOW_H) fail(at(field, "lookback_h"), `a whole number of hours, 24 to ${MAX_WINDOW_H}`);
      return { kind, asset: asset(o, field, "asset"), lookback_h: v as number, op: oneOf(o, field, "op", CMP_OPS), z: num(o, field, "z") };
    }
    case "liquidations": {
      const o = strict(x, field, ["kind", "asset", "side", "window_h", "op", "usd"]);
      const usd = num(o, field, "usd");
      if (usd < 0) fail(at(field, "usd"), "zero or more");
      return { kind, asset: asset(o, field, "asset"), side: oneOf(o, field, "side", ["long", "short"] as const), window_h: hours(o, field, "window_h", MAX_WINDOW_H), op: oneOf(o, field, "op", CMP_OPS), usd };
    }
    case "event_exists": {
      const o = strict(x, field, ["kind", "query", "since_h"]);
      return { kind, query: text(o, field, "query", 200), since_h: hours(o, field, "since_h", MAX_WINDOW_H) };
    }
    case "unknown": {
      const o = strict(x, field, ["kind", "reason"]);
      const reason = o.reason === undefined ? undefined : text(o, field, "reason", 300);
      return reason ? { kind, reason } : { kind };
    }
    default:
      return fail(at(field, "kind"), `one of ${CHECK_KINDS.join(", ")}`);
  }
}

/**
 * A check as stored, in today's shape. Before the shared contract tradespace stored `rel_move {asset, vs, window_h, op,
 * pct}`: against BTC it is `vs_btc` with the same fields; against another coin it has no equivalent and becomes an
 * `unknown` check that says what it was. Every other check is returned as is. Pure; used on read (src/thesis/store.ts).
 */
export function upgradeStoredCheck(c: ThesisCheck): ThesisCheck {
  const old = c as unknown as { kind: string; asset: string; vs?: string; window_h: number; op: CmpOp; pct: number };
  if (old.kind !== "rel_move") return c;
  if ((old.vs ?? "BTC") === "BTC") return { kind: "vs_btc", asset: old.asset, window_h: old.window_h, op: old.op, pct: old.pct };
  return { kind: "unknown", reason: `stored as rel_move: ${old.asset} % move minus ${old.vs} over ${old.window_h}h ${old.op} ${old.pct}; only vs BTC is checked now` };
}

function httpsUrl(o: Obj, field: string): string {
  const v = typeof o.url === "string" ? o.url.trim() : "";
  let u: URL | null = null;
  try {
    u = new URL(v);
  } catch {}
  if (!u || u.protocol !== "https:" || u.username || u.password || v.length > 2000) fail(at(field, "url"), "an https URL");
  return v;
}

/**
 * Parses a submitted revision. The caller never decides who wrote it (`author` comes from the credential) or whether a
 * web source was actually seen (`observed` is forced false). Strict: unknown fields are refused. Throws ThesisInputError.
 */
export function parseRevisionInput(raw: unknown, author: Exclude<ThesisAuthor, "system">): RevisionInput {
  const o = strict(raw, "", ["stance", "summary", "reason", "runId", "author", "addClaims", "retireClaimIds", "evidence"]);
  const stance = oneOf(o, "", "stance", STANCES);
  const summary = text(o, "", "summary", THESIS_LIMITS.summary);
  const reason = text(o, "", "reason", THESIS_LIMITS.reason);
  const runId = o.runId == null ? null : text(o, "", "runId", 120);
  const list = (k: string, max: number): unknown[] => {
    const v = o[k];
    if (v === undefined) return [];
    if (!Array.isArray(v)) return fail(k, "a list");
    if (v.length > max) fail(k, `at most ${max}`);
    return v;
  };
  const addClaims = list("addClaims", THESIS_LIMITS.addClaims).map((c, i): NewClaim => {
    const f = `addClaims[${i}]`;
    const co = strict(c, f, ["kind", "text", "check"]);
    return { kind: oneOf(co, f, "kind", ["claim", "invalidation"] as const), text: text(co, f, "text", THESIS_LIMITS.claimText), check: parseCheck(co.check, `${f}.check`) };
  });
  const retireClaimIds = list("retireClaimIds", THESIS_LIMITS.retireClaims).map((id, i) => (typeof id === "string" && ID.test(id) ? id : fail(`retireClaimIds[${i}]`, "a claim id")));
  const evidence = list("evidence", THESIS_LIMITS.evidence).map((e, i): RevisionEvidence => {
    const f = `evidence[${i}]`;
    const eo = strict(e, f, ["claimRef", "polarity", "source", "note"]);
    const ref = eo.claimRef;
    let claimRef: string | number | null = null;
    if (typeof ref === "string" && ID.test(ref)) claimRef = ref;
    else if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0 && ref < THESIS_LIMITS.addClaims) claimRef = ref;
    else if (ref != null) fail(`${f}.claimRef`, "a live claim id, an index into addClaims, or null");
    const so = strict(eo.source, `${f}.source`, ["url", "title", "ts", "observed"]);
    if (so.ts != null && !isIso(so.ts)) fail(`${f}.source.ts`, "an ISO time with offset, or null");
    if (so.observed !== undefined && typeof so.observed !== "boolean") fail(`${f}.source.observed`, "a boolean");
    const source = { url: httpsUrl(so, `${f}.source`), title: so.title === undefined ? "" : text(so, `${f}.source`, "title", 300, { min: 0 }), ts: so.ts == null ? null : new Date(so.ts as string).toISOString(), observed: false };
    return { claimRef, polarity: oneOf(eo, f, "polarity", POLARITIES), source, note: eo.note === undefined ? "" : text(eo, f, "note", THESIS_LIMITS.note, { min: 0 }) };
  });
  return { stance, summary, reason, runId, author, addClaims, retireClaimIds, evidence };
}

/** `?status=&limit=` or tool arguments for a listing. */
export function parseListArgs(x: Obj): { status?: LedgerThesisStatus; limit?: number } {
  const o = strict(x, "", ["status", "limit"]);
  const out: { status?: LedgerThesisStatus; limit?: number } = {};
  if (o.status != null && o.status !== "") out.status = oneOf(o, "", "status", THESIS_STATUSES);
  if (o.limit != null && o.limit !== "") {
    const n = Number(o.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST) fail("limit", `1 to ${MAX_LIST}`);
    out.limit = n;
  }
  return out;
}

export function parseCloseInput(x: unknown): { reason: string } {
  const o = strict(x, "", ["reason"]);
  return { reason: text(o, "", "reason", THESIS_LIMITS.reason) };
}
