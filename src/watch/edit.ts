// The changes the MCP tools can make to the watch's settings, as pure functions over the current file: each one checks
// what it is given, builds the new file, and says what it changed. Nothing here touches an exchange or an account.
import { COIN_RE, GOAL_TEXT_MAX, GOALS_MAX, parseConfig, parseGoals, parseProfiles, WATCHLIST_MAX, type Goal, type Goals } from "./config.ts";
import { parseZones } from "./publish.ts";
import type { ControlName } from "./store.ts";

export type Edit = { ok: true; next: string } | { ok: false; error: string };
type Raw = Record<string, unknown>;

const obj = (x: unknown): Raw => (x && typeof x === "object" && !Array.isArray(x) ? (x as Raw) : {});
const pretty = (x: unknown) => `${JSON.stringify(x, null, 2)}\n`;
const load = (text: string | null): Raw => {
  if (text == null || !text.trim()) return {};
  return obj(JSON.parse(text));
};
const fail = (error: string): Edit => ({ ok: false, error });

/** What a fresh file holds, so a revert of the change that created a file has something valid to put back. */
export const EMPTY: Record<ControlName, string> = {
  zones: pretty({ zones: [], lines: [] }),
  config: pretty({}),
  profiles: pretty({ accounts: [] }),
  goals: pretty({ version: 0, entries: [] }),
};

/** Check a whole file the way the watch will read it. */
export function validate(name: ControlName, text: string): string[] {
  try {
    if (name === "zones") return parseZones(text).dropped;
    if (name === "config") return parseConfig(text).dropped;
    if (name === "profiles") return parseProfiles(text).dropped;
    return parseGoals(text).dropped;
  } catch (err) {
    return [`not JSON (${err instanceof Error ? err.message : err})`];
  }
}

// ---------- zones and lines ----------

export function editZones(text: string | null, a: { upsert_zones?: unknown; upsert_lines?: unknown; remove?: unknown }, now: string): Edit {
  const raw = load(text);
  const zones = (Array.isArray(raw.zones) ? raw.zones : []).map(obj);
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).map(obj);
  const upZ = a.upsert_zones == null ? [] : Array.isArray(a.upsert_zones) ? a.upsert_zones.map(obj) : null;
  const upL = a.upsert_lines == null ? [] : Array.isArray(a.upsert_lines) ? a.upsert_lines.map(obj) : null;
  const rm = a.remove == null ? [] : Array.isArray(a.remove) && a.remove.every((x) => typeof x === "string") ? (a.remove as string[]) : null;
  if (!upZ || !upL || !rm) return fail("upsert_zones and upsert_lines are arrays of objects, remove an array of ids");
  if (!upZ.length && !upL.length && !rm.length) return fail("nothing to change: pass upsert_zones, upsert_lines or remove");
  const missing = rm.filter((id) => !zones.some((z) => z.id === id) && !lines.some((l) => l.id === id));
  if (missing.length) return fail(`no zone or line with id ${missing.join(", ")}`);
  const upsert = (list: Raw[], items: Raw[]) => {
    for (const it of items) {
      const i = list.findIndex((x) => x.id === it.id);
      if (i >= 0) list[i] = it;
      else list.push(it);
    }
  };
  upsert(zones, upZ);
  upsert(lines, upL);
  const next = pretty({ ...raw, updatedAt: now, zones: zones.filter((z) => !rm.includes(String(z.id))), lines: lines.filter((l) => !rm.includes(String(l.id))) });
  const bad = parseZones(next).dropped.filter((d) => [...upZ, ...upL].some((x) => d.endsWith(` ${String(x.id)}`)));
  if (bad.length)
    return fail(`${bad.join(", ")} did not hold together. A zone needs id, coin, label, lo ≤ hi (prices), side long or short, and may carry order {entry, stop, target, size?, riskUsd?}, sweepOdds, overshoot, note. A line needs id, coin, label, px, when close_above or close_below, tf 1h, 4h or 1d.`);
  return { ok: true, next };
}

// ---------- thresholds and the wake ----------

