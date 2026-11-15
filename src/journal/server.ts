#!/usr/bin/env bun
// Trading journal with a pre-trade gate. One small Bun server and one page.
//   bun run journal              http://127.0.0.1:8787
// Env (see .env.example): JOURNAL_PASSWORD (required off localhost), PROPR_API_KEY (read-only sync), ANTHROPIC_API_KEY
// (screenshot reading), JOURNAL_DATA, JOURNAL_HOST, JOURNAL_PORT. Nothing here places, changes or cancels an order.
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { ACCOUNT_DEFAULT, ACCTS, DD, type Account, type AcctId } from "./firms.ts";
import { computeRows, computeStats, gateCheck, type Draft, type GateStamp, type ProprLive, type Trade } from "./engine.ts";
import { limitsNow, pendingLoosen, rulesText, saveLimits } from "./limits.ts";
import { mergePositions, readPropr } from "./propr-sync.ts";
import { currentRegime, refreshRegime, regimeFit } from "./regime.ts";
import { Store } from "./store.ts";
import { newId, parseLine, parseNum } from "./util.ts";
import { MAX_IMAGE_BYTES, readScreenshot } from "./vision.ts";

const env = process.env as Record<string, string | undefined>;
const HOST = env.JOURNAL_HOST?.trim() || "127.0.0.1";
const PORT = Number(env.JOURNAL_PORT) || 8787;
const PASSWORD = env.JOURNAL_PASSWORD?.trim() || "";
const LOCAL = ["127.0.0.1", "localhost", "::1"].includes(HOST);
if (!PASSWORD && !LOCAL) {
  console.error("JOURNAL_PASSWORD must be set when JOURNAL_HOST is not localhost.");
  process.exit(1);
}
const store = new Store(env.JOURNAL_DATA?.trim() || "data/journal.json");
const PUBLIC = join(import.meta.dir, "../../public/journal");
const proprOn = !!env.PROPR_API_KEY?.trim();
const SYNC_MS = Math.max(30, Number(env.JOURNAL_PROPR_SYNC_SECONDS) || 60) * 1000;

let propr: { live: ProprLive | null; at: number | null; error: string | null; last: { added: string[]; updated: string[]; closed: string[] } | null } = { live: null, at: null, error: null, last: null };

// ---------- state ----------

function context(now = Date.now()) {
  const d = store.data;
  const G = limitsNow(d.gate, now);
  const rows = computeRows(d, G);
  const live = propr.live && propr.at && now - propr.at < 10 * 60_000 ? propr.live : null;
  const stats = computeStats(d, rows, G, now, live);
  const reg = currentRegime(env);
  return { d, G, rows, stats, live, reg, now };
}

function stamp(g: ReturnType<typeof gateCheck>, acct: AcctId, override: boolean, by: GateStamp["by"], now: number): GateStamp {
  const m = g.per[acct];
  return { verdict: m.go ? "go" : "block", reasons: m.blocks.slice(0, 12), override, by, checked_at: new Date(now).toISOString(), regime: g.regime?.note ?? null };
}

