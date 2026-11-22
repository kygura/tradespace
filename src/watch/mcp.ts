// The watch's MCP server: a thin layer over what the service already holds, so Claude (a chat, a routine, Claude Code)
// can read the feed and change the watch's settings in one place. Same container, same token as the read API.
//
//   POST /mcp            Authorization: Bearer <RADAR_API_TOKEN>   (Claude Code, scripts)
//   POST /mcp/<token>    the token in the path                     (a Claude custom connector, which sends no header)
//
// Reads: snapshot, events, history, regime, settings in use, change log. Writes: zones and lines, thresholds and the
// wake, the watchlist, account profiles, goals and notes, and reverting any change. Every write is checked the way the
// watch will read it, previewed as a diff unless `apply` is true, committed to the settings store with its author and
// reason, and can be put back with revert_change. Writes change settings only: nothing here reaches an exchange or an
// account, and nothing sizes or places a trade.
import { handleMcpRequest, type McpToolListing } from "../mcp/rpc.ts";
import { sameToken } from "./api.ts";
import { diff, editConfig, editGoals, editProfile, editWatchlist, editZones, EMPTY, validate, type Edit } from "./edit.ts";
import type { HistoryRow } from "./history.ts";
import { ConflictError, isControlName, type ControlName, type ControlStore } from "./store.ts";
import type { RadarEvent, Severity } from "./types.ts";

export type RadarMcpContext = {
  store: ControlStore;
  latest: () => (Record<string, unknown> & { generatedAt: string }) | null;
  events: () => RadarEvent[];
  history: () => HistoryRow[];
  /** The settings in use, as the watch parsed them (with what it dropped). */
  settings: () => Record<string, unknown>;
  /** Called after a write lands, so the watch picks it up now rather than at the next tick. */
  afterWrite: () => Promise<void>;
  now?: () => number;
};

const SERVER = { name: "radar-watch", title: "Tradespace radar watch", version: "1.0.0" };
const INSTRUCTIONS = [
  "The radar watch measures funding, open interest, liquidations, range edges and sweeps every few minutes by fixed code and logs events. It never sizes or places a trade; you interpret its output.",
  "Read with get_snapshot, get_events, get_history, get_regime and get_settings. Weigh longs and shorts with the same rigor.",
  "Turn his instructions into settings: zones and lines (update_zones), thresholds and the wake (update_thresholds), coins (set_watchlist), account rules (update_account_profile). Record the instruction itself in his words with update_goals, so later readers know why the settings are what they are.",
  "There are no risk rules in code: size from the account profile and the regime, and ask him when a number is missing.",
  "Every write tool previews a diff unless apply is true. Show him the preview before applying anything he did not ask for in so many words. Every applied change is logged (list_changes) and can be put back (revert_change).",
].join(" ");

const AUTHOR = { type: "string", description: "Who is making the change, e.g. claude (routine), claude (chat), nicolas. Defaults to claude.", maxLength: 60 };
const REASON = { type: "string", description: "Why, in a few words. Goes in the change log.", maxLength: 200 };
const APPLY = { type: "boolean", description: "false (default): validate and return the diff, write nothing. true: write it.", default: false };
const writeProps = { author: AUTHOR, reason: REASON, apply: APPLY };

const ZONE = {
  type: "object",
  description: "A range zone or liquidation pocket. side is the trade it sets up once swept: long for a pocket below price, short for one above.",
  properties: {
    id: { type: "string" },
    coin: { type: "string" },
    label: { type: "string" },
    lo: { type: "number" },
    hi: { type: "number" },
    side: { type: "string", enum: ["long", "short"] },
    order: { type: "object", properties: { entry: { type: "number" }, stop: { type: "number" }, target: { type: "number" }, size: { type: "number" }, riskUsd: { type: "number" } }, required: ["entry", "stop", "target"] },
    sweepOdds: { type: "string" },
    overshoot: { type: "string" },
    note: { type: "string", maxLength: 300 },
  },
  required: ["id", "coin", "label", "lo", "hi", "side"],
};
const LINE = {
  type: "object",
  description: "A level whose close beyond it matters (range invalidation, a bull or bear marker).",
  properties: { id: { type: "string" }, coin: { type: "string" }, label: { type: "string" }, px: { type: "number" }, when: { type: "string", enum: ["close_above", "close_below"] }, tf: { type: "string", enum: ["1h", "4h", "1d"] } },
  required: ["id", "coin", "label", "px", "when", "tf"],
};

