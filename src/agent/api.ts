// The agent API: REST under /api/v1/* and an MCP server at /api/mcp, both on bearer API keys, both calling the same
// tools (src/agent/tools.ts), every call written to the audit log. Plus the session-end cron (/api/cron/session-end).
// Mounted by src/journal/app.ts ahead of the desk's own password session.
import { createHmac, timingSafeEqual } from "node:crypto";
import { KeyStore, audit, type KeyView } from "../core/auth.ts";
import type { AiChoice } from "../ask/backend.ts";
import { claudeEditor, type EditFn } from "../core/editor.ts";
import { AgentJournal, NotFound, type EditLater } from "../core/journal.ts";
import { Refused, sessionEndSweep } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { AskClosed, AskMissing, type AskService } from "../ask/service.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { thesisErrorResponse } from "../thesis/service.ts";
import { GoalNotFound } from "../goals/service.ts";
import { GoalConflictError } from "../goals/store.ts";
import type { Candles } from "../verdicts/read.ts";
import type { GradeCache } from "../desk/grade.ts";
import { handleMcp } from "./mcp.ts";
import { narrow, withinDay } from "./key-limits.ts";
import { once, overRate } from "./limits.ts";
import { reach, type Reached } from "./reach.ts";
import { AGENT_KEY_MIN, ROUTINE_KEY_ID, agentKey, routineOn } from "./env-key.ts";
import { TOOLS, toolByName, type Tool } from "./tools.ts";

export type AgentDeps = {
  env: Record<string, string | undefined>;
  kv: Kv;
  /** Stand-ins for tests: the edit pass, the network for Propr and Hyperliquid, the clock. */
  editor?: EditFn | null;
  fetch?: Fetch;
  now?: () => number;
  /** 1h candles for the verdict grading (tests); default Hyperliquid's. */
  candles?: Candles;
  /** Final setup grades (src/desk/grade-store.ts), when this process keeps them. */
  setupGrades?: GradeCache | null;
  /** What the desk asks the routine (src/ask/service.ts). */
  asks?: AskService;
  /** Sends a saved entry's raw text to the routine's edit pass, when there is no editor here. */
  editLater?: EditLater | null;
  /** The owner's setting for who edits (src/ask/backend.ts). */
  aiChoice?: () => Promise<AiChoice>;
  /** The monolith's stale loops as one line (src/server/supervisor.ts staleLine); absent off the monolith. */
  stale?: () => string | null;
  /** The sector baskets' read (src/watch/sectors-run.ts sectorsRead), where this process runs the watch. */
  sectors?: () => unknown;
};