function toDraft(b: Record<string, unknown>): { draft: Draft | null; filled: Record<string, unknown>; missing: string[] } {
  const p = typeof b.line === "string" && b.line.trim() ? parseLine(b.line) : {};
  const num = (k: string, alt?: number) => {
    const v = b[k];
    if (v != null && v !== "") {
      const x = parseNum(v);
      return Number.isFinite(x) ? x : null;
    }
    return alt ?? null;
  };
  const account: AcctId = b.account === "breakout" || b.account === "propr" ? b.account : (p.account ?? "propr");
  const pair = String(b.pair || p.pair || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const entry = num("entry", p.entry);
  const stop = num("stop", p.stop);
  const target = num("target", p.tp);
  const side = b.side === "long" || b.side === "short" ? b.side : (p.side ?? (entry != null && stop != null ? (stop < entry ? "long" : "short") : "long"));
  const filled = { account, pair, side, entry, stop, target, risk_pct: num("risk_pct", p.riskPct), leverage: num("leverage", p.lev), order: b.order ?? p.order ?? null };
  const missing = [!pair && "pair", entry == null && "entry"].filter(Boolean) as string[];
  if (missing.length) return { draft: null, filled, missing };
  return { draft: { account, pair, side, entry: entry!, stop, target, risk_pct: filled.risk_pct, leverage: filled.leverage }, filled, missing };
}

function gateFor(draft: Draft, now = Date.now()) {
  const c = context(now);
  return gateCheck(draft, { rows: c.rows, stats: c.stats, G: c.G, now, regime: regimeFit(c.reg.m, draft.pair, draft.side), propr: c.live });
}

function state() {
  const c = context();
  const pend = pendingLoosen(c.d.gate, c.now);
  return {
    now: new Date(c.now).toISOString(),
    accounts: c.d.accounts,
    limits: c.G,
    pending: pend,
    rules: rulesText(c.G),
    rows: c.rows.slice().reverse(),
    stats: c.stats,
    payouts: c.d.payouts,
    propr: { enabled: proprOn, readAt: propr.live?.readAt ?? null, error: propr.error, last: propr.last, live: propr.live ? { ...propr.live, openRiskUsd: Number.isFinite(propr.live.openRiskUsd) ? propr.live.openRiskUsd : null } : null },
    regime: c.reg.m ? { headline: c.reg.m.headline, label: c.reg.m.label, asOf: c.reg.m.asOf } : null,
    regimeError: c.reg.error,
    vision: !!env.ANTHROPIC_API_KEY?.trim(),
  };
}

// ---------- Propr sync (read-only) ----------

let syncing: Promise<void> | null = null;
function syncPropr(): Promise<void> {
  if (!proprOn) return Promise.resolve();
  if (syncing) return syncing;
  syncing = (async () => {
    const now = Date.now();
    try {
      const r = await readPropr(env, now);
      propr = { ...propr, live: r.live, at: now, error: null };
      const res = await store.update((d) =>
        mergePositions(d.trades, r.positions, r.fills, r.live.startingBalance, now, (t) => {
          const g = gateFor({ account: "propr", pair: t.pair, side: t.side, entry: t.entry!, stop: t.stop, target: t.target, risk_pct: t.risk_pct, leverage: t.leverage }, now);
          const s = stamp(g, "propr", false, "propr-sync", now);
          return { ...s, override: s.verdict === "block" };
        }),
      );
      propr.last = res;
    } catch (e) {
      propr.error = e instanceof Error ? e.message : String(e);
    }
  })().finally(() => (syncing = null));
  return syncing;
}

// ---------- HTTP ----------

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

function authed(req: Request): boolean {
  if (!PASSWORD) return true;
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Basic ")) return false;
  const pass = Buffer.from(h.slice(6), "base64").toString("utf8").split(":").slice(1).join(":");
  const a = Buffer.from(pass);
  const b = Buffer.from(PASSWORD);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Writes must come from this page: same origin when the browser sends one. */
function sameOrigin(req: Request): boolean {
  const o = req.headers.get("origin");
  if (!o) return true;
  try {
    return new URL(o).host === req.headers.get("host");
  } catch {
    return false;
  }
}

const findTrade = (id: string) => store.data.trades.find((t) => t.id === id);

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  if (method === "GET" && (path === "/" || path === "/index.html")) return new Response(Bun.file(join(PUBLIC, "index.html")), { headers: { "cache-control": "no-store" } });
  if (method === "GET" && (path === "/app.js" || path === "/style.css")) return new Response(Bun.file(join(PUBLIC, path.slice(1))), { headers: { "cache-control": "no-store" } });
  if (!path.startsWith("/api/")) return bad("Not found", 404);
  if (method !== "GET" && !sameOrigin(req)) return bad("Cross-origin write refused", 403);

  if (method === "GET" && path === "/api/state") return json(state());

  if (method === "POST" && path === "/api/gate") {
    const b = (await req.json()) as Record<string, unknown>;
    const { draft, filled, missing } = toDraft(b);
    if (!draft) return json({ draft: filled, missing, gate: null });
    return json({ draft: filled, missing, gate: gateFor(draft) });
  }

  if (method === "POST" && path === "/api/trades") {
    const b = (await req.json()) as Record<string, unknown>;
    const { draft, filled, missing } = toDraft(b);
    if (!draft) return bad(`Missing ${missing.join(" and ")}`);
    const now = Date.now();
    const g = gateFor(draft, now);
    const m = g.per[draft.account];
    let kind = String(b.kind || "open");
    if (!["open", "planned", "attempt", "override"].includes(kind)) return bad("Unknown kind");
    if ((kind === "open" || kind === "planned") && !m.go) kind = "attempt";
    const t: Trade = {
      id: newId(),
      account: draft.account,
      pair: draft.pair,
      side: draft.side,
      order: (["market", "limit", "stop"].includes(String(filled.order)) ? filled.order : null) as Trade["order"],
      entry: draft.entry,
      stop: draft.stop,
      target: draft.target,
      risk_pct: m.risk,
      leverage: draft.account === "propr" ? m.setLev : null,
      status: kind === "attempt" ? "blocked" : kind === "planned" ? "planned" : "open",
      exit: null,
      result_pct: null,
      opened: new Date(now).toISOString(),
      closed: null,
      source: b.source === "screenshot" ? "screenshot" : "manual",
      propr_key: null,
      line: typeof b.line === "string" ? b.line.slice(0, 300) : "",
      note: typeof b.note === "string" ? b.note.slice(0, 500) : "",
      gate: stamp(g, draft.account, kind === "override", "app", now),
    };
    await store.update((d) => void d.trades.push(t));
    return json({ saved: t.status, id: t.id, state: state() });
  }

  const tm = /^\/api\/trades\/([A-Za-z0-9]+)(?:\/(fill|close|cancel|edit))?$/.exec(path);
  if (tm) {
    const [, id, act] = tm;
    const t = findTrade(id!);
    if (!t) return bad("No such trade", 404);
    if (method === "DELETE" && !act) {
      await store.update((d) => void (d.trades = d.trades.filter((x) => x.id !== id)));
      return json({ state: state() });
    }
    if (method !== "POST") return bad("Method not allowed", 405);
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const now = Date.now();
    if (act === "fill") {
      if (t.status !== "planned") return bad("Only a planned trade can be filled");
      const g = gateFor({ account: t.account, pair: t.pair, side: t.side, entry: t.entry!, stop: t.stop, target: t.target, risk_pct: t.risk_pct, leverage: t.leverage }, now);
      const s = stamp(g, t.account, !g.per[t.account].go, "app", now);
      await store.update((d) => {
        const x = d.trades.find((y) => y.id === id)!;
        x.status = "open";
        x.opened = new Date(now).toISOString();
        x.gate = s;
      });
      return json({ blocked: !g.per[t.account].go, reasons: s.reasons, state: state() });
    }
    if (act === "close") {
      if (t.status !== "open") return bad("Only an open trade can be closed");
      const exit = parseNum(b.exit);
      const resPct = b.result_pct != null && b.result_pct !== "" ? parseNum(b.result_pct) : NaN;
      const resUsd = b.result_usd != null && b.result_usd !== "" ? parseNum(b.result_usd) : NaN;
      if (!Number.isFinite(exit) && !Number.isFinite(resPct) && !Number.isFinite(resUsd)) return bad("Give the exit price or the result");
      const size = { ...ACCOUNT_DEFAULT[t.account], ...store.data.accounts[t.account] }.size;
      await store.update((d) => {
        const x = d.trades.find((y) => y.id === id)!;
        x.status = "closed";
        x.exit = Number.isFinite(exit) ? exit : null;
        x.result_pct = Number.isFinite(resPct) ? resPct : Number.isFinite(resUsd) ? Math.round((resUsd / size) * 100 * 1000) / 1000 : null;
        x.closed = new Date(now).toISOString();
      });
      return json({ state: state() });
    }
    if (act === "cancel") {
      await store.update((d) => void (d.trades.find((y) => y.id === id)!.status = "cancelled"));
      return json({ state: state() });
    }
    if (act === "edit") {
      // Notes only: prices and risk are what the gate judged, so they stay as logged.
      await store.update((d) => void (d.trades.find((y) => y.id === id)!.note = String(b.note ?? "").slice(0, 500)));
      return json({ state: state() });
    }
  }

  if (method === "PUT" && path === "/api/limits") {
    const b = await req.json();
    const res = await store.update((d) => {
      const r = saveLimits(d.gate, b, Date.now());
      d.gate = r.doc;
      return r.applied;
    });
    return json({ applied: res, state: state() });
  }

  const am = /^\/api\/accounts\/(breakout|propr)$/.exec(path);
  if (am && method === "PUT") {
    const id = am[1] as AcctId;
    const b = (await req.json()) as Partial<Account>;
    await store.update((d) => {
      const a = { ...ACCOUNT_DEFAULT[id], ...d.accounts[id] };
      const size = parseNum(b.size);
      if (Number.isFinite(size) && size >= 1000 && size <= 500_000) a.size = size;
      if (b.plan && DD[b.plan]) a.plan = b.plan;
      const split = parseNum(b.split);
      if (Number.isFinite(split) && split >= 50 && split <= 100) a.split = split;
      if (b.stage === "eval" || b.stage === "funded") a.stage = b.stage;
      if (b.since === null || (typeof b.since === "string" && Number.isFinite(Date.parse(b.since)))) a.since = b.since;
      d.accounts[id] = a;
    });
    return json({ state: state() });
  }

  if (method === "POST" && path === "/api/payouts") {
    const b = (await req.json()) as Record<string, unknown>;
    const net = parseNum(b.net_usd);
    const account = b.account === "breakout" ? "breakout" : "propr";
    if (!Number.isFinite(net) || net <= 0) return bad("Net payout in USD");
    const date = typeof b.date === "string" && Number.isFinite(Date.parse(b.date)) ? b.date : new Date().toISOString();
    await store.update((d) => void d.payouts.push({ id: newId(), date, account, net_usd: net, note: String(b.note ?? "").slice(0, 200) }));
    return json({ state: state() });
  }
  const pm = /^\/api\/payouts\/([A-Za-z0-9]+)$/.exec(path);
  if (pm && method === "DELETE") {
    await store.update((d) => void (d.payouts = d.payouts.filter((p) => p.id !== pm[1])));
    return json({ state: state() });
  }

  if (method === "POST" && path === "/api/propr/sync") {
    if (!proprOn) return bad("PROPR_API_KEY is not set on the server");
    await syncPropr();
    return json({ state: state() });
  }

  if (method === "POST" && path === "/api/screenshot") {
    const len = Number(req.headers.get("content-length") || 0);
    if (len > MAX_IMAGE_BYTES + 64 * 1024) return bad("Screenshot over 5 MB", 413);
    const form = await req.formData();
    const f = form.get("image");
    if (!(f instanceof File)) return bad("No image");
    try {
      const fields = await readScreenshot(new Uint8Array(await f.arrayBuffer()), f.type, env);
      return json({ fields });
    } catch (e) {
      return bad(e instanceof Error ? e.message : String(e), 502);
    }
  }

  return bad("Not found", 404);
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  maxRequestBodySize: MAX_IMAGE_BYTES + 256 * 1024,
  async fetch(req) {
    if (!authed(req)) return new Response("Sign in", { status: 401, headers: { "www-authenticate": 'Basic realm="journal", charset="UTF-8"' } });
    try {
      return await route(req);
    } catch (e) {
      return bad(e instanceof Error ? e.message : String(e), 500);
    }
  },
});

void refreshRegime(env);
if (proprOn) {
  void syncPropr();
  setInterval(() => void syncPropr(), SYNC_MS);
}
console.log(`Journal on http://${HOST}:${PORT}${PASSWORD ? " (password on)" : ""}. Propr sync ${proprOn ? `every ${SYNC_MS / 1000}s, read-only` : "off (no PROPR_API_KEY)"}. Screenshots ${env.ANTHROPIC_API_KEY?.trim() ? "on" : "off (no ANTHROPIC_API_KEY)"}.`);
export { ACCTS };
