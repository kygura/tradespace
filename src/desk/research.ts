// Each asset's own research (docs/setups.md): an HTF and an LTF text for every coin, with the bias as a field. The routine
// writes them one at a time through PUT /api/v1/frames/:frame/:coin; code says which ones are due, so a coin where
// nothing changed costs nothing. The market-wide facts stay in the two shared documents (frames.ts), which carry no bias.
//
// Store key: desk:research  { [coin]: { htf?, ltf? } }, written by compare-and-set. desk:frames:ver moves with it.
import { InputError } from "../core/risk.ts";
import type { Kv } from "../journal/store.ts";
import { tfEnv } from "../timeframe.ts";
import type { Narrative } from "../watch/narratives.ts";
import { bumpFrames, checkMarkdown, FRAME_HISTORY_KEY, FRAME_HISTORY_MAX, FRAMES, isFrame, readAsOf, type EarlyRequest, type Frame } from "./frames.ts";
import type { Bias } from "./levels.ts";

type Env = Record<string, string | undefined>;
export const RESEARCH_KEY = "desk:research";
export const RESEARCH_MAX_CHARS = 2500;
const BIASES: readonly Bias[] = ["long", "short", "flat"];

export interface Research {
  bias: Bias;
  markdown: string;
  /** Why it changed, one line. */
  reason: string;
  /** When its words last changed, and when it was last found to still hold. */
  at: string;
  checked: string;
  /** When its data is from, on a text built from something older than its writing, such as a weekly report. */
  asOf?: string;
  by: string;
  /** The price then, and one normal bar of its chart (ATR): what "it has moved" is measured against. Null: not read. */
  px: number | null;
  atr: number | null;
  /** Asked for before its time (an on-chain alert against the bias). Counts while newer than `checked`. */
  early?: EarlyRequest;
}
export type ResearchDoc = Record<string, Partial<Record<Frame, Research>>>;
/** One text as the page and the models read it. `counts`: it is young enough for its bias to be used. */
export type ResearchView = Pick<Research, "bias" | "markdown" | "reason" | "at" | "checked" | "asOf"> & { counts: boolean };

/** Minutes after which a text is due again though nothing moved, and how many of those that are only old or never written one run takes. */
export interface ResearchRules { every: Record<Frame, number>; perRun: number }
/** The chart whose ATR measures a move, and how many of them make a text due. Checked on 30 days of candles for 15 of the
 * watch's markets (docs/setups.md): about two texts a market a day, both views together. */
export const MOVE: Record<Frame, { chart: "1d" | "1h"; atrs: number }> = { htf: { chart: "1d", atrs: 1 }, ltf: { chart: "1h", atrs: 3 } };
/** A text older than this many times its `every` has no bias any more. */
const COUNTS_FOR = 2;

export function researchRules(env: Env): ResearchRules {
  const n = Number(env.DESK_RESEARCH_PER_RUN);
  return {
    every: { htf: tfEnv(env, ["DESK_ASSET_HTF_EVERY"], 10_080, 60, 43_200), ltf: tfEnv(env, ["DESK_ASSET_LTF_EVERY"], 1440, 60, 10_080) },
    perRun: Number.isInteger(n) && n >= 1 && n <= 20 ? n : 4,
  };
}

const minutesSince = (iso: string, now: number) => (now - Date.parse(iso)) / 60_000;
export const counts = (r: Research, f: Frame, rules: ResearchRules, now: number): boolean => minutesSince(r.checked, now) < COUNTS_FOR * rules.every[f];
export const researchView = (r: Research | undefined, f: Frame, rules: ResearchRules, now: number): ResearchView | null =>
  r ? { bias: r.bias, markdown: r.markdown, reason: r.reason, at: r.at, checked: r.checked, ...(r.asOf ? { asOf: r.asOf } : {}), counts: counts(r, f, rules, now) } : null;
export type AssetResearch = Record<Frame, ResearchView | null>;
export const researchViews = (d: ResearchDoc, rules: ResearchRules, now: number): Record<string, AssetResearch> =>
  Object.fromEntries(Object.keys(d).map((c) => [c, { htf: researchView(d[c]!.htf, "htf", rules, now), ltf: researchView(d[c]!.ltf, "ltf", rules, now) }]));