const json = (x: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

const safeEqual = (x: string, y: string) => {
  const a = Buffer.from(x);
  const b = Buffer.from(y);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * AGENT_KEY: an env-held bearer secret for the research routine, which reads it from the Vercel project at run
 * time (the RADAR_READ_KEY pattern) instead of holding a minted tsk_ key. It reaches the three REST thesis routes
 * (list, read, revise; author `agent`), the two signal queue routes (list, ack, the ack's verdicts included) and the read-only
 * macro block (GET /api/v1/macro, public data, no store), the questions the desk asked it (/api/v1/asks/:id..., src/ask), the volatility windows (GET /api/v1/windows) and the goals (GET/POST /api/v1/goals...) only:
 * and its keep or close on a trade the Propr guard tightened (POST /api/v1/guard/upkeep/:id; the guard acts on it):
 * never the verdicts read, never close, never MCP, never any other /api/v1 route, never a trade scope. Off when unset or shorter than AGENT_KEY_MIN characters.
 */
export { AGENT_KEY_MIN, agentKey, routineOn };
const AGENT_KEY_TOOLS = new Set(["thesis_list", "thesis_read", "thesis_revise", "signals_list", "signals_ack", "setups_list", "desk_frames_read", "desk_frame_write", "desk_research_check", "setups_board", "timeframes_read", "timeframe_packet", "timeframe_write", "macro_read", "windows_read", "goals_list", "goal_read", "goal_create", "goal_revise", "setups_inbox", "setup_get", "setup_submit", "setup_annotate", "setup_read", "setup_hold", "plan_checks", "plan_check", "checker_score", "forced_flow", "sectors_read", "levels_read", "options_read", "tape_read", "guard_upkeep_verdict", "conjecture_catalog", "conjecture_submit", "conjecture_request", "conjecture_different", "cases_list", "case_review", "relay_save", "mandates_read", "run_log_read", "run_log_write", "ask_read", "ask_image", "ask_tool", "ask_answer"]);
/** The /api/v1 prefixes AGENT_KEY may reach before its route is parsed; the tool check after parsing is the
 * real gate. Every REST route of an AGENT_KEY_TOOLS tool must sit under one (test/thesis.test.ts checks it). */
export const AGENT_KEY_PATHS = /^\/api\/v1\/(thesis|signals|setups|frames|timeframes|inbox|macro|windows|goals|coins|sectors|tape|options|guard|conjectures|cases|relay|asks|board|mandates|runlog)(\/|$)/;
const AGENT_KEY_VIEW: KeyView = { id: ROUTINE_KEY_ID, name: "AGENT_KEY", scopes: ["journal:read", "journal:write"], created_at: "", revoked_at: null };

function isAgentEnvKey(env: Record<string, string | undefined>, header: string | null): boolean {
  const want = agentKey(env);
  return !!want && want.length >= AGENT_KEY_MIN && safeEqual(header ?? "", `Bearer ${want}`);
}

/**
 * The live setups feed for a reader that cannot send headers: the hourly trading brief reaches the app only through
 * the Vercel connector's fetch, which takes a URL and nothing else, because its sandbox's proxy refuses this host.
 * GET /api/v1/inbox?feed=<token> lists the inbox (the setups_inbox tool) and GET /api/v1/frames?feed=<token> reads the
 * research, shared and each asset's (the desk_frames_read tool), both read only, and nothing more: no other route,
 * no other method, no write. The token is an HMAC of AGENT_KEY over the UTC hour, so a URL that lands in a log
 * opens those two reads for at most two hours and never reveals the key. Off when AGENT_KEY is off.
 */
export const INBOX_FEED_PARAM = "feed";
const FEED_HOUR_MS = 3_600_000;
export function inboxFeedToken(key: string, at: number): string {
  return createHmac("sha256", key).update(`tradespace:inbox-feed:${Math.floor(at / FEED_HOUR_MS)}`).digest("hex").slice(0, 40);
}
/** May this request read the owner's figures without a session: AGENT_KEY, a tsk_ key with journal:read, or the
 * hour's feed token (for the reader that cannot send headers)? */
export async function readsPrivate(env: Record<string, string | undefined>, kv: Kv, req: Request, now: number): Promise<boolean> {
  const auth = req.headers.get("authorization");
  const keys = new KeyStore(kv);
  if (auth) {
    const routine = isAgentEnvKey(env, auth);
    const key = routine ? AGENT_KEY_VIEW : await keys.verify(auth);
    return !!key?.scopes.includes("journal:read") && !(await keys.heldBack(key, routine));
  }
  const want = agentKey(env), got = new URL(req.url).searchParams.get(INBOX_FEED_PARAM);
  if (got && (await keys.heldBack(AGENT_KEY_VIEW, true))) return false;
  return !!want && want.length >= AGENT_KEY_MIN && !!got && [now, now - FEED_HOUR_MS].some((t) => safeEqual(got, inboxFeedToken(want, t)));
}

/** The routes the feed token opens, each a read-only tool. */
const FEED_ROUTES: Array<[RegExp, string]> = [
  [/^\/api\/v1\/inbox\/?$/, "setups_inbox"],
  [/^\/api\/v1\/frames\/?$/, "desk_frames_read"],
];
/** The read-only tool a valid feed token opens on this request, or null. */
function feedTool(env: Record<string, string | undefined>, method: string, path: string, url: URL, now: number): string | null {
  const want = agentKey(env);
  const got = url.searchParams.get(INBOX_FEED_PARAM);
  const tool = FEED_ROUTES.find(([re]) => re.test(path))?.[1];
  if (!want || want.length < AGENT_KEY_MIN || !got || method !== "GET" || !tool) return null;
  return [now, now - FEED_HOUR_MS].some((t) => safeEqual(got, inboxFeedToken(want, t))) ? tool : null;
}

/** REST route → tool and its arguments. */
function restRoute(method: string, path: string, url: URL, body: () => Promise<Record<string, unknown>>): Promise<{ tool: string; args: Record<string, unknown> } | null> | null {
  const q = () => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of url.searchParams) if (k !== "__path" && k !== INBOX_FEED_PARAM) o[k] = v;
    return o;
  };
  const m = /^\/api\/v1\/journal(?:\/([^/]+))?(\/trades)?\/?$/.exec(path);
  if (m) {
    const [, id, trades] = m;
    if (!id && method === "GET") return Promise.resolve({ tool: "journal_search", args: q() });
    if (!id && method === "POST") return body().then((b) => ({ tool: "journal_add_entry", args: b }));
    if (id && !trades && method === "GET") return Promise.resolve({ tool: "journal_get_entry", args: { id: decodeURIComponent(id) } });
    if (id && !trades && method === "PATCH") return body().then((b) => ({ tool: "journal_update_entry", args: { ...b, id: decodeURIComponent(id) } }));
    if (id && trades && method === "POST") return body().then((b) => ({ tool: "journal_link_trade", args: { ...b, id: decodeURIComponent(id) } }));
    return null;
  }
  const th = /^\/api\/v1\/thesis(?:\/([^/]+)\/([^/]+)(\/revise)?)?\/?$/.exec(path);
  if (th) {
    const [, kind, key, rev] = th;
    if (!kind && method === "GET") return Promise.resolve({ tool: "thesis_list", args: q() });
    if (kind && !rev && method === "GET") return Promise.resolve({ tool: "thesis_read", args: { kind: decodeURIComponent(kind), key: decodeURIComponent(key!) } });
    if (kind && rev && method === "POST") return body().then((b) => ({ tool: "thesis_revise", args: { ...b, kind: decodeURIComponent(kind), key: decodeURIComponent(key!) } }));
    return null;
  }
  {
    const gu = /^\/api\/v1\/guard\/upkeep\/([^/]+)\/?$/.exec(path);
    if (gu && method === "POST") return body().then((b) => ({ tool: "guard_upkeep_verdict", args: { ...b, id: decodeURIComponent(gu[1]!) } }));
  }
  if (/^\/api\/v1\/macro\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "macro_read", args: q() });
  if (/^\/api\/v1\/windows\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "windows_read", args: q() });
  if (/^\/api\/v1\/sectors\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "sectors_read", args: q() });
  if (/^\/api\/v1\/options\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "options_read", args: q() });
  if (/^\/api\/v1\/tape\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "tape_read", args: q() });
  {
    const fc = /^\/api\/v1\/coins(?:\/([^/]+))?\/forced\/?$/.exec(path);
    if (fc && method === "GET") return Promise.resolve({ tool: "forced_flow", args: fc[1] ? { coin: decodeURIComponent(fc[1]) } : {} });
    const lc = /^\/api\/v1\/coins\/([^/]+)\/levels\/?$/.exec(path);
    if (lc && method === "GET") return Promise.resolve({ tool: "levels_read", args: { ...q(), coin: decodeURIComponent(lc[1]!) } });
  }
  const ln = /^\/api\/v1\/lines(?:\/([A-Za-z0-9]+))?\/?$/.exec(path);
  if (ln) {
    const id = ln[1];
    if (!id && method === "GET") return Promise.resolve({ tool: "lines_list", args: q() });
    if (!id && method === "POST") return body().then((b) => ({ tool: "line_add", args: b }));
    if (id && method === "DELETE") return Promise.resolve({ tool: "line_remove", args: { id } });
    return null;
  }
  const gl = /^\/api\/v1\/goals(?:\/([a-z0-9-]+)(\/revise)?)?\/?$/.exec(path);
  if (gl) {
    const [, id, rev] = gl;
    if (!id && method === "GET") return Promise.resolve({ tool: "goals_list", args: q() });
    if (!id && method === "POST") return body().then((b) => ({ tool: "goal_create", args: b }));
    if (id && !rev && method === "GET") return Promise.resolve({ tool: "goal_read", args: { id } });
    if (id && rev && method === "POST") return body().then((b) => ({ tool: "goal_revise", args: { ...b, id } }));
    return null;
  }
  {
    const cj = /^\/api\/v1\/conjectures(?:\/([^/]+))?(\/(?:request|different))?\/?$/.exec(path);
    if (cj) {
      const [, id, req2] = cj;
      if (!id && method === "POST") return body().then((b) => ({ tool: "conjecture_submit", args: b }));
      if (id && !req2 && method === "GET") return Promise.resolve({ tool: "conjecture_catalog", args: { ...q(), coin: decodeURIComponent(id) } });
      if (id && req2 && method === "POST") return body().then((b) => ({ tool: req2 === "/different" ? "conjecture_different" : "conjecture_request", args: { ...b, id: decodeURIComponent(id) } }));
      return null;
    }
  }
  {
    // The trade record: what came of every idea, and why (src/desk/cases.ts).
    const cs = /^\/api\/v1\/cases(?:\/([^/]+)\/review)?\/?$/.exec(path);
    if (cs && !cs[1] && method === "GET") return Promise.resolve({ tool: "cases_list", args: q() });
    if (cs?.[1] && method === "POST") return body().then((b) => ({ tool: "case_review", args: { ...b, id: decodeURIComponent(cs[1]!) } }));
  }
  {
    // The setups inbox: his plans and logged trades; the desk loop decides and routes, never these routes.
    const ib = /^\/api\/v1\/inbox(?:\/([^/]+))?(?:\/(annotate|read|check|hold|release|arm|cancel|fill|close))?\/?$/.exec(path);
    if (ib) {
      const id = ib[1] ? decodeURIComponent(ib[1]) : undefined;
      const act = ib[2];
      if (!id && method === "GET") return Promise.resolve({ tool: "setups_inbox", args: q() });
      if (!id && method === "POST") return body().then((b) => ({ tool: "setup_submit", args: b }));
      if (id === "checks" && !act && method === "GET") return Promise.resolve({ tool: "plan_checks", args: {} });
      if (id === "checker" && !act && method === "GET") return Promise.resolve({ tool: "checker_score", args: {} });
      if (id && !act && method === "GET") return Promise.resolve({ tool: "setup_get", args: { id } });
      if (id && !act && method === "PATCH") return body().then((b) => ({ tool: "setup_update", args: { ...b, id } }));
      const TOOL: Record<string, string> = { annotate: "setup_annotate", read: "setup_read", check: "plan_check", hold: "setup_hold", release: "setup_release", arm: "setup_arm", cancel: "setup_cancel", fill: "trade_fill", close: "trade_close" };
      if (id && act && method === "POST") return (act === "release" || act === "arm" ? Promise.resolve({}) : body()).then((b) => ({ tool: TOOL[act]!, args: { ...b, id } }));
    }
  }
  {
    const ak = /^\/api\/v1\/asks\/([^/]+)(?:\/(image|tool|answer))?\/?$/.exec(path);
    if (ak) {
      const id = decodeURIComponent(ak[1]!);
      if (method === "GET" && ak[2] !== "tool" && ak[2] !== "answer") return Promise.resolve({ tool: ak[2] ? "ask_image" : "ask_read", args: { id } });
      if (method === "POST" && (ak[2] === "tool" || ak[2] === "answer")) return body().then((b) => ({ tool: `ask_${ak[2]}`, args: { ...b, id } }));
      return null;
    }
  }
  if (/^\/api\/v1\/mandates\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "mandates_read", args: {} });
  if (/^\/api\/v1\/runlog\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "run_log_read", args: q() });
  if (/^\/api\/v1\/runlog\/?$/.test(path) && method === "POST") return body().then((b) => ({ tool: "run_log_write", args: b }));
  if (/^\/api\/v1\/relay\/?$/.test(path) && method === "POST") return body().then((b) => ({ tool: "relay_save", args: b }));
  if (/^\/api\/v1\/trades\/log\/?$/.test(path) && method === "POST") return body().then((b) => ({ tool: "trade_log", args: b }));
  if (/^\/api\/v1\/desk-modes\/?$/.test(path) && method === "PUT") return body().then((b) => ({ tool: "desk_mode_set", args: b }));
  if (/^\/api\/v1\/signals\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "signals_list", args: q() });
  if (/^\/api\/v1\/setups\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "setups_list", args: q() });
  if (/^\/api\/v1\/board\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "setups_board", args: q() });
  if (/^\/api\/v1\/frames\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "desk_frames_read", args: q() });
  {
    const fr = /^\/api\/v1\/frames\/([a-z]+)(?:\/([A-Za-z0-9]{1,20}))?\/?$/.exec(path);
    if (fr && (method === "PUT" || method === "POST")) {
      if (fr[1] === "check" && !fr[2]) return body().then((b) => ({ tool: "desk_research_check", args: b }));
      return body().then((b) => ({ tool: "desk_frame_write", args: { ...b, frame: fr[1], coin: fr[2] } }));
    }
  }
  if (/^\/api\/v1\/timeframes\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "timeframes_read", args: {} });
  {
    const tf = /^\/api\/v1\/timeframes\/([a-z0-9]+)\/?$/.exec(path);
    if (tf && method === "GET") return Promise.resolve({ tool: "timeframe_packet", args: { timeframe: tf[1] } });
    if (tf && method === "PUT") return body().then((b) => ({ tool: "timeframe_write", args: { ...b, timeframe: tf[1] } }));
  }
  if (/^\/api\/v1\/signals\/ack\/?$/.test(path) && method === "POST") return body().then((b) => ({ tool: "signals_ack", args: b }));
  if (/^\/api\/v1\/verdicts\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "verdicts_list", args: q() });
  if (/^\/api\/v1\/calibration\/?$/.test(path) && method === "GET") return Promise.resolve({ tool: "calibration", args: q() });
  const al = /^\/api\/v1\/propr\/algos(?:\/([^/]+)(?:\/(pause|resume|cancel))?)?\/?$/.exec(path);
  if (al) {
    const id = al[1] ? decodeURIComponent(al[1]) : undefined;
    if (!al[2] && method === "GET") return Promise.resolve({ tool: "propr_algos", args: { ...q(), ...(id ? { id } : {}) } });
    if (!id && method === "POST") return body().then((b) => ({ tool: "propr_place_algo", args: b }));
    if (id && al[2] && method === "POST") return Promise.resolve({ tool: "propr_algo_action", args: { id, action: al[2] } });
    return null;
  }
  const st = /^\/api\/v1\/propr\/standing(?:\/([^/]+)\/remove)?\/?$/.exec(path);
  if (st) {
    if (st[1] && method === "POST") return body().then((b) => ({ tool: "propr_standing_remove", args: { ...b, id: decodeURIComponent(st[1]!) } }));
    if (!st[1] && method === "GET") return Promise.resolve({ tool: "propr_standing_list", args: q() });
    if (!st[1] && method === "POST") return body().then((b) => ({ tool: "propr_standing_add", args: b }));
    return null;
  }
  const pl = /^\/api\/v1\/plans(?:\/([a-z0-9-]+)\/revise)?\/?$/.exec(path);
  if (pl) return method === "POST" ? body().then((b) => (pl[1] ? { tool: "plan_revise", args: { ...b, id: pl[1] } } : { tool: "plan_write", args: b })) : null;
  if (/^\/api\/v1\/propr\/read-order\/?$/.test(path) && method === "POST") return body().then((b) => ({ tool: "propr_read_order", args: b }));
  const p = /^\/api\/v1\/propr\/(account|positions|orders|order|ladder|cancel|close|exits|trailing-stop|paper\/reset)\/?$/.exec(path);
  if (p) {
    const what = p[1]!;
    if (method === "GET" && ["account", "positions", "orders"].includes(what)) return Promise.resolve({ tool: `propr_${what}`, args: q() });
    if (method === "POST" && what === "ladder") return body().then((b) => ({ tool: "propr_place_ladder", args: b }));
    if (method === "POST" && what === "order") return body().then((b) => ({ tool: "propr_place_order", args: b }));
    if (method === "POST" && what === "exits") return body().then((b) => ({ tool: "propr_set_exits", args: b }));
    if (method === "POST" && what === "trailing-stop") return body().then((b) => ({ tool: "propr_trailing_stop", args: b }));
    if (method === "POST" && what === "paper/reset") return body().then((b) => ({ tool: "propr_paper_reset", args: b }));
    if (method === "POST" && (what === "cancel" || what === "close")) return body().then((b) => ({ tool: `propr_${what}`, args: b }));
  }
  return null;
}