const SETTABLE = /^(triggers\.(edgePct|edgeRearmPct|edgeAtr|oiDropPct|oiDropHighPct|fundingApr|fundingHighApr|fundingSpreadApr|moveZ|moveHighZ|liqUsd|liqOneSided|cooldownMin\.[a-z0-9_]+)|sweep\.(resetPct|flatFundingApr|expireHours|peakLookbackHours)|wake\.(minSeverity|quiet|minGapMin))$/;

/** `set` maps dotted paths to values; `reset` lists paths to take out (back to the default). */
export function editConfig(text: string | null, a: { set?: unknown; reset?: unknown }, now: string): Edit {
  const raw = load(text);
  const set = a.set == null ? {} : obj(a.set);
  const reset = a.reset == null ? [] : Array.isArray(a.reset) && a.reset.every((x) => typeof x === "string") ? (a.reset as string[]) : null;
  if (!reset) return fail("reset is an array of dotted paths");
  const paths = [...Object.keys(set), ...reset];
  if (!paths.length) return fail("nothing to change: pass set or reset");
  const unknown = paths.filter((p) => !SETTABLE.test(p));
  if (unknown.length) return fail(`not a setting: ${unknown.join(", ")}. Settable: triggers.<edgePct|edgeRearmPct|edgeAtr|oiDropPct|oiDropHighPct|fundingApr|fundingHighApr|fundingSpreadApr|moveZ|moveHighZ|liqUsd|liqOneSided>, triggers.cooldownMin.<kind>, sweep.<resetPct|flatFundingApr|expireHours|peakLookbackHours>, wake.<minSeverity|quiet|minGapMin>. The watchlist has its own tool.`);
  const next = structuredClone(raw);
  for (const p of reset) {
    const keys = p.split(".");
    let o = next;
    for (const k of keys.slice(0, -1)) o = obj(o[k]);
    delete o[keys.at(-1)!];
  }
  for (const [p, v] of Object.entries(set)) {
    const keys = p.split(".");
    let o = next;
    for (const k of keys.slice(0, -1)) {
      if (!o[k] || typeof o[k] !== "object") o[k] = {};
      o = o[k] as Raw;
    }
    o[keys.at(-1)!] = v;
  }
  next.updatedAt = now;
  const out = pretty(next);
  const bad = parseConfig(out).dropped.filter((d) => paths.some((p) => d.startsWith(p)) || d.startsWith("triggers.edgeRearmPct"));
  if (bad.length) return fail(`out of range or the wrong type: ${bad.join(", ")}`);
  return { ok: true, next: out };
}

export function editWatchlist(text: string | null, a: { coins?: unknown }, now: string): Edit {
  if (a.coins === null) {
    const raw = load(text);
    const { watch: _w, ...rest } = raw;
    return { ok: true, next: pretty({ ...rest, updatedAt: now }) };
  }
  if (!Array.isArray(a.coins) || !a.coins.length) return fail("coins is a non-empty array of symbols, or null to go back to the deploy's list");
  const coins = [...new Set(a.coins.map((c) => String(c).trim().toUpperCase()))];
  const bad = coins.filter((c) => !COIN_RE.test(c));
  if (bad.length) return fail(`not a coin symbol: ${bad.join(", ")}`);
  if (coins.length > WATCHLIST_MAX) return fail(`at most ${WATCHLIST_MAX} coins`);
  const raw = load(text);
  return { ok: true, next: pretty({ ...raw, updatedAt: now, watch: { ...obj(raw.watch), coins } }) };
}

// ---------- account profiles ----------

export function editProfile(text: string | null, a: { account?: unknown; remove?: unknown }, now: string): Edit {
  const raw = load(text);
  const accounts = (Array.isArray(raw.accounts) ? raw.accounts : []).map(obj);
  if (typeof a.remove === "string") {
    if (!accounts.some((x) => x.id === a.remove)) return fail(`no account ${a.remove}`);
    return { ok: true, next: pretty({ ...raw, updatedAt: now, accounts: accounts.filter((x) => x.id !== a.remove) }) };
  }
  const acc = obj(a.account);
  if (!Object.keys(acc).length) return fail("pass account (an object with at least id and platform) or remove (an id)");
  const i = accounts.findIndex((x) => x.id === acc.id);
  if (i >= 0) accounts[i] = acc;
  else accounts.push(acc);
  const next = pretty({ ...raw, updatedAt: now, accounts });
  if (parseProfiles(next).dropped.includes(`account ${String(acc.id)}`)) return fail("an account needs id and platform (strings up to 60 characters) and stays under 4 KB");
  return { ok: true, next };
}