/** Equal once the top-level updatedAt is set aside (an edit that changes nothing else is not a change). */
function sameIgnoringStamp(a: string, b: string): boolean {
  try {
    const x = JSON.parse(a) as Record<string, unknown>;
    const y = JSON.parse(b) as Record<string, unknown>;
    delete x.updatedAt;
    delete y.updatedAt;
    return JSON.stringify(x) === JSON.stringify(y);
  } catch {
    return false;
  }
}

type Tool = McpToolListing & { run: (a: Record<string, unknown>) => Promise<{ ok: boolean; body: unknown }> };

export function createRadarMcp(ctx: RadarMcpContext, opts: { token: string | undefined }) {
  const now = ctx.now ?? Date.now;
  const token = opts.token?.trim();
  const iso = () => new Date(now()).toISOString();
  const ok = (body: unknown) => ({ ok: true, body });
  const err = (error: string) => ({ ok: false, body: { error } });
  const author = (a: Record<string, unknown>) => (typeof a.author === "string" && a.author.trim() ? a.author.trim().slice(0, 60) : "claude");

  /** Read the file, build the new one, and either show the diff or write it (once more on a race). */
  async function change(name: ControlName, a: Record<string, unknown>, build: (text: string | null, at: string) => Edit, fallbackReason: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = await ctx.store.read(name);
      let e: Edit;
      try {
        e = build(cur.text, iso());
      } catch (x) {
        return err(`radar/${name}.json on the store is not valid JSON (${x instanceof Error ? x.message : x}); fix or revert it first`);
      }
      if (!e.ok) return err(e.error);
      if (cur.text != null && sameIgnoringStamp(cur.text, e.next)) return ok({ status: "unchanged", file: `radar/${name}.json` });
      const d = diff(cur.text, e.next);
      if (a.apply !== true) return ok({ status: "preview", file: `radar/${name}.json`, diff: d, note: "Nothing written. Call again with apply: true to write it." });
      try {
        const c = await ctx.store.write(name, e.next, { author: author(a), summary: typeof a.reason === "string" && a.reason.trim() ? a.reason : fallbackReason, expect: cur.version });
        await ctx.afterWrite().catch(() => {});
        return ok({ status: "applied", change: c, diff: d, note: "In use from now; revert_change with this change id puts it back." });
      } catch (x) {
        if (x instanceof ConflictError && attempt === 0) continue;
        return err(x instanceof Error ? x.message : String(x));
      }
    }
    return err("the file kept changing under this write; read it again");
  }

  const latestOr = () => ctx.latest() ?? null;
  const tools: Tool[] = [
    // ---------- reads ----------
    {
      name: "get_snapshot",
      title: "Latest snapshot",
      description: "The last tick: per coin mark, moves (with z-scores), funding by venue, OI changes, long/short and taker mix, liquidations, estimated clusters, zone distances and sweep flags; plus the regime, account profiles, goals, desk cooldowns, venue health and the last 24 h of events.",
      inputSchema: { type: "object", properties: { coins: { type: "array", items: { type: "string" }, description: "Only these coins (default: all)." } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (a) => {
        const l = latestOr();
        if (!l) return err("no tick yet: the watch has just started");
        const only = Array.isArray(a.coins) ? new Set(a.coins.map((c) => String(c).toUpperCase())) : null;
        if (!only) return ok(l);
        const coins = Object.fromEntries(Object.entries((l.coins as Record<string, unknown>) ?? {}).filter(([k]) => only.has(k)));
        const ev = Array.isArray(l.events24h) ? (l.events24h as RadarEvent[]).filter((e) => only.has(e.coin)) : [];
        return ok({ ...l, coins, events24h: ev });
      },
    },
    {
      name: "get_events",
      title: "Event log",
      description: "Events the watch fired (7 days), newest first: edges, sweep stages, OI drops, funding extremes, liquidation bursts, line closes.",
      inputSchema: { type: "object", properties: { since: { type: "string", description: "ISO time; only events after it." }, coin: { type: "string" }, min: { type: "string", enum: ["low", "medium", "high"] }, limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (a) => {
        const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };
        const since = Date.parse(String(a.since ?? ""));
        const coin = typeof a.coin === "string" ? a.coin.toUpperCase() : null;
        const min = typeof a.min === "string" && a.min in RANK ? RANK[a.min as Severity] : 0;
        const limit = Math.min(500, Math.max(1, Number(a.limit) || 100));
        return ok({ events: ctx.events().filter((e) => (!Number.isFinite(since) || Date.parse(e.t) > since) && (!coin || e.coin === coin) && RANK[e.severity] >= min).slice(0, limit) });
      },
    },
    {
      name: "get_history",
      title: "Recent history",
      description: "Compact rows per coin per tick (mark, 1h change, funding, OI 1h and 4h, taker buy %, sweep flags), oldest first, up to 48 h.",
      inputSchema: { type: "object", properties: { coin: { type: "string" }, hours: { type: "number", minimum: 0.25, maximum: 48, default: 6 } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (a) => {
        const coin = typeof a.coin === "string" ? a.coin.toUpperCase() : null;
        const from = now() - Math.min(48, Math.max(0.25, Number(a.hours) || 6)) * 3_600_000;
        return ok({ rows: ctx.history().filter((r) => Date.parse(r.t) >= from && (!coin || r.coin === coin)) });
      },
    },
    {
      name: "get_regime",
      title: "Market regime",
      description: "The higher-timeframe regime Tradespace's scan reads from daily bars, refreshed hourly.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => {
        const l = latestOr();
        return l ? ok({ at: l.generatedAt, regime: l.regime ?? null, note: (l.venues as Record<string, string> | undefined)?.regime ?? null }) : err("no tick yet");
      },
    },
    {
      name: "get_settings",
      title: "Settings in use",
      description: "What the watch is using now: zones and lines, thresholds and the wake (with defaults filled in), the watchlist, account profiles, goals and notes, and anything it dropped as invalid. Read this before changing a setting.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => ok({ store: ctx.store.where, ...ctx.settings() }),
    },
    {
      name: "list_changes",
      title: "Change log",
      description: "Changes to the settings, newest first: id, time, author, files, reason. Includes edits made by hand on the store.",
      inputSchema: { type: "object", properties: { file: { type: "string", enum: ["zones", "config", "profiles", "goals"] }, limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (a) => {
        const name = isControlName(a.file) ? a.file : undefined;
        return ok({ store: ctx.store.where, changes: await ctx.store.log({ name, limit: Math.min(100, Math.max(1, Number(a.limit) || 20)) }) });
      },
    },
    // ---------- writes (settings only) ----------
    {
      name: "update_zones",
      title: "Update zones and lines",
      description: "Add or replace zones and lines by id, or remove them. A zone can carry the ready order he would place; the watch passes it through untouched.",
      inputSchema: { type: "object", properties: { upsert_zones: { type: "array", items: ZONE }, upsert_lines: { type: "array", items: LINE }, remove: { type: "array", items: { type: "string" }, description: "Zone or line ids to take out." }, ...writeProps } },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (a) => change("zones", a, (t, at) => editZones(t, a, at), "zones"),
    },
    {
      name: "update_thresholds",
      title: "Update thresholds and the wake",
      description:
        "Set or reset what fires an event and what wakes the routine. set maps dotted paths to values, e.g. {\"triggers.edgePct\": 0.8, \"triggers.edgeAtr\": 1.5, \"triggers.cooldownMin.funding_extreme\": 240, \"wake.minSeverity\": \"high\", \"wake.quiet\": \"23:00-09:00\"}. reset lists paths to put back to the default. Values out of range are refused.",
      inputSchema: { type: "object", properties: { set: { type: "object", additionalProperties: true }, reset: { type: "array", items: { type: "string" } }, ...writeProps } },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (a) => change("config", a, (t, at) => editConfig(t, a, at), "thresholds"),
    },
    {
      name: "set_watchlist",
      title: "Set the watchlist",
      description: `The coins the watch measures (Hyperliquid perp symbols, up to 25), or null to go back to the deploy's list. Takes effect on the next tick.`,
      inputSchema: { type: "object", properties: { coins: { type: ["array", "null"], items: { type: "string" } }, ...writeProps }, required: ["coins"] },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (a) => change("config", a, (t, at) => editWatchlist(t, a, at), "watchlist"),
    },
    {
      name: "update_account_profile",
      title: "Update an account profile",
      description:
        "Add or replace an account profile by id (the whole object), or remove one. Needs id and platform; everything else is his rules for that account as he states them (size, drawdown floor, daily or weekly loss caps, risk per trade, leverage, minimum R:R). The watch only carries profiles to the reader.",
      inputSchema: { type: "object", properties: { account: { type: "object", additionalProperties: true, properties: { id: { type: "string" }, platform: { type: "string" } }, required: ["id", "platform"] }, remove: { type: "string", description: "An account id to take out." }, ...writeProps } },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (a) => change("profiles", a, (t, at) => editProfile(t, a, at), "account profile"),
    },
    {
      name: "update_goals",
      title: "Record a goal or note",
      description:
        "His goals and standing instructions, in his words, each with an id, author and version. Pass one of add {text, scope?}, update {id, text?, scope?, status? active|done} or remove (an id). Turn the goal into settings with the other tools as well; this keeps the why.",
      inputSchema: {
        type: "object",
        properties: {
          add: { type: "object", properties: { text: { type: "string", maxLength: 1000 }, scope: { type: "string", maxLength: 60 } }, required: ["text"] },
          update: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, scope: { type: ["string", "null"] }, status: { type: "string", enum: ["active", "done"] } }, required: ["id"] },
          remove: { type: "string" },
          ...writeProps,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (a) => change("goals", a, (t, at) => editGoals(t, a, { now: at, author: author(a) }), "goals"),
    },
    {
      name: "revert_change",
      title: "Revert a change",
      description: "Put the files a change touched back to what they held just before it, as a new change. Get the id from list_changes.",
      inputSchema: { type: "object", properties: { change_id: { type: "string" }, ...writeProps }, required: ["change_id"] },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: async (a) => {
        if (typeof a.change_id !== "string" || !a.change_id) return err("change_id is required");
        let prior: Array<{ name: ControlName; text: string | null }>;
        try {
          prior = await ctx.store.before(a.change_id);
        } catch (x) {
          return err(x instanceof Error ? x.message : String(x));
        }
        const out: unknown[] = [];
        for (const p of prior) {
          const target = p.text ?? EMPTY[p.name];
          const bad = validate(p.name, target);
          if (bad.length) return err(`radar/${p.name}.json before that change did not hold together (${bad.join(", ")}); edit it instead`);
          const r = await change(p.name, { ...a, reason: typeof a.reason === "string" && a.reason ? a.reason : `revert ${a.change_id.slice(0, 12)}` }, () => ({ ok: true, next: target }), `revert ${a.change_id.slice(0, 12)}`);
          if (!r.ok) return r;
          out.push(r.body);
        }
        return ok({ results: out });
      },
    },
  ];

  const server = {
    info: SERVER,
    instructions: INSTRUCTIONS,
    list: () => tools.map(({ run: _r, ...t }) => t),
    call: async (name: string, args: Record<string, unknown>) => {
      const t = tools.find((x) => x.name === name);
      if (!t) return null;
      try {
        return await t.run(args);
      } catch (x) {
        return err(x instanceof Error ? x.message : String(x));
      }
    },
  };

  return async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    const unauthorized = () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="radar"' } });
    if (!token) return new Response(JSON.stringify({ error: "MCP off: set RADAR_API_TOKEN" }), { status: 503, headers: { "content-type": "application/json" } });
    if (path === "/mcp") {
      const auth = req.headers.get("authorization") ?? "";
      if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7).trim(), token)) return unauthorized();
    } else if (path.startsWith("/mcp/")) {
      if (!sameToken(decodeURIComponent(path.slice(5)), token)) return unauthorized();
    } else return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    return handleMcpRequest(req, server);
  };
}