type Via = "rest" | "mcp" | "cron" | "web";
export type AgentApi = ((req: Request, path: string) => Promise<Response | null>) & {
  /** One tool call with a key's checks, rate and log. For the desk's own agent (src/say/agent.ts); the caller answers for the key. */
  invoke: (tool: Tool, args: Record<string, unknown>, key: KeyView, via: Via) => Promise<{ ok: boolean; status: number; body: unknown }>;
};

export function createAgentApi(deps: AgentDeps): AgentApi {
  const { env, kv } = deps;
  const keys = new KeyStore(kv);
  const editor = deps.editor === undefined ? claudeEditor(env, kv) : deps.editor;
  const journal = new AgentJournal(kv, editor, deps.now ?? Date.now, deps.editLater ?? null, deps.aiChoice);

  async function invoke(tool: Tool, args: Record<string, unknown>, key: KeyView | null, via: Via) {
    const t0 = Date.now();
    const run = async (input: Record<string, unknown>): Promise<{ status: number; out: unknown }> => {
      let status = 200;
      let out: unknown;
      try {
        out = await tool.run(input, { env, kv, journal, caller: { keyId: key?.id ?? "system", name: key?.name ?? "system", ...(key?.account ? { account: key.account } : {}) }, fetch: deps.fetch, now: deps.now, candles: deps.candles, setupGrades: deps.setupGrades, stale: deps.stale, sectors: deps.sectors, asks: deps.asks });
        const st = (out as { status?: unknown } | null)?.status;
        if (st === "refused") status = 422;
        else if (tool.statusOf) status = tool.statusOf(out);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const th = thesisErrorResponse(e);
        if (th) {
          status = th.status;
          out = th.body;
        } else {
          status = e instanceof InputError ? 400 : e instanceof NotFound || e instanceof GoalNotFound || e instanceof AskMissing ? 404 : e instanceof Refused || e instanceof AskClosed || e instanceof GoalConflictError ? 409 : 502;
          out = { error: msg };
          if (status === 502) console.error(`agent tool ${tool.name}:`, msg);
        }
      }
      return { status, out };
    };
    let status: number;
    let out: unknown;
    const held = key ? await keys.heldBack(key, key.id === ROUTINE_KEY_ID) : null;
    const over = !held && key && key.scopes.includes(tool.scope) ? await overRate(kv, key, tool, args, (deps.now ?? Date.now)()) : null;
    if (held) {
      status = 403;
      out = { error: held };
    } else if (key && !key.scopes.includes(tool.scope)) {
      status = 403;
      out = { error: `this key lacks ${tool.scope}` };
    } else if (over) {
      status = 429;
      out = over;
    } else {
      const to: Reached & { status?: number } = key ? await reach(kv, key, tool, args).catch((e) => ({ error: e instanceof Error ? e.message : String(e), status: e instanceof InputError ? 400 : 502 })) : { args };
      if ("error" in to) {
        status = to.status ?? 403;
        out = { error: to.error };
      } else {
        args = to.args;
        const may = key ? await narrow(kv, key, tool, args, (deps.now ?? Date.now)()) : { args };
        if ("error" in may) {
          status = 403;
          out = { error: may.error };
        } else {
          args = may.args;
          ({ status, out } = await once(kv, key ?? { id: "system" }, tool, args, (input) => withinDay(kv, key, tool.name, input, (deps.now ?? Date.now)(), () => run(input))));
        }
      }
    }
    // A plain read that worked is logged without its answer: nothing uses it, and it was most of the log's size.
    const answerKept = status >= 400 || !(tool.readOnly || tool.unlogged);
    await audit(kv, { at: new Date(deps.now?.() ?? Date.now()).toISOString(), key_id: key?.id ?? null, key_name: key?.name ?? null, via, tool: tool.name, args: tool.unlogged ? { id: args.id } : args, ok: status < 400, status, result: answerKept ? out : {}, ms: Date.now() - t0 });
    return { ok: status < 400, status, body: out };
  }

  async function sessionCron(req: Request): Promise<Response> {
    const secret = env.CRON_SECRET?.trim();
    if (!secret) return json({ error: "Set CRON_SECRET on the server to run the session-end sweep." }, 503);
    if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return json({ error: "Unauthorized" }, 401);
    const t0 = Date.now();
    try {
      const r = await sessionEndSweep({ env, kv, journal, fetch: deps.fetch, now: deps.now, caller: { keyId: "cron", name: "session-end" } });
      if (r.status !== "skipped") await audit(kv, { at: new Date().toISOString(), key_id: null, key_name: "cron", via: "cron", tool: "session_end_sweep", args: {}, ok: true, status: 200, result: r, ms: Date.now() - t0 });
      return json(r);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await audit(kv, { at: new Date().toISOString(), key_id: null, key_name: "cron", via: "cron", tool: "session_end_sweep", args: {}, ok: false, status: 502, result: { error: msg }, ms: Date.now() - t0 });
      return json({ error: msg }, 502);
    }
  }

  const serve = async (req: Request, path: string): Promise<Response | null> => {
    if (path === "/api/cron/session-end") return sessionCron(req);
    const isMcp = path === "/api/mcp" || path === "/api/mcp/";
    if (!isMcp && !path.startsWith("/api/v1/") && path !== "/api/v1") return null;

    const auth = req.headers.get("authorization");
    const feedUrl = new URL(req.url);
    if (!auth && feedUrl.searchParams.has(INBOX_FEED_PARAM)) {
      const tool = feedTool(env, req.method, path, feedUrl, deps.now?.() ?? Date.now());
      if (!tool) return json({ error: "The feed token is wrong or out of date, or this route takes none: only GET /api/v1/inbox and GET /api/v1/frames read with one.", code: "feed_token" }, 401);
      const args = tool === "setups_inbox" ? Object.fromEntries([...feedUrl.searchParams].filter(([k]) => k !== "__path" && k !== INBOX_FEED_PARAM)) : {};
      const r = await invoke(toolByName(tool)!, args, AGENT_KEY_VIEW, "rest");
      return json(r.body, r.status);
    }
    const envKey = isAgentEnvKey(env, auth);
    const key = envKey ? AGENT_KEY_VIEW : await keys.verify(auth);
    if (!key) return json({ error: "Send a valid API key: Authorization: Bearer tsk_..." }, 401, { "www-authenticate": 'Bearer realm="tradespace"' });
    const envRefused = () => json({ error: "AGENT_KEY only lists, reads and revises theses (GET /api/v1/thesis, GET /api/v1/thesis/:kind/:key, POST /api/v1/thesis/:kind/:key/revise), lists and acks radar signals (GET /api/v1/signals, POST /api/v1/signals/ack), lists the desk's setups (GET /api/v1/setups), reads and writes the shared HTF and LTF documents and each asset's research (GET /api/v1/frames, PUT /api/v1/frames/:frame, PUT /api/v1/frames/:frame/:coin, PUT /api/v1/frames/check), reads which charts are due and one chart's packet and stores its read (GET /api/v1/timeframes, GET and PUT /api/v1/timeframes/:timeframe), reads the macro block (GET /api/v1/macro) and the volatility windows (GET /api/v1/windows), lists and reads the setups inbox, submits setups (logged, not armed), annotates them, writes the structured read and holds them (GET /api/v1/inbox, GET /api/v1/inbox/:id, POST /api/v1/inbox, POST /api/v1/inbox/:id/annotate|read|hold), reads the plans the checker has not answered, stores its answers and reads its score (GET /api/v1/inbox/checks, POST /api/v1/inbox/:id/check, GET /api/v1/inbox/checker) and lists, reads, creates and revises goals (GET /api/v1/goals, GET /api/v1/goals/:id, POST /api/v1/goals, POST /api/v1/goals/:id/revise), answers the guard's reviews (POST /api/v1/guard/upkeep/:id), reads what a conjecture may cite, submits one, says what is different this time and asks for less risk on it (GET /api/v1/conjectures/:coin, POST /api/v1/conjectures, POST /api/v1/conjectures/:id/different|request), and reads the trade record and writes why a trade worked or failed (GET /api/v1/cases, POST /api/v1/cases/:id/review), and saves a run's final summary for the public relay (POST /api/v1/relay), and reads and answers what the desk asked it (GET /api/v1/asks/:id, GET /api/v1/asks/:id/image, POST /api/v1/asks/:id/tool|answer).", code: "agent_key_scope" }, 403);
    if (envKey && !AGENT_KEY_PATHS.test(path)) return envRefused();

    if (isMcp) return handleMcp(req, key, (tool, args) => invoke(tool, args, key, "mcp"));

    const url = new URL(req.url);
    // Closing a thesis is the operator's alone: the desk's session (POST /api/thesis/:id/close), never a key.
    if (/^\/api\/v1\/thesis\/[^/]+\/close\/?$/.test(path)) return json({ error: "Closing a thesis is operator-only: close it on the desk (POST /api/thesis/:id/close with the desk's session).", code: "operator_only" }, 403);
    if (req.method === "GET" && (path === "/api/v1" || path === "/api/v1/" || path === "/api/v1/tools")) {
      return json({ key: { id: key.id, name: key.name, scopes: key.scopes, account: key.account ?? null, paused: !!(await keys.heldBack(key, envKey)), limits: key.limits ?? null }, tools: TOOLS.map((t) => ({ name: t.name, scope: t.scope, allowed: key.scopes.includes(t.scope), description: t.description, input: t.inputSchema })) });
    }
    let parsed: { tool: string; args: Record<string, unknown> } | null;
    try {
      const r = restRoute(req.method, path, url, async () => {
        const b = await req.json().catch(() => {
          throw new InputError("send a JSON object body");
        });
        if (!b || typeof b !== "object" || Array.isArray(b)) throw new InputError("send a JSON object body");
        return b as Record<string, unknown>;
      });
      parsed = r ? await r : null;
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    if (!parsed) return json({ error: `No route ${req.method} ${path}` }, 404);
    if (envKey && !AGENT_KEY_TOOLS.has(parsed.tool)) return envRefused();
    const r = await invoke(toolByName(parsed.tool)!, parsed.args, key, "rest");
    return json(r.body, r.status);
  };
  return Object.assign(serve, { invoke });
}