/** The bias of an asset's own research. None, or too old to count: null, never a guess from another text. */
export const biasOf = (d: ResearchDoc, coin: string, f: Frame, rules: ResearchRules, now: number): Bias | null => {
  const r = d[coin]?.[f];
  return r && counts(r, f, rules, now) ? r.bias : null;
};

async function read(kv: Kv): Promise<{ doc: ResearchDoc; version: number }> {
  const { value, version } = await kv.getVersioned(RESEARCH_KEY);
  return { doc: value && typeof value === "object" && !Array.isArray(value) ? (value as ResearchDoc) : {}, version };
}
export const readResearch = async (kv: Kv): Promise<ResearchDoc> => (await read(kv)).doc;

async function change(kv: Kv, coin: string, f: Frame, fn: (was: Research | undefined) => Research): Promise<Research> {
  for (let i = 0; i < 10; i++) {
    const { doc, version } = await read(kv);
    const next = fn(doc[coin]?.[f]);
    if (await kv.setIfVersion(RESEARCH_KEY, version, { ...doc, [coin]: { ...doc[coin], [f]: next } })) {
      await bumpFrames(kv);
      return next;
    }
  }
  throw new Error("the research kept changing: try again");
}

/** Asks for one asset's text before its time. Only where there is one: an asset with none is due already. */
export async function askEarly(kv: Kv, coin: string, f: Frame, req: EarlyRequest): Promise<void> {
  if ((await readResearch(kv))[coin]?.[f]) await change(kv, coin, f, (was) => ({ ...was!, early: req }));
}

export interface ResearchInput { frame?: unknown; coin?: unknown; bias?: unknown; markdown?: unknown; reason?: unknown; same?: unknown; data_as_of?: unknown }
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Reads what the routine sent, before anything is stored. `coins`: the assets that get research. */
export function checkResearch(a: ResearchInput, coins: readonly string[], now = Date.now()): { frame: Frame; coin: string; text: Pick<Research, "bias" | "markdown" | "reason" | "asOf"> | null } {
  if (!isFrame(a.frame)) throw new InputError(`frame must be one of ${FRAMES.join(", ")}`);
  const coin = String(a.coin ?? "").trim().toUpperCase();
  if (!coins.includes(coin)) throw new InputError(`coin: ${coin || "none"} gets no research. These do: ${coins.join(", ")}`);
  if (a.same === true) {
    if (a.markdown !== undefined || a.bias !== undefined || a.data_as_of !== undefined) throw new InputError("same: true says the text still holds as it is. Leave out bias, markdown and data_as_of, or leave out same");
    return { frame: a.frame, coin, text: null };
  }
  if (!BIASES.includes(a.bias as Bias)) throw new InputError(`bias is required: ${BIASES.join(", ")} as it stands now. What would change it goes in the text`);
  if (typeof a.markdown !== "string") throw new InputError("markdown is required: the whole text");
  const bad = checkMarkdown(a.markdown, RESEARCH_MAX_CHARS);
  if (bad) throw new InputError(bad);
  // One home for the bias. A second one in the text could say something else.
  if (/^\W*(?:[A-Z0-9]+\W+)?BIAS\b\W*(?:long|short|flat|neutral)\b/im.test(a.markdown)) throw new InputError("the bias goes in `bias` only: take the BIAS line out of the text");
  const reason = typeof a.reason === "string" ? squash(a.reason).slice(0, 300) : "";
  if (!reason) throw new InputError("reason is required: one line on what changed");
  const asOf = readAsOf(a.data_as_of, now);
  return { frame: a.frame, coin, text: { ...(asOf ? { asOf } : {}), bias: a.bias as Bias, markdown: `${a.markdown.trim()}\n`, reason } };
}

/** Stores one asset's text. The same text again, or `same`, only moves the date it was last checked. One built from older data
 * was last known to hold when that data was, so it is checked as of then: its bias ages from there and it comes due sooner. */