// ---------- goals and notes ----------

export function editGoals(text: string | null, a: { add?: unknown; update?: unknown; remove?: unknown }, ctx: { now: string; author: string }): Edit {
  const cur: Goals = text == null || !text.trim() ? { version: 0, entries: [] } : parseGoals(text).goals;
  const entries: Goal[] = cur.entries.map((e) => ({ ...e }));
  const scopeOk = (s: unknown) => s === undefined || (typeof s === "string" && s.length > 0 && s.length <= 60);
  const textOk = (t: unknown): t is string => typeof t === "string" && t.trim().length > 0 && t.length <= GOAL_TEXT_MAX;
  if (a.add !== undefined) {
    const n = obj(a.add);
    if (!textOk(n.text)) return fail(`a goal's text is 1 to ${GOAL_TEXT_MAX} characters`);
    if (!scopeOk(n.scope)) return fail("scope is a short label (up to 60 characters), like BTC, breakout-10k-turbo or risk");
    if (entries.length >= GOALS_MAX) return fail(`at most ${GOALS_MAX} goals and notes: remove or finish some first`);
    const ids = new Set(entries.map((e) => e.id));
    let k = entries.length + 1;
    while (ids.has(`g${k}`)) k++;
    entries.push({ id: `g${k}`, text: n.text.trim(), ...(typeof n.scope === "string" ? { scope: n.scope } : {}), status: "active", author: ctx.author, createdAt: ctx.now, updatedAt: ctx.now, version: 1 });
  } else if (a.update !== undefined) {
    const u = obj(a.update);
    const e = entries.find((x) => x.id === u.id);
    if (!e) return fail(`no goal ${String(u.id)}`);
    if (u.text !== undefined && !textOk(u.text)) return fail(`a goal's text is 1 to ${GOAL_TEXT_MAX} characters`);
    if (!scopeOk(u.scope) && u.scope !== null) return fail("scope is a short label, or null to clear it");
    if (u.status !== undefined && u.status !== "active" && u.status !== "done") return fail("status is active or done");
    if (u.text === undefined && u.scope === undefined && u.status === undefined) return fail("nothing to change: pass text, scope or status");
    if (typeof u.text === "string") e.text = u.text.trim();
    if (u.scope === null) delete e.scope;
    else if (typeof u.scope === "string") e.scope = u.scope;
    if (u.status === "active" || u.status === "done") e.status = u.status;
    e.author = ctx.author;
    e.updatedAt = ctx.now;
    e.version += 1;
  } else if (typeof a.remove === "string") {
    if (!entries.some((x) => x.id === a.remove)) return fail(`no goal ${a.remove}`);
    entries.splice(
      entries.findIndex((x) => x.id === a.remove),
      1,
    );
  } else return fail("pass add, update or remove");
  return { ok: true, next: pretty({ updatedAt: ctx.now, version: cur.version + 1, entries }) };
}

// ---------- diff ----------

/** A line diff of two small files: changed lines with two lines of context, "-" before and "+" after. */
export function diff(before: string | null, after: string): string {
  if (before === after) return "";
  const lines = (t: string) => (t === "" ? [] : t.replace(/\n$/, "").split("\n"));
  const a = lines(before ?? "");
  const b = lines(after);
  const n = a.length;
  const m = b.length;
  // LCS table; settings files are a few hundred lines at most.
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const ops: Array<[" " | "-" | "+", string]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push([" ", a[i]!]);
      i++;
      j++;
    } else if (L[i + 1]![j]! >= L[i]![j + 1]!) ops.push(["-", a[i++]!]);
    else ops.push(["+", b[j++]!]);
  }
  while (i < n) ops.push(["-", a[i++]!]);
  while (j < m) ops.push(["+", b[j++]!]);
  const keep = ops.map((o, k) => o[0] !== " " || ops.slice(Math.max(0, k - 2), k + 3).some((x) => x[0] !== " "));
  const out: string[] = [];
  ops.forEach((o, k) => {
    if (keep[k]) out.push(`${o[0]} ${o[1]}`);
    else if (keep[k - 1]) out.push("  …");
  });
  return out.join("\n");
}
