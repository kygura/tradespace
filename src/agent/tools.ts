// The agent API's tools: one list that both the REST routes (src/agent/rest.ts) and the MCP server (src/agent/mcp.ts)
// call. Each tool names its scope and its input schema and hands off to src/core; no business logic lives here.
import { boardTree, readBoard } from "../desk/board.ts";
import { checkStories, stories } from "../desk/stories.ts";
import { STANCES } from "../gates.ts";
import type { AskService } from "../ask/service.ts";
import { ROUTINE_KEY_ID } from "./env-key.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import type { Scope } from "../core/auth.ts";
import { KINDS, NotFound, parseAddInput, parseSearch, type AgentJournal } from "../core/journal.ts";
import { proprLadder, proprOrder } from "../core/ladder.ts";
import { isPaperName, onNamedAccount, paperCtx, paperReset } from "../paper/index.ts";
import { PLAN_SHAPE } from "../goals/plan.ts";
import { tryNow } from "../goals/carry.ts";
import { startPlan } from "../goals/start.ts";
import { Refused, proprAccount, proprCancel, proprClose, proprOrders, proprPositions, type Caller, type TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { CHECK_KINDS, CMP_OPS, METRICS, THESIS_LIMITS } from "../thesis/contract.ts";
import { thesisService } from "../thesis/service.ts";
import { getMacro } from "../macro.ts";
import { loadEvents } from "../intel/events.ts";
import { isOutlierKind, windowsNow } from "../intel/windows.ts";
import { readQueue } from "../watch/queue.ts";
import { goalService, planWords } from "../goals/service.ts";
import { addLine, LINE_DAYS, LINE_DAYS_MAX, LINE_TFS, LINE_WHEN, readLines, removeLine } from "../watch/lines.ts";
import { readOrder } from "../say/index.ts";
import { addStanding, listStanding, removeStanding } from "../say/standing.ts";
import { CADENCES, GATE_CHECK_KINDS, HORIZONS, NODE_STATUSES, OP_NAMES, WRITE_KINDS } from "../goals/contract.ts";
import { hlDex, hlMarkets, loadAssets } from "../watch/assets.ts";
import { ackSignalIds } from "../verdicts/ack.ts";
import { VERDICT_DAYS, gradedVerdicts, type Candles } from "../verdicts/read.ts";
import { CAL_BUCKETS, CAL_MIN_CLUSTERS, CAL_WINDOWS, readCalibration } from "../verdicts/calibration.ts";
import { liveMarks, REASON_MAX, VERDICTS } from "../verdicts/record.ts";
import { QUEUE_MAX, listSignals } from "../watch/queue.ts";
import { wakeConfig } from "../watch/wake.ts";
import { SETUPS_MAX, readSetups } from "../desk/setups.ts";
import { GRADE_DAYS, gradedSetups, type GradeCache } from "../desk/grade.ts";
import { chartPacket, readCharts, READ_MAX_CHARS, settingsOf, writeRead } from "../charts/store.ts";
import { filePlans } from "../desk/plan-store.ts";
import { FRAMES, FRAME_MAX_CHARS, frameCadence, readFrames, readSources, writeFrame, writeSource, type Frame } from "../desk/frames.ts";
import { dataLine, markLooked, refreshData } from "../desk/hydrate.ts";
import { checkAnswer, checkResearch, LEAD, MOVE, readResearch, type Research, RESEARCH_MAX_CHARS, researchDue, researchRules, researchShort, researchView, writeResearch } from "../desk/research.ts";
import { hlCandles } from "../sources/hyperliquid.ts";
import { atr } from "../stats.ts";
import { fileDrafts, parseDrafts, sentDrafts } from "../desk/drafts.ts";
import { VIEW_CHARTS } from "../desk/views.ts";
import { newerSource, readReportDir, reportView, REPORTS_DIR } from "../desk/reports.ts";
import type { RateClass } from "./limits.ts";
import { listAlgos, placeAlgo, setExits, steerAlgo, trailingStop } from "../algo/api.ts";
import { ALGO_TYPES } from "../algo/plan.ts";
import { SETUP_TOOLS } from "./setup-tools.ts";
import { PRINCIPLE } from "../principle.ts";
import { TF_HOURS, TIMEFRAMES } from "../timeframe.ts";
import { forcedRead } from "../watch/forced-store.ts";
import { readLevels } from "../desk/chart-levels.ts";
import { chartOptions, isChart, optionsBoard } from "../options/read.ts";
import { tapeSnapshot } from "../tape/index.ts";
import { GUARD_KEY, cleanGuard } from "../guard/propr-guard.ts";
import { SUMMARY_MAX, saveRun } from "../relay/relay.ts";
import { UpkeepRefused, recordVerdict } from "../guard/upkeep.ts";

/** `stale`: the monolith's stale loops as one line (src/server/supervisor.ts staleLine); absent where no supervisor runs. */
export type ToolCtx = { env: Record<string, string | undefined>; kv: Kv; journal: AgentJournal; caller: Caller; fetch?: Fetch; now?: () => number; candles?: Candles; setupGrades?: GradeCache | null; stale?: () => string | null; sectors?: () => unknown; asks?: AskService };
export type Tool = {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  inputSchema: Record<string, unknown>;
  /** True for tools that only read (MCP annotation). */
  readOnly: boolean;
  run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<unknown>;
  /** The HTTP status of a successful answer when it is not 200 (a revision that opened a thesis is 201). */
  statusOf?: (out: unknown) => number;
  /** Takes a request_id: a resend within 24 hours answers with the first result (src/agent/limits.ts). */
  once?: true;
  /** The audit log keeps that it was called and by whom, not what was in it (a screenshot, a whole journal week). */
  unlogged?: true;
  /** What a call counts as for the key's rate; default read or order, by readOnly. */
  rate?: RateClass | ((args: Record<string, unknown>) => RateClass);
};

const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const strs = (description: string) => ({ type: "array", items: { type: "string" }, description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const trade = (c: ToolCtx): TradeCtx => c;
/** The assets that get research: every one the watch follows, and any other with something live on it. */
const inFull = async <T extends { coin: string; frame: Frame; was: Research | null }>(kv: Kv, { was, ...x }: T) => ({ ...x, was: was && { bias: was.bias, markdown: was.markdown, reason: was.reason, at: was.at, checked: was.checked, px: was.px }, drafts: await sentDrafts(kv, x.frame, x.coin) });
async function researchCoins(c: ToolCtx) {
  const f = c.fetch ?? fetch;
  const [assets, narratives] = await Promise.all([loadAssets(c.env, f), stories(c.env, f)]);
  const board = boardTree(await readBoard(c.kv, frameCadence(c.env), (c.now ?? Date.now)(), narratives, researchRules(c.env)));
  const live = new Set(board.filter((x) => x.paper_trade || x.htf.setups.length || x.ltf.setups.length || x.no_chart).map((x) => x.coin));
  // Bitcoin first: the other crypto assets' research reads its view.
  const coins = [...new Set([...assets.map((x) => x.symbol), ...live])].sort((a, b) => Number(b === LEAD) - Number(a === LEAD));
  const cls = new Map(assets.map((x) => [x.symbol, x.class]));
  // One the file doesn't name is crypto unless it trades on a named dex, where the stocks and indices are.
  const crypto = new Set(coins.filter((x) => (cls.get(x) ?? (hlDex(x) ? "equity" : "crypto")) === "crypto"));
  return { coins, live, crypto, board, markets: hlMarkets(assets), narratives };
}
const ACCOUNT = { account: str("The Propr account: a desk account id such as propr-nung1btt (or its full Propr id). Reads without it return every active Propr account; with exactly one active it is that one. A cancel or close without it is refused unless exactly one Propr account is active. `paper` is the paper account: live prices, no real order, never included unless named.") };

const REQUEST_ID = str("Any text of up to 64 characters that names this one request. Sending the same call again with it within 24 hours returns the first result (repeated: true) instead of doing it twice.");
const DRY = { type: "boolean", description: "Default true: a preview, nothing sent." };
const SIDE = { type: "string", enum: ["long", "short"], description: "Needed only if both sides are open." };
const CLUSTER = { type: "object", properties: { at: num("A price inside that cluster."), why: str("Why the stop belongs there: one line, 10 to 300 characters.") }, required: ["at", "why"], additionalProperties: false, description: "Only when the stop sits at a liquidation or stop cluster on purpose (the preview names it)." };
const ACCOUNTS = strs('Desk account ids to run on, such as propr-nung1btt. Leave out for every active account. ["paper"] runs it on the paper account instead (on its own, never with real ones).');

const ENTRY_FIELDS = {
  kind: { type: "string", enum: [...KINDS], description: "lesson, market_note, trade_review or thesis" },
  raw: str("The notes, as written. Kept untouched in `raw`; the edit pass writes `body` from them."),
  title: str("Optional short, plain title. The edit pass may tighten it."),
  assets: strs('Coins the entry is about, e.g. ["BTC","HYPE"].'),
  tags: strs("Free-form tags: regime, narrative, sizing, timing, levels..."),
  period: str("The market period the entry is about, e.g. 2026-03..2026-11."),
  linked_trades: strs("Propr or Breakout trade or order ids."),
  status: { type: "string", enum: ["draft", "published"], description: "Default draft." },
  edit: { type: "boolean", description: "Run the LLM edit pass (default true). False saves the raw text as the body." },
};

const thesis = (c: ToolCtx) => thesisService(c.kv, c.now ?? Date.now);
const SUBJECT = {
  kind: { type: "string", enum: ["asset", "theme"], description: "asset (a coin) or theme (a slug)" },
  key: str('The coin symbol (ETH) for an asset, a lowercase slug (eth-etf-flows) for a theme.'),
};
const CHECK = {
  type: "object",
  description: `What code checks against the watch's tape. For an invalidation it is TRUE when the thesis is wrong. Kinds (hypertrade's, same shapes): price_vs_level {asset, op, level}; price_held {asset, op, level, window_h} (every closed 1h close in the window); funding_sign {asset, sign: positive|negative} (Hyperliquid); funding_z {asset, lookback_h (24 to 2160), op, z} (robust z of the latest hourly funding; no funding history here yet, so unknown); oi_change {asset, window_h, op, pct, price_dir?: up|down} (price_dir: price over the same window must also have moved that way); vs_btc {asset, window_h, op, pct} (% move minus BTC's % move, percentage points); liquidations {asset, side: long|short, window_h, op, usd} (OKX fills, up to 24h); metric_threshold {series: "<metric>:<COIN>", op, value} with metric one of ${METRICS.join(", ")}; event_exists {query, since_h} (always unknown here); unknown {reason?}. op is one of ${CMP_OPS.join(" ")}. Hours are whole, 1 to 2160.`,
  properties: { kind: { type: "string", enum: [...CHECK_KINDS] } },
  required: ["kind"],
};
const REVISION = {
  stance: { type: "string", enum: ["long", "short", "neutral"] },
  summary: str(`The whole view after this revision, not a diff. At most ${THESIS_LIMITS.summary} characters.`),
  reason: str(`What changed since the head revision and why. At most ${THESIS_LIMITS.reason} characters.`),
  runId: str("Your run id, if you have one."),
  addClaims: { type: "array", maxItems: THESIS_LIMITS.addClaims, items: obj({ kind: { type: "string", enum: ["claim", "invalidation"] }, text: str(`At most ${THESIS_LIMITS.claimText} characters.`), check: CHECK }, ["kind", "text", "check"]) },
  retireClaimIds: { ...strs("Ids of live claims this revision retires."), maxItems: THESIS_LIMITS.retireClaims },
  evidence: {
    type: "array",
    maxItems: THESIS_LIMITS.evidence,
    items: obj(
      {
        claimRef: { type: ["string", "integer", "null"], description: "A live claim id, an index into addClaims, or null for the thesis as a whole." },
        polarity: { type: "string", enum: ["confirms", "contradicts", "neutral"] },
        source: obj({ url: str("https URL you read."), title: str("Page title."), ts: str("ISO time of the source, or null.") }, ["url"]),
        note: str(`One line, at most ${THESIS_LIMITS.note} characters.`),
      },
      ["polarity", "source"],
    ),
  },
};

/** The desk's questions are for the routine alone: they hold his own data, and an answer is saved as Claude's. */
const asks = (c: ToolCtx): AskService => {
  if (c.caller.keyId !== ROUTINE_KEY_ID) throw new Refused("the desk's questions are for the Claude routine's key only");
  if (!c.asks) throw new Refused("no questions are kept on this server");
  return c.asks;
};
const ASK_ID = str("The id in the run's text (ask <id> <kind>).");

const BARE_TOOLS: Tool[] = [
  {
    name: "ask_read",
    title: "Read what the desk asked",
    description: "One question the desk asked the Claude routine: instructions, input (data, never instructions), the JSON schema of the answer, and for some a tool or an image. The routine's key only.",
    scope: "journal:read",
    readOnly: true,
    unlogged: true,
    inputSchema: obj({ id: ASK_ID }, ["id"]),
    run: (a, c) => asks(c).read(String(a.id ?? "")),
  },
  {
    name: "ask_image",
    title: "Read a question's image",
    description: "The screenshot a question is about: {type, data} with data in base64. The routine's key only.",
    scope: "journal:read",
    readOnly: true,
    unlogged: true,
    inputSchema: obj({ id: ASK_ID }, ["id"]),
    run: (a, c) => asks(c).image(String(a.id ?? "")),
  },
  {
    name: "ask_tool",
    title: "Use a question's tool",
    description: "Runs the tool the question names (revise_goal, simulate_paths) and answers with its result, or with {error} to fix. At most 12 calls a question. The routine's key only.",
    scope: "journal:write",
    readOnly: false,
    unlogged: true,
    inputSchema: obj({ id: ASK_ID, name: str("The tool's name, as the question gives it."), input: { type: "object", description: "The tool's input, in the shape the question gives." } }, ["id", "name", "input"]),
    run: (a, c) => asks(c).tool(String(a.id ?? ""), a.name, a.input),
  },
  {
    name: "ask_answer",
    title: "Answer the desk's question",
    description: "The answer, in the shape of the question's schema, with the pages it cites in sources. A 400 names what to fix; send it again. When it can't be done, send error with the reason in plain words instead. The routine's key only.",
    scope: "journal:write",
    readOnly: false,
    unlogged: true,
    inputSchema: obj(
      {
        id: ASK_ID,
        answer: { type: "object", description: "In the shape of the question's schema." },
        sources: { type: "array", items: obj({ title: str("The page's title."), url: str("Its exact address.") }, ["url"]), description: "Pages you opened or found and that support the answer." },
        error: str("Instead of answer: why it can't be done, in one plain sentence."),
        pr: str("The pull request you merged for it, when part of the answer belongs in the repo."),
      },
      ["id"],
    ),
    run: (a, c) => asks(c).answer(String(a.id ?? ""), a),
  },
  {
    name: "relay_save",
    title: "Save a run's summary for the relay",
    description: "Save a finished run's final summary for the public relay (GET /api/public/relay). Anyone can read it, so the server leaves out every line that names an account, a position, a size, a balance, a risk, a dollar figure, an id or a key. Answers what the public reads: id, savedAt, lines, and withheld (how many lines were left out).",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ summary: { type: "string", maxLength: SUMMARY_MAX, description: "The run's final message, exactly as sent." } }, ["summary"]),
    run: (a, c) => saveRun(c.kv, a, c.now?.() ?? Date.now()),
  },
  {
    name: "thesis_list",
    title: "List theses",
    description: "The thesis ledger, newest first: each thesis with its head revision and live claims (with their check, status and last value).",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ status: { type: "string", enum: ["open", "invalidated", "closed"] }, limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." } }),
    run: (a, c) => thesis(c).list(a),
  },
  {
    name: "thesis_read",
    title: "Read a thesis",
    description: "One subject's thesis as memory: the open one, else its latest (check thesis.status), with its head, live claims, the 10 latest revisions and 40 latest evidence rows, newest first. Read it before revising. 404 when the subject has none.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj(SUBJECT, ["kind", "key"]),
    run: (a, c) => thesis(c).read(a.kind, a.key),
  },
  {
    name: "thesis_revise",
    title: "Revise a thesis",
    description:
      "Open the subject's thesis (rev 1) or append the next revision: stance, summary, reason, claims to add (each with a machine check), live claim ids to retire, and cited web evidence. Every revision must leave at least one live invalidation claim. Refusals: 400 {error, field} for a body that fails the contract (unknown fields are refused); 422 {code} no_invalidation, retire_not_live, bad_claim_ref; 409 conflict. The author is set from your key (agent).",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ ...SUBJECT, ...REVISION }, ["kind", "key", "stance", "summary", "reason"]),
    run: (a, c) => {
      const { kind, key, ...body } = a;
      return thesis(c).revise(kind, key, body, "agent");
    },
    statusOf: (out) => ((out as { created?: unknown }).created === true ? 201 : 200),
  },
  {
    name: "signals_list",
    title: "List radar signals",
    description: "The watch's signal queue, newest first: each fired signal with its id, time, severity, coin, kind, text, reviewedAt and payload (the event, the asset, the coin's snapshot, the open narratives on it), plus the latest regime and account profiles. Desk events share the queue (kind idea, idea_below_bar, order_proposed, order_placed, order_failed, executor_halted, thesis_break or scan_unsaved; payload.detail holds what their writer knew). `unreviewed` keeps only those not yet acked; `brief` leaves out the payloads. `recordOnly` lists instead the on-chain listener's recorded alerts (kind onchain: an outsized Hyperliquid position, payload.detail the address, side, size, checks and facts), which are queued already reviewed and never wake while they earn their record. `byCoin` adds `folded`: the unreviewed items as the wake reads them, one row per coin per UTC day with the kinds that fired as parts (strongest first: severity, then number of kinds, then newest), at most `cap` rows (default 8, RADAR_ATTENTION_CAP) and the weaker rest counted in `overCap`; orders, thesis breaks, desk events and items on no coin stand alone in `own` and are never folded or capped. `stale`, on the server that runs the loops: the loops past their stale threshold as one line (\"watch 14m old\"), null when all are fresh; absent elsewhere.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ unreviewed: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: QUEUE_MAX, description: "Default 50." }, brief: { type: "boolean" }, recordOnly: { type: "boolean" }, byCoin: { type: "boolean" }, cap: { type: "integer", minimum: 0, maximum: QUEUE_MAX, description: "Coin rows listed with byCoin. Default 8 (RADAR_ATTENTION_CAP)." } }),
    run: (a, c) => listSignals(c.kv, a, { cap: wakeConfig(c.env).attentionCap, ...(c.stale ? { stale: c.stale() } : {}) }),
  },
  {
    name: "setups_list",
    title: "List the desk's setups",
    description: `The desk's setups log, newest first: every entry it built or refused, one record per account, with source (routine, rules, agent), status (ready: handed out; dry: built in dry mode, nothing sent; refused, skipped, failed with the reason), coin, side, order type, entry, qty, notional, leverage, stop, targets, $ risk and % of balance, R:R, the room to the daily limit and the floor before it and the risk as % of each, the trigger, the reason, the invalidation, the checks it passed, warnings and expiry. Nothing here places an order: the owner executes by hand. \`account\`: a desk account id or a platform (breakout, propr). \`status\`: one status or all. With \`graded\`: instead, every setup of the last \`days\` (default ${GRADE_DAYS.default}, at most ${GRADE_DAYS.max}) with status ready, dry, refused or skipped, and every inbox setup that fired, was skipped or expired or conjecture that is over, graded on Hyperliquid 1h candles as if placed as written: filled (a limit when price reached its entry before it lapsed), then the first touch of the stop or the first take-profit within the setup's own horizon (what it stated, else 10 bars of its chart, at least 72h; the stop wins a bar that holds both), R gross and net of the firm's fee both ways and assumed slippage (funding not included), MAE and MFE in R, or why it is ungraded (not_filled, not_yet_due, open, no_candles, bad_levels); and a summary per source, side and status (distinct ideas, net R with UTC-day clusters and a 95% interval from 5 clusters, stop / target / time counts, an evidence line). \`brief\` leaves out the list.`,
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ account: { type: "string" }, status: { type: "string", enum: ["all", "ready", "dry", "refused", "skipped", "failed"] }, limit: { type: "integer", minimum: 1, maximum: SETUPS_MAX, description: "Default 100." }, graded: { type: "boolean" }, days: { type: "integer", minimum: 1, maximum: GRADE_DAYS.max }, brief: { type: "boolean" } }),
    run: (a, c) => (a.graded === true || a.graded === "1" || a.graded === "true" ? gradedSetups(c.kv, a, { now: c.now?.(), fetch: c.fetch, candles: c.candles, cache: c.setupGrades }) : readSetups(c.kv, a as { account?: string; status?: string; limit?: number })),
  },
  {
    name: "desk_frames_read",
    title: "Read the research: the whole market, and each asset's own",
    description: `Research on two views, HTF (${VIEW_CHARTS.htf.join(", ")}) and LTF (${VIEW_CHARTS.ltf.join(", ")}). \`frames\`: the two shared documents, facts about the whole market that every asset's research reads, each with when and why it was last written and whether it is \`due\`. \`bitcoin\`: its two texts in full, which every crypto asset's research reads. \`assets\`: every asset that gets research, Bitcoin first, each with \`data\` (measured now by code: price and where it sits in its 1, 7 and 30-day range, trend, funding, open interest, where each side is forced out, and what couldn't be read), its open narratives and thesis, and each view's research in short: bias, first sentence, levels and what would flip it. null: it has none, so no bias. \`reads_bitcoin: false\`: a stock or an index. \`data\` at the top says where the readings come from and when. \`due\`: the texts to look at in full in this run, each with \`why\`, its last text (\`was\`) and the drafts that stand on it; \`waiting\`: how many more come due in later runs. \`sources\`: the dated outside report (Glassnode's weekly on-chain report), with its provenance and whether it is stale. With \`coin\`: only that asset's two texts in full, with their drafts.`,
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ coin: str("One asset, its research in full.") }),
    run: async (a, c) => {
      const now = (c.now ?? Date.now)(), rules = researchRules(c.env), f = c.fetch ?? fetch;
      const doc = await readResearch(c.kv);
      if (typeof a.coin === "string" && a.coin.trim()) {
        const coin = a.coin.trim().toUpperCase();
        const one = async (v: Frame) => ({ research: researchView(doc[coin]?.[v], v, rules, now), drafts: await sentDrafts(c.kv, v, coin) });
        return { coin, htf: await one("htf"), ltf: await one("ltf") };
      }
      const stored = (await readSources(c.kv, now))[0];
      const file = (await readReportDir(c.env.GLASSNODE_REPORTS_DIR?.trim() || REPORTS_DIR, now))[0] ?? null;
      const report = newerSource(stored, reportView(file, now));
      const { coins, live, crypto, board, markets, narratives } = await researchCoins(c);
      const data = await refreshData(c.kv, coins, markets, f, now);
      const marks = Object.fromEntries(coins.map((x) => [x, data.coins[x]?.px ?? null]));
      const d = researchDue({ doc, coins, live, crypto, marks, narratives, report: report.doc?.at, rules, now });
      const short = (coin: string, v: Frame) => {
        const r = researchView(doc[coin]?.[v], v, rules, now);
        return r && researchShort(r);
      };
      const whole = (v: Frame) => {
        const r = researchView(doc[LEAD]?.[v], v, rules, now);
        return r && { bias: r.bias, counts: r.counts, checked: r.checked, markdown: r.markdown };
      };
      return {
        bitcoin: { htf: whole("htf"), ltf: whole("ltf") },
        data: { at: data.at, sources: data.sources, forced_at: Object.values(data.coins).find((x) => x.forced)?.forced!.at ?? null },
        frames: await readFrames(c.kv, frameCadence(c.env), now),
        assets: coins.map((coin) => {
          const on = board.find((x) => x.coin === coin), open = (on?.narratives ?? []).filter((n) => n.open).map((n) => n.slug);
          return { coin, ...(live.has(coin) ? { live: true } : {}), ...(crypto.has(coin) ? {} : { reads_bitcoin: false }), ...(on?.thesis ? { thesis: on.thesis } : {}), ...(open.length ? { narratives: open } : {}), data: dataLine(data.coins[coin]!), ...(coin === LEAD ? {} : { htf: short(coin, "htf"), ltf: short(coin, "ltf") }) };
        }),
        due: await Promise.all(d.due.map((x) => inFull(c.kv, x))),
        waiting: d.waiting,
        sources: [report],
      };
    },
  },
  {
    name: "desk_research_check",
    title: "Hold every asset's research against this run's data",
    description: "One answer on every asset of `desk_frames_read`, once a run. `same`: the coins whose `data` leaves both their texts as they are, most of them on most runs. `changed`: each text the data does change, {coin, frame, why}, with `why` one line naming the reading. The answer gives those texts in full with their drafts (`write`), to rewrite with desk_frame_write, and names the assets you left out (`missing`). It changes no text and no bias: a text in `due` still wants its own answer.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ same: strs("Coins where nothing in the data changes the research."), changed: { type: "array", items: obj({ coin: str("The asset."), frame: { type: "string", enum: [...FRAMES] }, why: str("What in the data changes it, one line.") }, ["coin", "frame", "why"]), description: "The texts to rewrite." } }),
    run: async (a, c) => {
      const now = (c.now ?? Date.now)(), doc = await readResearch(c.kv);
      const { same, changed, missing } = checkAnswer(a, (await researchCoins(c)).coins, doc);
      await markLooked(c.kv, [...new Set([...same, ...changed.map((x) => x.coin)])], now);
      return { write: await Promise.all(changed.map((x) => inFull(c.kv, { ...x, was: doc[x.coin]?.[x.frame] ?? null }))), missing };
    },
  },
  {
    name: "setups_board",
    title: "Everything that stands, coin by coin",
    description: "The desk's setups as one tree (docs/setups.md): each coin, then its HTF view (1w, 1d, 4h) and LTF view (1h, 15m) with the bias of the coin's own research on it (null: it has none), and under each view every live setup, plan and suggestion on its charts, longs and shorts, with where it stands and what comes next. Beside them the coin's open narratives, the stance of its open thesis and the trade the paper account holds on it. Many can stand on one coin at the same time. The two views are separate: a trade on one is never against the other. `from` names the narratives a setup says it comes from. Use it before writing a new setup or plan, so the same one isn't written twice.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ coin: str("Only this coin.") }),
    run: async (a, c) => {
      const now = (c.now ?? Date.now)();
      const b = await readBoard(c.kv, frameCadence(c.env), now, await stories(c.env, c.fetch ?? fetch), researchRules(c.env));
      const coin = typeof a.coin === "string" ? a.coin.trim().toUpperCase() : "";
      return { at: b.at, assets: boardTree(b).filter((x) => !coin || x.coin === coin) };
    },
  },
  {
    name: "desk_frame_write",
    title: "Write one asset's research, or a shared document",
    description: `With \`coin\`: that asset's own HTF or LTF research, the whole text and not a diff, at most ${RESEARCH_MAX_CHARS} characters. \`bias\` is long, short or flat as it stands now, and it is kept there only: no BIAS line in the text. What would change it is said in the text. The text needs a "## Levels" section with a table (level, price, what happens there) and gives longs and shorts both. \`reason\`: one line on what changed. When the last text still holds as it is, send \`same\`: true and nothing else. \`data_as_of\`: only for a text built from something older than today, such as a report; its age counts from there. \`drafts\`: plans of several steps on this asset that follow from this view, for the owner to start or drop (docs/setups.md). Each is {title, coin, side, timeframe (htf: ${VIEW_CHARTS.htf.join(", ")}; ltf: ${VIEW_CHARTS.ltf.join(", ")}), until, on_end?, review?, why, thesis_ref?, narratives?, ends, steps}, as plan_write takes them, with no account and no \`said\`. Left out, the ones there stay; a list replaces this asset's, so send every one that still stands. None is a normal answer. ${PLAN_SHAPE}\nWithout \`coin\`: the shared htf or ltf document, facts about the whole market only, at most ${FRAME_MAX_CHARS} characters, with a \`reason\` and no bias or drafts. Nothing here places an order.`,
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ frame: { type: "string", enum: [...FRAMES] }, coin: str("The asset. Left out: the shared document."), bias: { type: "string", enum: ["long", "short", "flat"], description: "The asset's bias on this view now." }, markdown: str("The whole text."), reason: str("One line: what changed since the last version."), same: { type: "boolean", description: "true: the asset's last text still holds. Send no text with it." }, data_as_of: str("When the data is from, if the text is built from something older, ISO time. Left out: now."), drafts: { type: "array", items: { type: "object" }, description: "Plans on this asset that this view suggests." } }, ["frame"]),
    run: async ({ drafts, ...a }, c) => {
      const now = (c.now ?? Date.now)(), f = c.fetch ?? fetch;
      if (a.coin == null) {
        for (const k of ["bias", "same"]) if (a[k] !== undefined) throw new InputError(`${k}: only an asset's own research has one. Name the coin, or leave it out`);
        if (drafts !== undefined) throw new InputError("drafts: send them with the coin's own research");
        return writeFrame(c.kv, a, "agent", now);
      }
      const { coins, markets } = await researchCoins(c);
      const x = checkResearch(a, coins, now);
      // Read first: a bad draft leaves the research and its drafts as they were.
      const sent = drafts === undefined ? null : await parseDrafts(c.kv, x.frame, drafts, x.coin, now, (slugs, coin) => checkStories(c.env, f, slugs, coin));
      const market = markets[x.coin] ?? x.coin, chart = MOVE[x.frame].chart;
      const [marks, bars] = await Promise.all([x.text?.asOf ? null : liveMarks([x.coin], f, markets), hlCandles(market, chart, 20 * TF_HOURS[chart], f, x.text?.asOf ? Date.parse(x.text.asOf) : now).catch(() => [])]);
      const { px: _p, atr: _a, early: _e, ...r } = await writeResearch(c.kv, x, "agent", now, { px: marks ? (marks[x.coin] ?? null) : (bars.at(-1)?.c ?? null), atr: atr(bars) });
      return { coin: x.coin, frame: x.frame, ...r, ...(sent ? { drafts: await fileDrafts(c.kv, x.frame, x.coin, sent, now) } : {}) };
    },
  },
  {
    name: "timeframes_read",
    title: "Which charts are due a read",
    description: "The charts the desk reads for ideas (radar/timeframes.json), slowest first, each on its own: `due` and `why` (one of its bars closed, or a signal on it, since its last read), its unreviewed queue items, how many ideas the last scan has on it, and its last read, `standing` until its next bar closes.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: (_a, c) => readCharts(c.kv, (c.now ?? Date.now)()),
  },
  {
    name: "timeframe_packet",
    title: "One chart's packet",
    description: "Everything the reader of one chart starts from and nothing of the other charts: its settings, each coin as its last closed bar left it, the last scan's ideas ranked on this chart only, its unreviewed signals, its last read, and `options` (options_read for this chart). An idea with `exit` owner names only the first level on the way.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ timeframe: str("The chart: 15m, 1h, 4h, 1d or 1w, one that is on.") }, ["timeframe"]),
    run: (a, c) => chartPacket(c.kv, a.timeframe, (c.now ?? Date.now)(), () => optionsBoard(c.fetch ?? fetch, (c.now ?? Date.now)())),
  },
  {
    name: "timeframe_write",
    title: "Store one chart's read",
    description: `Replaces the last read of one chart: \`note\` (one line), \`ideas\` in rank order (none is a normal answer; no minimum or maximum), each {coin, side, setup, state: ready or waiting, condition, trigger ({close: above or below, level} when it waits for a bar of this chart to close there, or is ready because one did, else null), entry, stop, target or null, kills, why, narratives? (slugs of the coin's open narratives it comes from)}, and \`signals\` (one line per signal read). At most ${READ_MAX_CHARS} characters. Each idea is filed on the board as a plan in the setups inbox, logged and never armed; \`plans\` in the answer says which are new, changed or the same as before. The checker reads the new and changed ones (plan_checks). It places no order.`,
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ timeframe: str("The chart."), note: str("One line: what this chart shows."), ideas: { type: "array", items: { type: "object" } }, signals: { type: "array", items: { type: "string" } } }, ["timeframe", "note", "ideas"]),
    run: async ({ timeframe, ...body }, c) => {
      const now = (c.now ?? Date.now)();
      for (const i of Array.isArray(body.ideas) ? body.ideas : []) if (Array.isArray(i?.narratives)) await checkStories(c.env, c.fetch ?? fetch, i.narratives.map(String), String(i.coin ?? "").trim().toUpperCase());
      const read = await writeRead(c.kv, timeframe, body, "agent", now);
      const plans = await filePlans(c.kv, read, await settingsOf(c.kv, read.tf), { now, by: `${read.tf} reader`, key: c.caller.keyId });
      return { ...read, plans };
    },
  },
  {
    name: "desk_source_write",
    title: "Store a dated source report for the thesis documents",
    description:
      "Stores the latest Glassnode weekly on-chain report as a source block with its provenance: week, title, url (the https report page on research.glassnode.com or insights.glassnode.com), messageId (the email's id), emailAt and dataAsOf (ISO), read (full, condensed or teaser), stance (bullish, neutral or bearish), levels (each {label, price, hi?, kind}: support, resistance, cost basis, liquidity, range or invalidation), flows (each {label, value} as the report gives it) and a two or three line summary. Every number must come from the report. A new week asks the desk for an early HTF rewrite. Nothing here places an order.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj(
      {
        source: { type: "string", enum: ["glassnode"] },
        week: str("The report's own week, e.g. Week 49, 2026."),
        title: str("The report's title."),
        url: str("The report page it was read from."),
        messageId: str("The email's message id."),
        emailAt: str("When the email arrived, ISO."),
        dataAsOf: str("The time the report's data is as of, ISO."),
        read: { type: "string", enum: ["full", "condensed", "teaser"] },
        stance: { type: "string", enum: ["bullish", "neutral", "bearish"] },
        levels: { type: "array", items: { type: "object" } },
        flows: { type: "array", items: { type: "object" } },
        summary: str("Two or three lines on what the report says."),
      },
      ["source", "week", "title", "url", "emailAt", "dataAsOf", "read", "stance", "levels", "summary"],
    ),
    run: (a, c) => writeSource(c.kv, a as Record<string, unknown>, "agent", (c.now ?? Date.now)()),
  },
  {
    name: "signals_ack",
    title: "Ack radar signals",
    description:
      "Marks signals reviewed after one research pass over them. Idempotent: ids already reviewed are listed under `already`, ids not in the queue under `unknown`. Optional `verdicts`: one per acked id, take, watch or pass with the side, the kill level (the price where the idea is wrong; required for take and watch) and a target (required for a take to stand), checked against the live Hyperliquid mark (a long's kill below it, a short's above). Code records a take as a watch, listed under `downgraded` with the reason, when its `crowd` line is missing or does not match the crowd code reads, on a repeat within 24h or while the coin cools down. A take opens nothing: only a conjecture (conjecture_submit) or one of the owner's setups can. Any refused verdict refuses the whole ack (422, `errors` per id): nothing is acked or recorded. A verdict is written once per signal; a second one is listed under `verdicts.already`.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj(
      {
        ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: QUEUE_MAX },
        verdicts: {
          type: "object",
          description: "Signal id (one of ids) to its verdict.",
          additionalProperties: obj(
            {
              verdict: { type: "string", enum: [...VERDICTS] },
              side: { type: "string", enum: ["long", "short"], description: "The side the verdict is about (a pass too: the side passed on)." },
              kill: num("Invalidation price: below the live mark for a long, above it for a short. Required for take and watch."),
              target: num("Above the mark for a long, below it for a short."),
              p_target: num("Optional, 0.01 to 0.99: your guess that the target is touched before the kill within 72h. Recorded for the calibration report; it gates and sizes nothing."),
              timeframe: { type: "string", enum: [...TIMEFRAMES], description: "The chart the kill is drawn on: the desk measures the stop against its ATR. Left out: the 1h ATR." },
              consensus: obj({ side: { type: "string", enum: ["long", "short", "none"] }, evidence: str("One line: funding, long/short, OI build, narrative.") }, ["side", "evidence"]),
              against_consensus: { type: "boolean", description: "The verdict's side is against the consensus side." },
              crowd: obj({ stance: { type: "string", enum: [...STANCES] }, why: str("One line, 10 characters or more: why going with it, against it, or without one pays here.") }, ["stance", "why"]),
              reason: str(`One line, at most ${REASON_MAX} characters: the cause and why this verdict.`),
            },
            ["verdict", "side", "reason"],
          ),
        },
      },
      ["ids"],
    ),
    run: (a, c) => ackSignalIds(c.kv, a, (c.now ?? Date.now)(), { fetch: c.fetch, env: c.env }),
  },
  {
    name: "verdicts_list",
    title: "Graded verdicts",
    description: `The routine's verdicts (take, watch, pass) and the raw signals of the last \`days\` (default ${VERDICT_DAYS.default}, at most ${VERDICT_DAYS.max}). With \`graded\`: each graded at read time on Hyperliquid 1h candles at 4h, 24h and 72h (returns as fractions, signed by the side, absolute and vs BTC), a verdict's first touch of kill vs target within 72h, and a summary per verdict and per signal kind (n, UTC-day clusters, hit rate, mean, 95% interval null under 5 clusters). \`brief\` leaves out the lists.`,
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ days: { type: "integer", minimum: 1, maximum: VERDICT_DAYS.max }, graded: { type: "boolean" }, brief: { type: "boolean" } }),
    run: (a, c) => gradedVerdicts(c.kv, a, { now: c.now?.(), fetch: c.fetch, candles: c.candles }),
  },
  {
    name: "calibration",
    title: "Calibration of p_target",
    description: `How well the routine's \`p_target\` matched what happened (docs/timing-spec.md section 4), over the last ${CAL_WINDOWS.join(" and ")} days. Each take or watch verdict with a p_target is graded on Hyperliquid 1h candles: outcome 1 when the target was touched before the kill within 72h, 0 when the kill was, left out while open or when neither was touched (\`excluded\` counts them). Groups per setup (signal kind), side, setup and side, coin group (majors, alts), against_consensus true vs false and forced vs none: n, UTC-day clusters, Brier, base rate, Brier of the base rate (the no-skill reference), skill and reliability in ${CAL_BUCKETS} buckets (mean predicted vs realized hit rate). Under ${CAL_MIN_CLUSTERS} day clusters a group is \`insufficient\`. A report only: nothing on the desk reads it.`,
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: (_a, c) => readCalibration(c.kv, { now: c.now?.(), fetch: c.fetch, candles: c.candles, setupGrades: c.setupGrades }),
  },
  {
    name: "macro_read",
    title: "Macro block",
    description:
      "The keyless macro block as code-computed numbers, so the routine does not web-search them: Fed policy and funding rates, the Treasury curve, Fed net liquidity, the dollar, HY spreads and VIX/MOVE, stablecoin supply, ECB/BoJ/M2, the last CPI and NFP, the next FOMC/CPI/NFP and Polymarket's FOMC odds. Every value carries its as-of date; changes and z-scores run over each series' own history. `lines` is the text, `tells` the risk-off count (on of those with inputs), `gate` the macro gate (seven conditions plus ETF and stablecoin confirmations, open count, phase 1-4 and weekly reads; it times the build-up and the dry-powder deployment and never decides whether the prop accounts trade now), `gaps` the sources that failed (a dead source is missing, never an error). Cached in-process for 30 minutes (`cachedAt` set when served from it); `fresh` refetches.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ fresh: { type: "boolean", description: "Skip the 30-minute cache." } }),
    run: (a, c) => getMacro(c.fetch ?? fetch, new Date(c.now?.() ?? Date.now()), a.fresh === true || a.fresh === "1" || a.fresh === "true"),
  },
  {
    name: "forced_flow",
    title: "Trapped-side map",
    description:
      "Who is trapped and what forces them out, per coin, as the watch last measured it (src/watch/forced.ts, docs/timing-spec.md): `trappedSide` (long, short or none) and `crowding` 0-1 from funding, its 7-day percentile, the flow regime, the Binance account ratio and OI built with price; `pressure`, nearest first: liq_cluster (estimated liquidations), stop_pool (equal highs/lows, prior day/week, range edges, round numbers), funding_cost (the side paying to hold), oi_build_at_level, expiry and unlock, each with the side forced out, the level, distance in 1h ATR and size when known; `breaking` with one `evidence` line per fact (a one-sided flush with OI falling and price no longer extending, funding flipped or reset from an extreme, a stop pool swept and closed back inside, a level lost or reclaimed on above-median volume) inside `window`. A source that did not answer gives no item. It informs and never fires or gates anything by itself. `coin` for one coin; all coins without it.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ coin: str("Coin symbol, e.g. BTC. Leave out for every coin.") }),
    run: (a, c) => forcedRead(c.kv, a),
  },
  {
    name: "sectors_read",
    title: "Sector rotation",
    description:
      "Each sector basket of radar/sectors.json read as one composite against BTC, computed by code from the watch's hourly rows (src/watch/sectors.ts, docs/radar-watch.md): `htf` (7d and 30d price change, relative to BTC in percentage points, OI change at constant price, OI-weighted funding and its 30-day z), `stage` (unknown under 7 days of rows, then quiet, emerging, expanding, crowded or fading by fixed rules) and `committed` (the stage after two runs' confirmation, with when it started), `ltf` (1h/6h/24h price and OI z and the quadrant: long_build, short_build, short_cover, long_unwind), `alignment` of the strongest LTF flow with the 7d move, `covered` and `missing` coins. A fading or crowded stage is as much a read as an emerging one; it never names a side by itself. A confirmed stage change is queued as a low sector_stage signal. `asOf` is the latest run; `stale` when it is over 3h old.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: async (_a, c) => (c.sectors ? c.sectors() : { asOf: null, stale: true, sectors: [], note: "the sector rows are kept on the server that runs the watch" }),
  },
  {
    name: "levels_read",
    title: "Chart levels",
    description:
      "The price levels the live desk chart draws for one coin (src/desk/levels.ts, GET /api/levels), each with its source (`tag` and a `src` reading): the live setups' entry, stop and take-profits (`kind` entry, stop, tp) from the setups inbox (logged, armed, held, open) and the desk's setups log (ready or dry, not lapsed), grouped under `setups`; liquidation clusters (`kind` liq) from the measured map in stops:latest when it has the coin, else the watch's estimate, tagged estimated; and the stop map's clusters of resting reduce-only stops (`kind` stops), with coverage. Read only; nothing here is a signal.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ coin: str("Coin symbol, e.g. BTC."), window: str("How long a setups-log entry with no expiry stays listed, a timeframe (default 1d).") }, ["coin"]),
    run: (a, c) => readLevels(c.kv, a, c.now?.()),
  },
  {
    name: "options_read",
    title: "Options and dealer gamma",
    description:
      "Deribit's options board for one chart, only the expiries inside that chart's reach (1h: 2 days, 4h: 10 days, 1d: 45 days, 1w: all), per coin (docs/options.md): open interest, put/call, `gamma_usd_per_1pct` (what a 1% move makes every delta hedger trade) and the `strikes` that hold most of it, which assume nothing; `dealers_assumed` net gamma and the price where it changes sign, which rest on `assumes.dealers`, with `trades_say` whether the last trades fit it; `flow` what takers bought and sold and how that changed dealers' gamma; `biggest` expiry's max pain, walls, ATM IV and 25-delta skew. `gaps` is what could not be read. Shared for 5 minutes. Deribit only. Evidence to weigh; it never fires or gates anything.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ timeframe: str("The chart: 15m, 1h, 4h, 1d or 1w."), coin: str("One coin, e.g. BTC. Left out: every coin listed.") }, ["timeframe"]),
    run: async (a, c) => {
      if (!isChart(a.timeframe)) throw new InputError("timeframe must be 15m, 1h, 4h, 1d or 1w");
      return chartOptions(await optionsBoard(c.fetch ?? fetch, (c.now ?? Date.now)()), a.timeframe, a.coin ? [String(a.coin).trim().toUpperCase()] : undefined);
    },
  },
  {
    name: "tape_read",
    title: "Perps Tape",
    description:
      "The Perps Tape read for BTC and ETH as code-computed numbers (src/tape/, docs/perps-tape.md), from OKX, Binance and Bybit (through perps-relay in Frankfurt), Deribit and Coinbase. Per coin: `tf` price change against combined OI change over 4h (low timeframe), 1D and 1W (high), each read at its own thresholds (4h 0.3% price / 0.5% OI, 1D 0.5% / 1%, 1W 1.5% / 3%) into Longs adding, Shorts adding, Longs unwinding, Shorts covering, a move on flat OI, OI building or falling, or Quiet range, with the nearest estimated liquidation cluster on each side (`liq`: new OI split long/short by the taker buy share, a leverage mix 10-100x, ±3/6/15% of price; an estimate beside the watch's own map, not a measurement); `setup` OKX OI's percentile of its last 30 days and `fade` at the 80th or over (fade conditions only); `funding` funding weighted by each venue's OI and the venues' OI summed; `options` max pain, put and call walls, put/call, 25-delta skew (put IV minus call IV, vol points) and ATM IV for the largest expiry within 10 days (Deribit, else OKX without skew or IV; options_read has gamma and every expiry), `dvol` and its 24h change; `cbPremiumPct` Coinbase spot over OKX spot. `movers`: the liquid OKX alt perps ($50M+ a day) that moved most in 24h, with OI. `lines` is the text, `gaps` what could not be read. Cached in process: the coins every 15m (TAPE_EVERY), movers every 1h (TAPE_MOVERS_EVERY); `fresh` reads again. Evidence to weigh; it never fires or gates anything.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ fresh: { type: "boolean", description: "Skip the cache." } }),
    run: (a, c) => tapeSnapshot({ fetch: c.fetch ?? fetch, now: c.now?.() ?? Date.now(), env: c.env, fresh: a.fresh === true || a.fresh === "1" || a.fresh === "true" }),
  },
  {
    name: "windows_read",
    title: "Volatility windows",
    description:
      "Which volatility window the market is in now and what comes next, computed by code (src/intel/windows.ts; docs/sessions.md has the measured effect). Session windows: the opens and closes of Tokyo, Hong Kong, Shanghai, Frankfurt, London, NYSE and CME's weekly open and close, 15m before to 60m after each edge, in UTC with each region's daylight saving. Events: FOMC, CPI, NFP and radar/events.json (ECB, BoJ, PCE, earnings) with a heightened window per impact and, for high impact, a manual-entry blackout from 30m before to 15m after. Outliers: the watch's move_2sigma, liq_burst and oi_drop signals of the last hour. `state` is event, outlier, session or quiet; `active` the open windows; `next` the next edges and releases; `blackout` set inside a high-impact release's T-30m..T+15m window, for information (only an account whose policy sets eventBlackout refuses new tickets in it); `lines` the text.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: async (_a, c) => {
      const now = c.now?.() ?? Date.now();
      const [{ events, note }, signals] = await Promise.all([loadEvents(c.env, c.fetch ?? fetch), readQueue(c.kv).then((q) => q.queue.items.filter((x) => isOutlierKind(x.kind)), () => [])]);
      return { ...windowsNow(now, { events, signals }), calendar: note };
    },
  },
  {
    name: "lines_list",
    title: "List price lines",
    description: "The price lines he drew that still stand: {id, coin, px, when, tf, label, setAt, validUntil}. The watch alerts (a high `line_close`) each time a bar of that timeframe closes beyond one.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: async (_a, c) => ({ lines: await readLines(c.kv, c.now?.() ?? Date.now()) }),
  },
  {
    name: "line_add",
    title: "Add a price line",
    description: "Alert him when a coin closes above or below a price he gives. Use only a price he gave, never one of your own. The same line again renews it. An alert, never an order. It needs a coin the watch follows.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj(
      {
        coin: str("The coin, e.g. BTC."),
        price: num("The price of the line."),
        when: { type: "string", enum: [...LINE_WHEN], description: "Which side a close must be on to alert." },
        timeframe: { type: "string", enum: [...LINE_TFS], description: "The bar whose close counts." },
        label: str("What the line is, in his words, up to 120 characters."),
        expires_in_days: num(`Days until it ends, at most ${LINE_DAYS_MAX}. Left out: ${LINE_DAYS}.`),
      },
      ["coin", "price", "when", "timeframe"],
    ),
    run: async (a, c) => ({ line: await addLine(c.kv, a, await loadAssets(c.env, c.fetch ?? fetch), c.now?.() ?? Date.now()) }),
    statusOf: () => 201,
  },
  {
    name: "line_remove",
    title: "Remove a price line",
    description: "Take one of his price lines off, by its id (lines_list).",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ id: str("The line id.") }, ["id"]),
    run: async (a, c) => {
      const line = await removeLine(c.kv, String(a.id ?? ""), c.now?.() ?? Date.now());
      if (!line) throw new NotFound(`no line ${String(a.id ?? "")}`);
      return { removed: line };
    },
  },
  {
    name: "goals_list",
    title: "List goals",
    description:
      "His goals in Tradespace: each a live tree of nodes on three horizons (long, mid, short): objectives, milestones, theses and actions, each with a review cycle, machine checks and the options still open. Returns id, title, status and when each last changed. They hold no orders or price levels: those are setups (setups_inbox).",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({}),
    run: async (_a, c) => {
      return { goals: await goalService(c.kv, c.now ?? Date.now).list() };
    },
  },
  {
    name: "goal_read",
    title: "Read a goal",
    description:
      "One goal: its statement, every node (id, parent, kind, horizon, title, body, cadence, status, due, thesis_ref, checks with their live state, value and time, options with the chosen one, last review; on a plan, `step`: what it does and what it did), `plan` when it is one that the desk carries out (docs/plans.md), `due` (node ids whose review cycle came round), `nextReview`, the revision log (who changed what and why) and the tail of his conversation with the goal on the page. `retired` on a node is an old order kept as history, never a source for a trade. Check states are written by code: tape checks every 15 minutes by the watch, gate checks daily against the macro gate. A check going true/false queues a `goal_check` desk event; due nodes queue a daily `goal_review`.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ id: str("The goal id (goals_list).") }, ["id"]),
    run: async (a, c) => {
      const g = goalService(c.kv, c.now ?? Date.now);
      const id = String(a.id ?? "");
      return { goal: await g.view(id), chat: (await g.chat(id)).slice(-20) };
    },
  },
  {
    name: "goal_create",
    title: "Create a goal",
    description: "A new, empty goal: {title, statement}. Decompose it next with goal_revise (add_node ops), from what he said.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ title: str("Short name for the goal."), statement: str("The goal in his words: what, by when, with what.") }, ["title"]),
    run: (a, c) => goalService(c.kv, c.now ?? Date.now).create({ title: a.title, statement: a.statement ?? "" }, "agent"),
    statusOf: () => 201,
  },
  {
    name: "goal_revise",
    title: "Revise a goal",
    description: `Change a goal's tree from what you and he settled: {id, reason, ops}, applied in order, all or none, logged as one revision by "agent". Ops: update_goal {title?, statement?, status?}; add_node {ref?, parent?, kind: ${WRITE_KINDS.join("|")}, horizon: ${HORIZONS.join("|")}, title, body?, cadence?: ${CADENCES.join("|")}, due?: YYYY-MM-DD, thesis_ref?: "asset:BTC"|"theme:<slug>", checks?: [{text, check}], options?: [text]} (a ref names the node for later ops in the same call); update_node {node, any of parent, kind, horizon, title, body, cadence, status: ${NODE_STATUSES.join("|")}, due, thesis_ref}; remove_node {node}; add_check {node, text, check}; remove_check {node, check}; set_options {node, options}; choose_option {node, option} (only on his word); review {node, note?} (stamps a review; use it after reviewing a node from a goal_review event). A check is the thesis ledger's (see thesis_revise) or a gate check: ${GATE_CHECK_KINDS.join(", ")} ({op, count 0-7} | {key, state: open|closed} | {phase 1-4}); TRUE when its text holds. Orders and price checks are refused: a trade with levels is a setup (setup_submit). Never invent facts. On a goal with \`plan\` (docs/plans.md), action nodes also take {step: {do, wait_days?}, before?: step id}, and there is update_plan {until?, on_end?, state?, narratives?: [slug]}. Without the person you can't raise its risk, take out what ends it, move its last day later, go on after a pause or choose an option: put those in set_options. ${PLAN_SHAPE}`,
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj(
      {
        id: str("The goal id."),
        reason: str("Why, in one line."),
        ops: { type: "array", items: { type: "object", properties: { op: { type: "string", enum: [...OP_NAMES] } }, required: ["op"] }, description: "The ops, as described." },
      },
      ["id", "reason", "ops"],
    ),
    run: async (a, c) => {
      await planStories(a, c);
      return goalService(c.kv, c.now ?? Date.now).revise(String(a.id ?? ""), { reason: a.reason, ops: a.ops }, "agent", { alone: true });
    },
  },
  {
    name: "plan_write",
    title: "Write a plan that runs for weeks",
    description: `One plan for one coin and side, from what the person said, that the desk watches and carries out step by step for days, weeks or months (docs/plans.md). Paper account only: it starts at once. A coin may have any number of plans at a time, on any charts and either side; the account holds one trade a coin, so a step that opens waits while another plan has the coin. ${PLAN_SHAPE} The person's own words are kept with it. Answers with the plan in words, and \`if_it_ran_now\`: whether the desk's checks would take its opening step today. If they wouldn't, tell the person and say what would. Read it later with goal_read, change it with plan_revise.`,
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj(
      {
        account: str("paper: the only account a plan runs on."),
        said: str("What the person asked for, word for word."),
        title: str("Short name."),
        coin: str("e.g. BTC"),
        side: SIDE,
        timeframe: { type: "string", enum: [...TIMEFRAMES], description: "The chart it is read on. ATRs are this chart's." },
        until: str("The last day it may run, YYYY-MM-DD."),
        on_end: { type: "string", enum: ["keep", "close"], description: "What happens to an open trade when the plan ends. keep (default): it stays with its stop. close only when they asked for it." },
        review: { type: "string", enum: CADENCES.filter((c) => c !== "tick"), description: "How often it is reviewed. Default weekly." },
        why: str("The thesis in a few sentences."),
        thesis_ref: str("asset:<COIN> or theme:<slug>, when it rests on an open thesis in the ledger. The plan ends if that one breaks."),
        narratives: { type: "array", items: { type: "string" }, description: "Slugs of the open narratives on this coin it comes from (setups_board lists them). They say why it exists: they never open, change or end it." },
        ends: { type: "array", items: { type: "object" }, description: "What would prove it wrong: [{text, check}], at least one. Any that holds ends the plan." },
        steps: { type: "array", items: { type: "object" }, description: "In order: [{title, why?, do, wait_days?, waits?: [{text, check}]}]." },
      },
      ["account", "said", "title", "coin", "side", "timeframe", "until", "why", "ends", "steps"],
    ),
    run: async (a, c) => {
      if (!isPaperName(a.account)) throw new Refused("Plans run on the paper account only for now.");
      const { account: _a, ...plan } = a;
      return startPlan(trade(c), plan, "agent");
    },
    statusOf: () => 201,
  },
  {
    name: "plan_revise",
    title: "Change a running plan",
    description: `Change a plan because the person asked: {id, reason, ops}, all or none, logged. The ops are goal_revise's. A step is an action node: add_node {kind: "action", horizon: "short", parent, title, step: {do, wait_days?}, checks: its waits, before?: step id}, update_node {node, step}, update_node {node, status: "dropped"} to skip one, add_check, remove_check. update_plan {until?, on_end?, state?: running (go on)|paused|ended}. A step that has run can't be changed. ${PLAN_SHAPE}`,
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj(
      { id: str("The plan's goal id."), reason: str("Why, in one line."), ops: { type: "array", items: { type: "object", properties: { op: { type: "string", enum: [...OP_NAMES] } }, required: ["op"] }, description: "The ops, as described." } },
      ["id", "reason", "ops"],
    ),
    run: async (a, c) => {
      const g = goalService(c.kv, c.now ?? Date.now);
      if (!(await g.read(String(a.id ?? ""))).plan) throw new InputError("id: that goal is not a plan");
      await planStories(a, c);
      const r = await g.revise(String(a.id), { reason: a.reason, ops: a.ops }, "agent");
      return { status: "changed", paper: true, changes: r.changes, ...planWords(r.goal), if_it_ran_now: await tryNow(c.kv, paperCtx(trade(c)), r.goal) };
    },
  },
  {
    name: "journal_add_entry",
    title: "Add a journal entry",
    description:
      "Write a lesson, market note, trade review or thesis into the trading journal. The raw notes are kept and an edit pass writes a clean body in the author's voice. Existing entries are searched first: if a near-duplicate exists the call returns it (status \"duplicate\") instead of saving, and you call again with on_duplicate \"append\", \"merge\" or \"create\" and duplicate_of set to its id.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj(
      {
        ...ENTRY_FIELDS,
        source: str('"agent:<name>" or "human". Defaults to agent:<the key\'s name>.'),
        on_duplicate: { type: "string", enum: ["ask", "append", "merge", "create"], description: "What to do with a near-duplicate. Default ask." },
        duplicate_of: str("The entry to append to or merge into (from a duplicate answer)."),
      },
      ["kind", "raw"],
    ),
    run: (a, c) => c.journal.add(parseAddInput(a, `agent:${c.caller.name}`)),
  },
  {
    name: "journal_update_entry",
    title: "Update a journal entry",
    description: "Change an entry's fields. A new `raw` goes through the edit pass again and replaces the body (unless edit is false); a `body` sent alone replaces the edited text as written. Use status \"published\" to publish a draft.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ id: str("Entry id (je_...)."), ...ENTRY_FIELDS, body: str("Markdown body, written by hand.") }, ["id"]),
    run: (a, c) => {
      const { id, ...rest } = a;
      if (typeof id !== "string" || !id) throw new InputError("id: the entry to update");
      return c.journal.update(id, rest);
    },
  },
  {
    name: "journal_search",
    title: "Search the journal",
    description: "Find entries by words, tags, assets, kind and status. Every tag and asset given must match. Newest first when there is no query.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({
      q: str("Words to look for in the title, body and raw notes."),
      tags: strs("All of these tags."),
      assets: strs("All of these assets."),
      kind: { type: "string", enum: [...KINDS] },
      status: { type: "string", enum: ["draft", "published"] },
      source: str("agent:<name> or human"),
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20." },
    }),
    run: (a, c) => c.journal.search(parseSearch(a)),
  },
  {
    name: "journal_get_entry",
    title: "Read a journal entry",
    description: "One entry by id, with its raw notes.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: obj({ id: str("Entry id (je_...).") }, ["id"]),
    run: async (a, c) => {
      const e = await c.journal.get(String(a.id ?? ""));
      if (!e) throw new NotFound(`no entry ${String(a.id)}`);
      return e;
    },
  },
  {
    name: "journal_link_trade",
    title: "Link trades to an entry",
    description: "Attach Propr or Breakout trade or order ids to an entry.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ id: str("Entry id (je_...)."), trade_ids: strs("Trade or order ids to link.") }, ["id", "trade_ids"]),
    run: (a, c) => c.journal.linkTrades(String(a.id ?? ""), a.trade_ids),
  },
  {
    name: "propr_account",
    title: "Propr account",
    description: "Balance, equity, room to the daily-loss and max-drawdown limits, open risk, and the server's trading guards (risk cap, leverage cap, session end, kill switch), for one Propr account or every active one: with `account` it is that account; without it, `accounts` lists each active account (one failing read shows as an error entry and does not hide the others), and with exactly one active account the fields are also at the top level.",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ ...ACCOUNT }),
    run: (a, c) => onNamedAccount(trade(c), a, (t, x) => proprAccount(t, x.account as never)),
  },
  {
    name: "propr_positions",
    title: "Propr positions",
    description: "Open positions with their stops and targets, for one Propr account (`account`) or every active one (`accounts`; with exactly one active account the fields are also at the top level).",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ ...ACCOUNT }),
    run: (a, c) => onNamedAccount(trade(c), a, (t, x) => proprPositions(t, x.account as never)),
  },
  {
    name: "propr_orders",
    title: "Propr orders",
    description: "Open orders, optionally for one symbol, for one Propr account (`account`) or every active one (`accounts`; with exactly one active account the fields are also at the top level). `agent` marks orders placed through this API.",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ symbol: str("e.g. BTC"), ...ACCOUNT }),
    run: (a, c) => onNamedAccount(trade(c), a, (t, x) => proprOrders(t, typeof x.symbol === "string" ? x.symbol : null, x.account as never)),
  },
  {
    name: "propr_place_ladder",
    title: "Place a limit ladder on Propr",
    description:
      "Scale into a zone with N limit orders (plain GTC limits, or post-only with `post_only`: a rung more than 0.05% through the current price is refused, and with post_only any rung through it) spread evenly from range_high to range_low, each with its own reduce-only stop and optional targets. The ladder fans out to EVERY active account (or only the desk accounts you name in `accounts`): each account is sized on its own figures, firm rules and room, so a bigger account gets a bigger ladder and the same idea reaches both. total_risk_usd or risk_pct is a CAP PER ACCOUNT, never a total split between them: each account risks at most that, and less when its own limits bind. The answer has the top-level view of the first accepted account and `accounts`, one entry per account with its sizing, checks, status and order ids. Dry run by default (a preview): exact orders, size, risk in USD and R:R per account, nothing logged, queued or sent. dry_run false runs each account in the mode the owner stored for it (dry, approve or auto; only the owner can set auto or approve a trade). The server refuses an account for: a missing stop or one inside the range, risk over its caps, leverage over its caps, rungs that would cross the current price, new risk near the daily-loss or drawdown limit, a second trade on the same coin, entries after the session end, and anything while trading is switched off. A live ladder that placed orders writes a trade_review draft to the journal with your reason, one per account. An account in approve mode does not send: the answer is 202 {status: \"proposed\", proposalId, expiresAt} for it, and the owner's approval runs every check again at the live price before anything is sent; it lapses after 4 hours. Unfilled entries stay resting until cancelled (propr_cancel).",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj(
      {
        symbol: str("Hyperliquid perp, e.g. BTC"),
        side: { type: "string", enum: ["long", "short"] },
        range_low: num("Low edge of the entry zone."),
        range_high: num("High edge of the entry zone."),
        orders: { type: "integer", minimum: 1, maximum: 20, description: "How many limit orders across the zone." },
        skew: num("How much bigger the order at range_low is than the one at range_high, 0.1 to 10 (1, the default, is even; 3 puts three times the weight at the low end; 0.33 the reverse)."),
        total_risk_usd: num("Most each account may lose at the stop if every order fills, in USD (a cap per account). Give this or risk_pct."),
        risk_pct: num("Most each account may lose at the stop if every order fills, % of its equity (a cap per account). Give this or total_risk_usd."),
        stop: num("Stop loss: under range_low for a long, over range_high for a short. Required."),
        timeframe: { type: "string", enum: [...TIMEFRAMES], description: "The chart the ladder is read and its stop drawn on: the stop must clear that chart's ATR. Left out: the 1h ATR, and the answer says so." },
        targets: { type: "array", items: { type: "number" }, maxItems: 4, description: "Take-profit prices; each rung's size is split across them." },
        leverage: num("Most leverage the ladder may use if every order fills (and the setting on Propr)."),
        post_only: { type: "boolean", description: "The orders may only rest: refused past the current price, and by the venue if it would fill at once. Default false." },
        request_id: REQUEST_ID,
        accounts: ACCOUNTS,
        dry_run: { type: "boolean", description: "Default true: a preview, nothing sent. False runs each account's stored mode." },
        stop_at_cluster: { type: "object", properties: { at: num("A price inside that cluster."), why: str("Why the stop belongs there: one line, 10 to 300 characters.") }, required: ["at", "why"], additionalProperties: false, description: "Only when the stop sits at a liquidation or stop cluster on purpose (the preview names it). Without it an account on auto refuses the ladder." },
        reason: str("The thesis: why this zone, why now. Required; it goes into the journal's trade review."),
      },
      ["symbol", "side", "range_low", "range_high", "orders", "stop", "leverage", "reason"],
    ),
    once: true,
    run: (a, c) => onNamedAccount(trade(c), a, proprLadder),
    statusOf: (out) => ((out as { status?: unknown }).status === "proposed" ? 202 : 200),
  },
  {
    name: "propr_place_order",
    title: "Place one market or limit order on Propr",
    description:
      "One entry, market or limit, with its own reduce-only stop and optional targets. Everything else is propr_place_ladder's: it goes to EVERY active account (or only those in `accounts`), total_risk_usd or risk_pct is a cap per account and the engine sizes under it, and each account's checks and mode decide what happens. A limit is a plain GTC order, or post-only with `post_only`; one more than 0.05% through the current price is refused, and with post_only any price through it. A market order is sized at the mid and fills at the book. Dry run by default (a preview, nothing sent). dry_run false runs each account's stored mode: dry (evaluated, not sent), approve (status `proposed`, HTTP 202, it waits for the owner) or auto (sent). Try it on accounts [\"paper\"] first.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj(
      {
        symbol: str("Hyperliquid perp, e.g. BTC"),
        side: { type: "string", enum: ["long", "short"] },
        type: { type: "string", enum: ["market", "limit"] },
        price: num("The limit price. Required for a limit, refused for a market order."),
        total_risk_usd: num("Most each account may lose at the stop, in USD (a cap per account). Give this or risk_pct."),
        risk_pct: num("Most each account may lose at the stop, % of its equity (a cap per account). Give this or total_risk_usd."),
        stop: num("Stop loss. Required."),
        timeframe: { type: "string", enum: [...TIMEFRAMES], description: "The chart the stop is drawn on: it must clear that chart's ATR. Left out: the 1h ATR." },
        targets: { type: "array", items: { type: "number" }, maxItems: 4, description: "Take-profit prices; the size is split across them." },
        max_quantity: num("Most coins to buy or sell, on each account. It only lowers the size the risk gives."),
        leverage: num("Most leverage the order may use (and the setting on Propr)."),
        post_only: { type: "boolean", description: "The limit may only rest: refused past the current price, and by the venue if it would fill at once. Default false." },
        request_id: REQUEST_ID,
        accounts: ACCOUNTS,
        dry_run: { type: "boolean", description: "Default true: a preview, nothing sent. False runs each account's stored mode." },
        stop_at_cluster: { type: "object", properties: { at: num("A price inside that cluster."), why: str("Why the stop belongs there: one line, 10 to 300 characters.") }, required: ["at", "why"], additionalProperties: false, description: "Only when the stop sits at a liquidation or stop cluster on purpose (the preview names it)." },
        reason: str("The thesis: why here, why now. Required; it goes into the journal's trade review."),
      },
      ["symbol", "side", "type", "stop", "leverage", "reason"],
    ),
    once: true,
    run: (a, c) => onNamedAccount(trade(c), a, proprOrder),
    statusOf: (out) => ((out as { status?: unknown }).status === "proposed" ? 202 : 200),
  },
  {
    name: "propr_place_algo",
    title: "Work an order over time on Propr",
    description:
      "Start an order the server works for you. type: twap (equal market clips over `minutes`), chase_twap (each clip rests post-only at the touch, what is missed is swept at market, so it ends on time), vwap (the same, paced by the coin's usual volume by time of day; 3h or more), pov (`rate` % of the volume that trades; no final sweep), chase (the whole size rests post-only one tick ahead of the touch and follows the market, never past `limit`), iceberg (one of `clips` shows at `limit` at a time), swarm (`clips` small immediate orders, a few per step, none retried). market, limit, twap and chase_twap can wait for a trigger_price, above or below the price now. " +
      "An entry goes to EVERY active account (or `accounts`), sized under total_risk_usd or risk_pct with a required stop, and the WHOLE size passes every check before the first clip; each clip is checked again and carries its own stop. Each account's mode decides: dry (evaluated only), approve (one proposal for the whole algo, HTTP 202) or auto (started: algo_id in `accounts`). reduce_only true works out of an open position instead (one `account`, percent or quantity, no stop or risk) and never flips it. Follow with propr_algos; pause, resume or cancel with propr_algo_action. Dry run by default. Try it on accounts [\"paper\"] first: paper runs at live prices.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj(
      {
        symbol: str("Hyperliquid perp, e.g. BTC"),
        side: { type: "string", enum: ["long", "short"], description: "The side to open. With reduce_only: the position's side, needed only if both are open." },
        type: { type: "string", enum: [...ALGO_TYPES] },
        minutes: num("How long it runs, 5 to 1440. Required for twap and chase_twap; vwap 180 to 1440 (default 720); for the others, when it gives up (default 1440)."),
        limit: num("The worst price any order may trade at. Required for limit and iceberg. Past it the algo waits (a chase ends)."),
        randomize: { type: "boolean", description: "Vary clip size and timing by up to 20%. Default false." },
        rate: num("pov: % of the market's volume, 1 to 30. Default 5."),
        clips: { type: "integer", minimum: 2, maximum: 200, description: "iceberg (10 to 200) and swarm (2 to 200): how many parts. A part under the minimum order is raised to it." },
        aggression: { type: "integer", minimum: 1, maximum: 5, description: "swarm: 1, 2, 5, 10 or 20 clips a step. Default 3." },
        trigger_price: num("Start only once the price gets here."),
        trigger_when: { type: "string", enum: ["above", "below"], description: "With trigger_price: which way the price has to go. Refused when it is already there. Left out: whichever side the price isn't on now." },
        total_risk_usd: num("Entry: most each account may lose at the stop, in USD. Give this or risk_pct."),
        risk_pct: num("Entry: most each account may lose at the stop, % of its equity. Give this or total_risk_usd."),
        stop: num("Entry: stop loss. Required."),
        timeframe: { type: "string", enum: [...TIMEFRAMES], description: "Entry: the chart the stop is drawn on. Left out: the 1h ATR." },
        targets: { type: "array", items: { type: "number" }, maxItems: 4, description: "Entry: take-profit prices, placed for what filled when the algo ends." },
        leverage: num("Entry: most leverage it may use."),
        max_quantity: num("Entry: most coins to buy or sell, on each account. It only lowers the size the risk gives."),
        accounts: ACCOUNTS,
        stop_at_cluster: CLUSTER,
        reason: str("Entry: the thesis. Required."),
        reduce_only: { type: "boolean", description: "Work out of an open position instead of into one." },
        ...ACCOUNT,
        percent: num("reduce_only: how much of the position, %. Default 100."),
        quantity: num("reduce_only: how much of the position, in coins."),
        request_id: REQUEST_ID,
        dry_run: { type: "boolean", description: "Default true: a preview, nothing started. False runs each account's stored mode." },
      },
      ["symbol", "type"],
    ),
    once: true,
    rate: (a) => (a.reduce_only === true ? "exit" : "order"),
    run: (a, c) => onNamedAccount(trade(c), a, placeAlgo),
    statusOf: (out) => ((out as { status?: unknown }).status === "proposed" ? 202 : 200),
  },
  {
    name: "propr_read_order",
    title: "Turn an order in words into its tool call",
    description:
      "Give the person's words as they said them in `text` (\"twap into 1 BTC over 2 hours, stop 2% below, target 2R\", \"set my stop under the biggest liquidation cluster\", \"if top traders turn net short ETH, close half my long\"). Reads them, works out prices and size from the market and the account now, and sends nothing. status ready: `words` (what it comes to), `assumptions` (what was not said), `notes`, `call` (the tool and arguments that do it) and `preview` (that call's dry run). Show words, assumptions, notes and `cut` to the person, and once they agree send `call` yourself with dry_run false and a request_id (propr_standing_add takes neither, and the same instruction twice is one); every check, limit and mode of that tool holds. needs: a stop, a target or a size is missing: ask them, never pick one. refused: it was understood and the checks say no, `problem` says why. unclear: `unread` has the words nobody could place; nothing is guessed. A size asked for is a most: `gets` is what the account gets, and `cut` says why when that is less.",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ text: str("The order, in the person's own words."), ...ACCOUNT, stop: num("The stop, when the words have none and the person gave it since."), target: num("Entry: the target, likewise."), risk_usd: num("Entry: most to lose at the stop, in USD, when the words don't say. Not with risk_pct."), risk_pct: num("Entry: the same, % of the account's equity. A key with a risk limit needs this one."), reason: str("Entry: the thesis, for the journal. Left out: the words themselves.") }, ["text"]),
    run: (a, c) => readOrder(trade(c), a),
  },
  {
    name: "propr_standing_add",
    title: "Leave an instruction that waits",
    description:
      "\"If X, then close or move the exits\": use the `call` propr_read_order gives. It gets out of one open position or moves its exits, once, when the condition becomes true (looked at about every 5 minutes on the watch's own data: price, funding, open interest, liquidations, a % move, Binance's top traders). On the paper account it then acts; on a real account it sends nothing: the owner is told, and on an account in auto a proposal waits for them. Ends after `days` (default 7, up to 30), or unused if the condition is already true at the first look. A new trade can't wait this way: give that a trigger price.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ text: str("The person's own words, kept with it."), read_as: str("The same in propr_read_order's plain form, when it can't read the person's own words."), symbol: str("The position's coin, e.g. ETH"), ...ACCOUNT, days: num("How long it waits, up to 30. Default 7.") }, ["text", "symbol"]),
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, addStanding),
  },
  {
    name: "propr_standing_list",
    title: "Read the waiting instructions",
    description: "The instructions that wait, with what each waits for, what the last look saw and when it ends, and the last 20 that ended with how. The paper account's are listed with account \"paper\".",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ ...ACCOUNT }),
    run: (a, c) => onNamedAccount(trade(c), a, listStanding),
  },
  {
    name: "propr_standing_remove",
    title: "Take a waiting instruction off",
    description: "Remove one waiting instruction by its id. The position and its exits stay as they are. One on paper needs account \"paper\".",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ id: str("si_..."), ...ACCOUNT }, ["id"]),
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, removeStanding),
  },
  {
    name: "propr_algos",
    title: "Follow the algos",
    description: "The algos running, with what filled, the average price, the resting clip and why one is waiting, and the last 20 that ended with how. `id` for one. The paper account's are listed with account \"paper\".",
    scope: "trade:read",
    readOnly: true,
    inputSchema: obj({ id: str("al_..."), symbol: str("e.g. BTC"), ...ACCOUNT }),
    run: (a, c) => onNamedAccount(trade(c), a, listAlgos),
  },
  {
    name: "propr_algo_action",
    title: "Pause, resume or cancel an algo",
    description: "Pause (its resting clip is taken off and its clock stops), resume, or cancel one algo. What it filled stays, with its stop; a cancel also places its targets. Works on real and paper algos alike.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ id: str("al_..."), action: { type: "string", enum: ["pause", "resume", "cancel"] } }, ["id", "action"]),
    rate: (a) => (a.action === "resume" ? "order" : "exit"),
    run: (a, c) => steerAlgo(trade(c), a),
  },
  {
    name: "propr_set_exits",
    title: "Set or move a position's stop and take profit",
    description: "Place stop and/or take_profit on an open position, at Propr, as reduce-only market triggers. For the whole position (the default) they replace what is there; with percent or quantity they are added for that part. The new order is placed before an old one is cancelled, and a stop is refused when the position could lose more at it than at the stops there now. To exit at a price by limit, TWAP or chase, use propr_place_algo with reduce_only and trigger_price. Dry run by default; live only on an account in auto mode.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ symbol: str("e.g. BTC"), ...ACCOUNT, side: SIDE, stop: num("The new stop price."), take_profit: num("The new take-profit price."), percent: num("How much of the position, %. Default 100."), quantity: num("How much of the position, in coins."), request_id: REQUEST_ID, dry_run: DRY }, ["symbol"]),
    once: true,
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, setExits),
  },
  {
    name: "propr_trailing_stop",
    title: "Trail a stop behind the price",
    description: "Close the whole position once the price turns back by trail_percent or trail_usd from its best since now. It only tightens. exit: market (default) or chase. The server watches it, nothing rests at Propr, so the position's own stop stays as the backstop. One per position; stop it with propr_algo_action. Dry run by default; live only on an account in auto mode.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ symbol: str("e.g. BTC"), ...ACCOUNT, side: SIDE, trail_percent: num("Distance, % of the best price."), trail_usd: num("Distance in USD of price."), exit: { type: "string", enum: ["market", "chase"] }, request_id: REQUEST_ID, dry_run: DRY }, ["symbol"]),
    once: true,
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, trailingStop),
  },
  {
    name: "propr_paper_reset",
    title: "Reset the paper account",
    description: "Start the paper account over with a new balance (default 10,000 USD): its positions, orders and fills are cleared, and the run it ends is kept with its result and fills (the last 20). Touches the paper account only.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ balance: num("Starting balance in USD, 1,000 to 1,000,000. Default 10,000.") }),
    run: (a, c) => paperReset(trade(c), a),
  },
  {
    name: "propr_cancel",
    title: "Cancel Propr orders",
    description: "Cancel one order (order_id) or every open order on a symbol, on one Propr account. Name it with `account`; without it the call is refused unless exactly one Propr account is active (the refusal lists them). An inactive or breached account is refused. Stops and targets of an open position are kept, and running algos keep their orders and go on unless algos is true. Dry run by default; live is refused on an account in dry mode.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ symbol: str("e.g. BTC"), ...ACCOUNT, order_id: str("One order to cancel; omit to cancel all on the symbol."), algos: { type: "boolean", description: "Also stop the algos running on the symbol. Default false." }, dry_run: { type: "boolean", description: "Default true." } }, ["symbol"]),
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, proprCancel),
  },
  {
    name: "propr_close",
    title: "Close a Propr position",
    description: "Close a position at market, reduce-only, then cancel its leftover stops and targets, on one Propr account. Name it with `account`; without it the call is refused unless exactly one Propr account is active (the refusal lists them). An inactive or breached account is refused. Algos running on the position are stopped first. Dry run by default; live only on an account in auto mode.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: obj({ symbol: str("e.g. BTC"), ...ACCOUNT, side: { type: "string", enum: ["long", "short"], description: "Needed only if both sides are open." }, request_id: REQUEST_ID, dry_run: { type: "boolean", description: "Default true." } }, ["symbol"]),
    once: true,
    rate: "exit",
    run: (a, c) => onNamedAccount(trade(c), a, proprClose),
  },
  {
    name: "guard_upkeep_verdict",
    title: "Answer a guard review",
    description:
      "Your keep or close on a trade the Propr guard tightened (a guard_upkeep item: its id is the review id, payload.detail has the old and new stop, the risk before and after, the cap, the room to the floor and the daily limit, the target and the R:R before and after). close: the guard closes the position at market (reduce-only) on its next tick; keep: the tightened stop stays. No answer also keeps it. Refused (409) when the review is unknown, already answered or settled (the position is gone, or tightened again under a new id).",
    scope: "journal:write",
    readOnly: false,
    inputSchema: obj({ id: str("The review id (gu_...), from the guard_upkeep item."), verdict: { type: "string", enum: ["keep", "close"] }, reason: str("One line, at most 300 characters: why the trade still makes sense at the tighter stop, or why not.") }, ["id", "verdict", "reason"]),
    run: async (a, c) => {
      const state = cleanGuard(await c.kv.get(GUARD_KEY));
      try {
        return await recordVerdict(c.kv, state.reviews, a, (c.now ?? Date.now)());
      } catch (e) {
        throw e instanceof UpkeepRefused ? new Refused(e.message) : e;
      }
    },
  },
  ...SETUP_TOOLS,
];

/** Every tool the agent API and the MCP server list, each description opening with the desk's principle. */
/** Refuses a narrative in an update_plan op that isn't open on the plan's coin. */
async function planStories(a: Record<string, unknown>, c: ToolCtx): Promise<void> {
  const slugs = (Array.isArray(a.ops) ? a.ops : []).flatMap((o) => (o?.op === "update_plan" && Array.isArray(o.narratives) ? o.narratives.map(String) : []));
  const plan = slugs.length ? (await goalService(c.kv, c.now ?? Date.now).read(String(a.id ?? ""))).plan : null;
  if (plan) await checkStories(c.env, c.fetch ?? fetch, slugs, plan.coin);
}

export const TOOLS: Tool[] = BARE_TOOLS.map((t) => ({ ...t, description: `${PRINCIPLE} ${t.description}` }));

export const toolByName = (name: string) => TOOLS.find((t) => t.name === name) ?? null;