export async function writeResearch(kv: Kv, x: ReturnType<typeof checkResearch>, by: string, now: number, at: { px: number | null; atr: number | null }): Promise<Research & { changed: boolean }> {
  const iso = new Date(now).toISOString();
  let changed = false;
  const r = await change(kv, x.coin, x.frame, (was) => {
    const t = x.text;
    if (!t && !was) throw new InputError(`same: ${x.coin} has no ${x.frame.toUpperCase()} research yet, so there is nothing to keep. Write it`);
    const held = t?.asOf ?? iso;
    if (t?.asOf && was && Date.parse(was.checked) >= Date.parse(held)) throw new InputError(`data_as_of: ${x.coin} already has ${x.frame.toUpperCase()} research checked after that, on ${was.checked}`);
    changed = !!t && !(was && was.bias === t.bias && squash(was.markdown) === squash(t.markdown));
    return changed ? { ...t!, at: iso, checked: held, by: by.slice(0, 60), ...at } : { ...was!, checked: held, ...(at.px && at.atr ? at : {}) };
  });
  if (changed) await kv.push(FRAME_HISTORY_KEY, { frame: x.frame, coin: x.coin, bias: r.bias, reason: r.reason, at: r.at, by: r.by, chars: r.markdown.length }, FRAME_HISTORY_MAX);
  return { ...r, changed };
}

/** What decides whether a text is due, read fresh for each run. */
export interface DueIn {
  doc: ResearchDoc;
  /** Every asset that gets research, and those with a live setup, plan, suggestion or trade. */
  coins: readonly string[];
  live: ReadonlySet<string>;
  /** Live prices; one that couldn't be read is null and says nothing. */
  marks: Readonly<Record<string, number | null>>;
  narratives: readonly Narrative[];
  /** The crypto assets. Bitcoin's view is an input to theirs, and to no stock's or index's. */
  crypto?: ReadonlySet<string>;
  /** When the newest on-chain report was stored. It is about BTC. */
  report?: string | null;
  rules: ResearchRules;
  now: number;
}
export interface Due { coin: string; frame: Frame; why: string; live: boolean; was: Research | null }

/** The asset the on-chain report is about, and whose view the other crypto assets' research reads. */
export const LEAD = "BTC";
const later = (iso: string | null | undefined, than: string) => !!iso && Date.parse(iso) > Date.parse(than);

/** Why one text is due, or null while nothing has changed since it was last checked. `changed`: something happened, so it
 * doesn't wait for a later run. */
function reasonFor(i: DueIn, coin: string, f: Frame): { why: string; changed: boolean } | null {
  const why = changeOn(i, coin, f);
  if (why) return { why, changed: true };
  const r = i.doc[coin]?.[f];
  if (!r) return { why: "never written", changed: false };
  return minutesSince(r.checked, i.now) >= i.rules.every[f] ? { why: `last checked ${Math.floor(minutesSince(r.checked, i.now) / 60)} hours ago`, changed: false } : null;
}
function changeOn(i: DueIn, coin: string, f: Frame): string | null {
  const r = i.doc[coin]?.[f];
  if (!r) return null;
  if (r.early && later(r.early.at, r.checked)) return r.early.reason;
  const px = i.marks[coin];
  if (px && r.px && r.atr && Math.abs(px - r.px) >= MOVE[f].atrs * r.atr) return `price ${px > r.px ? "up" : "down"} ${(Math.abs(px / r.px - 1) * 100).toFixed(1)}% since it was checked, ${(Math.abs(px - r.px) / r.atr).toFixed(1)} normal ${MOVE[f].chart} bars`;
  for (const n of i.narratives) {
    if (!n.assets.some((a) => a.symbol === coin)) continue;
    if (n.status === "open" ? later(n.history[0]?.at, r.checked) : later(n.resolvedAt ?? n.history.at(-1)?.at, r.checked)) return `the narrative ${n.slug} ${n.status === "open" ? "opened" : "is over"}`;
  }
  if (f === "htf" && coin === LEAD && later(i.report, r.checked)) return "a new on-chain report";
  if (coin !== LEAD && i.crypto?.has(coin) && i.live.has(coin) && later(i.doc[LEAD]?.[f]?.at, r.checked)) return `Bitcoin's ${f.toUpperCase()} view was rewritten`;
  return null;
}

/** The texts this run should look at in full, and how many wait for the next one. Every one where something happened, and
 * `perRun` of those that are only old or never written. Asked for early first, then Bitcoin, since the others read it, then
 * assets with something live, then the ones never written, then the oldest. */
export function researchDue(i: DueIn): { due: Due[]; waiting: number } {
  const all = i.coins.flatMap((coin) => FRAMES.flatMap((frame): Array<Due & { changed: boolean }> => {
    const r = reasonFor(i, coin, frame);
    return r ? [{ coin, frame, ...r, live: i.live.has(coin), was: i.doc[coin]?.[frame] ?? null }] : [];
  }));
  const rank = (d: Due) => (d.was?.early && later(d.was.early.at, d.was.checked) ? 0 : d.coin === LEAD ? 1 : d.live ? 2 : 3);
  const age = (d: Due) => (d.was ? Date.parse(d.was.checked) : 0);
  all.sort((a, b) => rank(a) - rank(b) || age(a) - age(b));
  let room = i.rules.perRun;
  const due = all.filter((d) => d.changed || room-- > 0);
  return { due: due.map(({ changed: _c, ...d }) => d), waiting: all.length - due.length };
}

/** Early requests wake the routine, each once. Everything else rides with the next run. */
export const earlyKeys = (d: ResearchDoc): Array<{ key: string; reason: string }> =>
  Object.entries(d).flatMap(([coin, x]) => FRAMES.flatMap((f) => {
    const r = x[f];
    return r?.early && later(r.early.at, r.checked) ? [{ key: `thesis:${coin}:${f}:early:${r.early.id}`, reason: `${coin} ${f.toUpperCase()} research: early rewrite asked (${r.early.reason})` }] : [];
  }));

/** Each row of a text's tables under its asset, so the level reader (levels.ts) knows whose they are. */
const named = (coin: string, md: string) => {
  let head = true;
  return md.split("\n").map((l) => {
    if (!l.trim().startsWith("|")) return (head = true), l;
    const cell = head ? "coin" : /^[\s|:-]+$/.test(l) ? "---" : coin;
    head = false;
    return `| ${cell} ${l.trim()}`;
  }).join("\n");
};
/** The texts that count, as the desk's code reads levels and the bias: LTF first, the bias from its field. */
export const researchDocs = (d: ResearchDoc, rules: ResearchRules, now: number): string[] =>
  (["ltf", "htf"] as const).flatMap((f) => Object.entries(d).flatMap(([coin, x]) => (x[f] && counts(x[f], f, rules, now) ? [`${coin}: BIAS ${x[f].bias}\n${named(coin, x[f].markdown)}`] : [])));

/** What would change the bias, from the text's own `Flips it` section. All of its words, on one line: a condition is never cut. */
const flipsOf = (lines: readonly string[]): string => {
  const depth = (l: string) => /^#+/.exec(l)?.[0].length ?? 0;
  const from = lines.findIndex((l) => /^#+\s*flips it\b/i.test(l));
  if (from < 0) return "";
  const to = lines.findIndex((l, i) => i > from && depth(l) > 0 && depth(l) <= depth(lines[from]!));
  const parts: string[] = [];
  let open = false; // the last line can go on in this one: a sentence wrapped over two lines stays one
  for (const l of lines.slice(from + 1, to < 0 ? undefined : to)) {
    const row = l.startsWith("|"), item = /^(?:#+|[-*]|\d+[.)])\s+/.test(l);
    if (!l || /^[\s|:-]+$/.test(l)) { open = false; continue; }
    const words = row ? l.split("|").map((c) => c.trim()).filter(Boolean).join(" ") : l.replace(/^(?:#+|[-*])\s+/, "");
    if (open && !row && !item) parts[parts.length - 1] += ` ${words}`;
    else parts.push(words);
    open = !row && !l.startsWith("#");
  }
  return squash(parts.map((x, i) => (i === parts.length - 1 || /[.!?:;]$/.test(x) ? x : `${x};`)).join(" "));
};

/** One text in short, for a run to hold against new data: the bias, its first sentence, its levels and what happens at each, and what
 * would flip it. */
export function researchShort(r: ResearchView): string {
  const lines = r.markdown.split("\n").map((l) => l.trim());
  const first = lines.find((l) => l && !/^[#|>]/.test(l))?.replace(/^[-*]\s+/, "") ?? "";
  const says = /^.{1,240}?[.!?](?=\s|$)/.exec(first)?.[0] ?? first.slice(0, 240);
  const from = lines.findIndex((l) => /^#+\s*levels\b/i.test(l));
  const to = lines.findIndex((l, i) => i > from && l.startsWith("#"));
  const rows = from < 0 ? [] : lines.slice(from + 1, to < 0 ? undefined : to).filter((l) => l.startsWith("|") && !/^[\s|:-]+$/.test(l)).slice(1);
  const levels = rows.map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).filter(Boolean).join(" ").slice(0, 120));
  const flips = flipsOf(lines);
  return `${r.bias}${r.counts ? "" : " (too old to count)"}, checked ${r.checked.slice(0, 16)}Z. ${says}${levels.length ? ` Levels: ${levels.join("; ")}` : ""}${flips ? `${levels.length ? "." : ""} Flips it: ${flips}` : ""}`;
}

export interface CheckInput { same?: unknown; changed?: unknown }
/** A run's answer on every asset at once: the ones its data leaves as they are, and the texts it changes, with why. Assets it
 * says nothing about come back as `missing`. */
export function checkAnswer(a: CheckInput, coins: readonly string[], d: ResearchDoc): { same: string[]; changed: Array<{ coin: string; frame: Frame; why: string }>; missing: string[] } {
  const known = (v: unknown, where: string) => {
    const c = String(v ?? "").trim().toUpperCase();
    if (!coins.includes(c)) throw new InputError(`${where}: ${c || "none"} gets no research. These do: ${coins.join(", ")}`);
    return c;
  };
  if (a.same !== undefined && !Array.isArray(a.same)) throw new InputError("same must be a list of coins");
  if (a.changed !== undefined && !Array.isArray(a.changed)) throw new InputError("changed must be a list of {coin, frame, why}");
  const changed = (a.changed ?? []).map((x: unknown, i: number) => {
    const o = (x ?? {}) as Record<string, unknown>, coin = known(o.coin, `changed[${i}]`);
    if (!isFrame(o.frame)) throw new InputError(`changed[${i}].frame must be one of ${FRAMES.join(", ")}`);
    const why = typeof o.why === "string" ? squash(o.why).slice(0, 300) : "";
    if (!why) throw new InputError(`changed[${i}].why is required: one line on what in the data changes it`);
    return { coin, frame: o.frame, why };
  });
  const same = [...new Set((a.same ?? []).map((c: unknown) => known(c, "same")))];
  const said = new Set([...same, ...changed.map((x) => x.coin)]);
  return { same, changed, missing: coins.filter((c) => !said.has(c) && d[c]) };
}

/** One line for a wake's snapshot: every asset's bias. No age in it, so it only changes when a text does. */
export function researchText(d: ResearchDoc, rules: ResearchRules, now: number): string {
  const on = Object.keys(d).sort().flatMap((coin) => {
    const s = FRAMES.flatMap((f) => biasOf(d, coin, f, rules, now) ? [`${f.toUpperCase()} ${biasOf(d, coin, f, rules, now)}`] : []);
    return s.length ? [`${coin} ${s.join(", ")}`] : [];
  });
  return on.length ? `Bias from each asset's own research: ${on.join("; ")}` : "No asset has research of its own yet";
}

/** When a text stops counting: the page's answer changes then with no write. */
export function researchDeadline(d: ResearchDoc, rules: ResearchRules, now: number): number | null {
  const t = Object.values(d).flatMap((x) => FRAMES.flatMap((f) => (x[f] ? [Date.parse(x[f].checked) + COUNTS_FOR * rules.every[f] * 60_000] : []))).filter((x) => x > now);
  return t.length ? Math.min(...t) : null;
}
