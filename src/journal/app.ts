// The journal's HTTP API: one fetch handler for /api/*. The frontend is built separately (docs/frontend-spec.md). src/journal/server.ts runs it locally and
// the server (src/server/main.ts) runs it live. The desk's own routes never place, change or cancel an order. The one
// exception: the agent API (src/agent/api.ts: /api/v1/*, /api/mcp) trades for keys holding trade:execute, through the
// execution engine (src/engine/run.ts). The scheduled scan (GET /api/cron/scan) reports ideas and places nothing. In an
// account's approval mode (src/engine/modes.ts) the engine proposes instead, and the owner's approval
// (POST /api/propr/proposals/:id/approve, password session only) evaluates it again for that one account.
//
// No timers: the Propr read (every 5 minutes at most, JOURNAL_PROPR_SYNC) and the regime read (hourly) run when the page
// asks for its state and they're due, and their results are kept in the store, so a cold instance starts from the last read.
import { endExitPolicy, isCurrent, readExitPolicy, setExitPolicy } from "../desk/exit-policy.ts";
import { endMandate, readMandates, setMandate, stoppedWhy, viewMandates } from "../desk/mandate.ts";
import { readInboxState } from "../desk/inbox.ts";
import { chartOf } from "../charts/settings.ts";
import { LoginLimit } from "./login-limit.ts";
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readDeskBalances } from "../desk/balances.ts";
import { accountsSource, closedFirms, publicAccounts, withoutFigures, type AccountsRead } from "../desk/accounts.ts";
import { KeyStore, SCOPES, accountFor, auditKeyChange, checkAccount, type KeyView } from "../core/auth.ts";
import { PAPER_ID, paperCtx } from "../paper/index.ts";
import { ACCOUNT_DEFAULT, DD, type Account, type AcctId } from "./firms.ts";
import { computeRows, computeStats, gateCheck, type Draft, type GateStamp, type ProprLive, type Trade } from "./engine.ts";
import { limitsNow, pendingLoosen, rulesText, saveLimits } from "./limits.ts";
import { fillsSince, mergePositions, openOwners, readPropr, type LivePosition } from "./propr-sync.ts";
import { CYCLE_BOARD_KEY, boardKeeper, isBoard } from "../cycle/board.ts";
import { newerCache, type CycleCache, type KeepInputs } from "../cycle/index.ts";
import { readRegimeNow, regimeFit, regimeStale } from "./regime.ts";
import type { Journal, JournalData, Meta, RegimeCache } from "./store.ts";
import { newId, parseLine, parseNum } from "./util.ts";
import { NO_RESEARCH, checkPlan, parsePlanInput, type Plan, type PlanChecks, type PlanInput } from "./plan.ts";
import { blendedTarget, stopValid } from "./plan-math.ts";
import { applyStops, cooldownView, emptyCooldown, readCooldown, recordStopOuts, type CooldownDoc } from "./cooldown.ts";
import { cleanDeskSettings, executorSettings } from "../feed.ts";
import { PROPOSALS_KEY, ProposalStore, backToPending, claimProposal, finishProposal, type Proposal } from "../exec/approvals.ts";
import { readModes } from "../engine/modes.ts";
import { approveChange, planStep, screenOrders } from "../orders/screen.ts";
import { approveEngineProposal, orderClientOf, queueManualSend } from "../engine/approve.ts";
import { agentResponse } from "../engine/index.ts";
import { writeLadderDraft } from "../core/ladder.ts";
import { liveDeps, type StateDeps } from "../engine/readers/accounts.ts";
import type { OrderPort } from "../engine/executor.ts";
import { hlBook, hlMids } from "../sources/hyperliquid.ts";
import { readRuns, type FeedRow } from "./today.ts";
import { LlmCapError } from "../llm-guard.ts";
import { MAX_IMAGE_BYTES, checkImage, readScreenshot } from "./vision.ts";
import { normalizeCoins, parseBranchConfig } from "../branches/config.ts";
import { cachedCandles, type loadCandles } from "../branches/candles.ts";
import { NoPriceDataError, runBranch } from "../branches/sim.ts";
import { Branches } from "../branches/store.ts";
import { liquidityRuns, NoVenueError, parseLiquidityInput } from "../branches/liquidity.ts";
import { backtestBranches, calendarPayload, windowConfig, type CalendarSource } from "../branches/calendar.ts";
import { parseThesisInput, cleanCoin, type Thesis } from "./thesis.ts";
import { userTheses } from "../thesis/legacy.ts";
import { thesisErrorResponse, thesisService } from "../thesis/service.ts";
import { closeThesis, readMemory } from "../thesis/ledger.ts";
import { AI_CHOICES, AI_CHOICE_KEY, aiPlan, apiKey, canAsk, isAiChoice, outOfCredit, readAiChoice, type AiPlan } from "../ask/backend.ts";
import { PlanBlocked, askKinds } from "../ask/kinds.ts";
import { askDue } from "../ask/schedule.ts";
import { AskBusy, AskLimit, AskMissing, askService, type AskKind, type AskView } from "../ask/service.ts";
import { LockedError, generate, type ResearchDeps } from "../research/run.ts";
import { ResearchStore } from "../research/store.ts";
import { updateThesis, type IntelDeps } from "../intel/run.ts";
import { IntelStore } from "../intel/store.ts";
import { maybeRefreshEval, type RefreshOptions } from "../eval/refresh.ts";
import { readLive } from "../eval/levels.ts";
import { evalFeeds } from "../eval/service.ts";
import { EvalStore } from "../eval/store.ts";
import { ResearchError, researchModel, sdkStream } from "../research/claude.ts";
import { parseTurns, simChat } from "../branches/chat.ts";
import { deskHands, deskModel, runDesk, saidIn, type DeskDeps } from "../say/agent.ts";
import { runScanJob, type ScanJobDeps } from "../scan-job.ts";
import { askedEvent, fireRoutine, routineEnabled } from "../routine.ts";
import type { Fetch } from "../http.ts";
import type { Idea } from "../types.ts";
import { planView, researchBlocked, researchPlan } from "../research/plan.ts";
import { createAgentApi, readsPrivate, routineOn, type AgentDeps } from "../agent/api.ts";
import { readActivity } from "../agent/activity.ts";
import { cleanLimits, keyResults, loosensLimits, withBudget } from "../agent/key-limits.ts";
import type { ManualSetup } from "../desk/inbox.ts";
import { loosens, mayDo } from "../desk/loosens.ts";
import { briefingText, getBriefing } from "../news/briefing.ts";
import { getTape, tapeCoins } from "../sources/hl-tape.ts";
import { cachedDeskSnapshot } from "../sources/desk-snapshot.ts";
import { marketParts, missingOf, readRelay, type Market, type MarketPart } from "../relay/relay.ts";
import { InputError } from "../core/risk.ts";
import { AgentJournal, type EditLater } from "../core/journal.ts";
import { ackSignalIds } from "../verdicts/ack.ts";
import { gradedVerdicts, type Candles } from "../verdicts/read.ts";
import { readCalibration } from "../verdicts/calibration.ts";
import { forcedRead } from "../watch/forced-store.ts";
import { listSignals, QUEUE_KEY } from "../watch/queue.ts";
import { wakeConfig } from "../watch/wake.ts";
import { frameCadence, framesDeadline, framesVersion, readFrames } from "../desk/frames.ts";
import { readResearch, researchDeadline, researchRules, researchViews } from "../desk/research.ts";
import { buildId, nextAfter, notModified, queryPart, withEtag } from "./etag.ts";
import { readBoard } from "../desk/board.ts";
import { stories } from "../desk/stories.ts";
import { draftToStart, takeOff } from "../desk/drafts.ts";
import { startPlan } from "../goals/start.ts";
import { readSetups } from "../desk/setups.ts";
import { liveOnly, SETUP_STATES, setupsByState, type SetupState } from "../desk/live-setups.ts";
import { parseTimeframe, tfEnv } from "../timeframe.ts";
import { readLevels } from "../desk/chart-levels.ts";
import { listCases, readCases } from "../desk/cases.ts";
import { gradedSetups, type GradeCache } from "../desk/grade.ts";
import { SETUP_TOOLS } from "../agent/setup-tools.ts";
import { NotFound } from "../core/journal.ts";
import { proprPositions, Refused, type TradeCtx } from "../core/propr.ts";
import { recordGate } from "../goals/gate-log.ts";
import { getMacro, type MacroGate } from "../macro.ts";
import { goalErrorResponse, goalService } from "../goals/service.ts";
import { DECOMPOSE_PROMPT, MAX_TEXT as GOAL_MAX_TEXT, goalChat } from "../goals/chat.ts";
import { goalsPass, passLine } from "../goals/recheck.ts";
import { liveHolder } from "../server/lease.ts";
import { appPassword } from "../app-password.ts";
import { providerKeys, type ProviderKeysDeps } from "../providers/keys.ts";
import { agentKeyAct, approveAct, autoAct, Fingerprints, keyAct, NeedsPrint, rulesAct, setupAct, type Act } from "../devices/fingerprint.ts";
import { deviceRoutes } from "../devices/routes.ts";
import { deviceName, isRemoved, isSignedOut, looksLikePhone, readDevices, updateDevices, type Devices } from "../devices/store.ts";
import { phoneRoutes, type PhoneDeps } from "../push/routes.ts";

type Env = Record<string, string | undefined>;
export type AppDeps = {
  /** Wrong passwords, shared with the server's other password checks. */
  logins?: LoginLimit;
  env: Env;
  journal: Journal;
  /** Stand-ins for tests. */
  readProprFn?: typeof readPropr;
  readRegimeFn?: (env: Env, now: number, cycle?: CycleCache | null, fetchFn?: typeof fetch, keep?: KeepInputs) => Promise<RegimeCache>;
  /** Daily candles for a branch replay; tests pass fixtures. Default: fetched, with completed days kept in the store. */
  loadCandlesFn?: typeof loadCandles;
  /** The network the cash-out runs read leverage caps, funding and Bitget from (tests). */
  liquidityFetch?: Fetch;
  /** Stand-ins for the research desk's Claude call, Hyperliquid read and regime read (tests). */
  research?: Omit<ResearchDeps, "env" | "journal">;
  /** How long a page load waits for a due Propr or regime read before answering with the last one. */
  waitMs?: number;
  /** Stand-ins for the scheduled scan's scan, executor and network (tests). */
  scanJob?: Omit<ScanJobDeps, "env" | "kv">;
  /** The fetch the "Ask Claude" button's routine call uses (tests). */
  routineFetch?: Fetch;
  /** The HTTP layer of the screenshot reader's API call (tests). */
  visionFetch?: typeof fetch;
  /** The clock and the thesis collectors of what the desk asks the routine (tests). */
  ask?: { now?: () => number; collectFn?: IntelDeps["collectFn"] };
  /** Stand-ins for the agent API's edit pass, network and clock (tests). */
  agent?: Omit<AgentDeps, "env" | "kv">;
  /** Stand-ins for the execution engine's approval (tests): the account reads, the order client (null: no key), the clock, the live mid. */
  engine?: { state?: StateDeps; client?: OrderPort | null; now?: () => number; fetch?: Fetch; mid?: (coin: string) => Promise<number | null> };
  /** Stand-ins for the eval refresh the scan's schedule runs after the scan (tests). */
  /** The market now, for Path odds (tests pass their own). */
  evalLive?: typeof readLive;
  evalRefresh?: Omit<RefreshOptions, "env" | "kv"> & { fn?: typeof maybeRefreshEval };
  /** 1h candles for the verdict grading (tests); default Hyperliquid's. */
  verdictCandles?: Candles;
  /** Stand-ins for the goals' daily job and chat (tests): the network, the clock, a fixed macro gate. */
  goals?: { fetch?: typeof fetch; now?: number; gate?: MacroGate };
  /** Stand-ins for the public macro and news briefing (tests): the network and the clock. */
  briefing?: { fetch?: typeof fetch; now?: number };
  /** Stand-ins for the public tape (tests): the network and the clock. */
  tape?: { fetch?: typeof fetch; now?: number };
  /** The desk snapshot's upstream reads (tests); `rubikGapMs` 0 skips the OKX pacing. */
  snapshot?: { fetch?: typeof fetch; now?: number; rubikGapMs?: number };
  /** The desk's accounts whose balances /api/state and /api/public/accounts show (tests); default Propr's API plus the
   * active entries of radar/desk-accounts.json (src/desk/accounts.ts). */
  deskAccounts?: () => Pick<AccountsRead, "accounts" | "error"> & Partial<AccountsRead> | Promise<Pick<AccountsRead, "accounts" | "error"> & Partial<AccountsRead>>;
  /** The monolith (src/server/main.ts): owner-only routes under a prefix (the desk's commands, src/server/desk-http.ts),
   * reached only signed in with the password; and which scheduled loops this process runs itself. */
  server?: {
    ownerRoutes?: { prefix: string; handle: (req: Request, path: string) => Promise<Response | null> };
    /** The keys Tradespace reaches trading providers with (src/providers/keys.ts): only where the secrets file is read. */
    exchangeKeys?: Pick<ProviderKeysDeps, "hostSet" | "onChange" | "log" | "fetch" | "providers">;
    /** Phone alerts (src/push/routes.ts): only where the secrets file and the loop that rings them are. */
    phones?: Omit<PhoneDeps, "env" | "kv">;
    runs?: (loop: string) => boolean;
    /** The stop map's SQLite history (src/stops/loop.ts historyOf), when this process runs the stops loop. */
    stopsHistory?: (coin: string, limit: number) => unknown[];
    /** Final setup grades in SQLite on the server's volume (src/desk/grade-store.ts). */
    setupGrades?: GradeCache;
    /** The measured liquidation map's SQLite history (src/stops/loop.ts liqHistoryOf), same host. */
    liqHistory?: (coin: string, limit: number) => unknown[];
    /** Sector baskets read from the watch's SQLite rows (src/watch/sectors-run.ts sectorsRead), where the watch runs. */
    sectors?: () => unknown;
    /** The loops past their stale threshold as one line (src/server/supervisor.ts staleLine), for /api/signals. */
    stale?: () => string | null;
  };
};

/** The cron routes and the monolith loop that replaces each (src/server/lease.ts). */
const CRON_LOOPS: Record<string, string> = { "/api/cron/scan": "scan", "/api/cron/goals": "goals", "/api/cron/session-end": "session-end" };

/** One "Ask Claude" per this many ms: the routine allows 30 fires an hour. */
export const ASK_GAP_MS = 60_000;

const SESSION_COOKIE = "desk_session";
const SESSION_DAYS = 30;
/** Reachable without a session. */
const DEVICE_COOKIE = "desk_device";
const cookieKeys = new Map<string, Buffer>();
/** The cookies' key for a password, worked out once per process. */
function cookieKey(password: string): Buffer {
  let k = cookieKeys.get(password);
  if (!k) cookieKeys.set(password, (k = scryptSync(password, "tradespace:desk-cookie", 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })));
  return k;
}
const PUBLIC_API = new Set(["/api/login", "/api/session"]);

const branchName = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim().slice(0, 120) : null);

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

/** journal:meta and the journal as freshen() last read or wrote them (src/journal/app.ts fullState). */
type Fresh = { meta?: Meta; d?: JournalData };

/** How often the page's state poll reads Propr, in ms: JOURNAL_PROPR_SYNC, a timeframe (5m, 10m; at most 10m, since the
 * live block shows a read for 10 minutes); else the old JOURNAL_PROPR_SYNC_SECONDS (30 at least); else 5m. */
export function proprSyncMs(env: Env, warn?: (m: string) => void): number {
  const secs = Number(env.JOURNAL_PROPR_SYNC_SECONDS?.trim() || NaN);
  const def = Number.isFinite(secs) && secs > 0 ? Math.max(30, secs) / 60 : parseTimeframe("5m")!;
  return Math.round(tfEnv(env, ["JOURNAL_PROPR_SYNC"], def, 0.5, parseTimeframe("10m")!, warn) * 60_000);
}

export function createApp(deps: AppDeps): (req: Request) => Promise<Response> {
  const { env, journal } = deps;
  const readP = deps.readProprFn ?? readPropr;
  const readR = deps.readRegimeFn ?? readRegimeNow;
  const researchDeps = deps.research;
  // One loader per request: it reads each coin from the store once, however many paths the request runs.
  const candleLoader = () => deps.loadCandlesFn ?? cachedCandles(journal.kv);
  const branches = new Branches(journal.kv);
  const WAIT = deps.waitMs ?? 8000;
  const PASSWORD = appPassword(env);
  const logins = deps.logins ?? new LoginLimit();
  /** Other sites that serve this page and send its writes here (comma-separated origins, e.g. the Vercel site). */
  const APP_ORIGINS = (env.APP_ORIGINS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .flatMap((x) => {
      try {
        return [new URL(x)];
      } catch {
        return [];
      }
    });
  const proprOn = !!env.PROPR_API_KEY?.trim();
  const SYNC_MS = proprSyncMs(env);
  const research = new ResearchStore(journal.kv);
  const deskAccounts = deps.deskAccounts ?? accountsSource(env, { kv: journal.kv });
  const exchangeKeys = deps.server?.exchangeKeys ? providerKeys({ env, kv: journal.kv, accounts: async () => deskAccounts(), ...deps.server.exchangeKeys }) : null;
  const prints = new Fingerprints(journal.kv);
  const devices = PASSWORD ? deviceRoutes({ kv: journal.kv, prints }) : null;
  const phones = deps.server?.phones ? phoneRoutes({ env, kv: journal.kv, ...deps.server.phones }) : null;
  const intel = new IntelStore(journal.kv);
  const evalFeed = evalFeeds(new EvalStore(journal.kv), (coins, _f, at) => (deps.evalLive ?? readLive)(coins, fetch, at));
  const ledger = thesisService(journal.kv);
  // Who is asked: his setting and what the server has (src/ask/backend.ts), read at each use so a change needs no restart.
  const aiChoice = () => readAiChoice(journal.kv);
  const who = async (): Promise<AiPlan> => aiPlan(env, await aiChoice());
  const aiOn = async () => (await who()).first !== "off";
  const goalsNow = () => deps.goals?.now ?? Date.now();
  const goals = goalService(journal.kv, goalsNow);
  const liveGate = async (): Promise<MacroGate | null> => {
    if (deps.goals?.gate) return deps.goals.gate;
    const m = await getMacro(deps.goals?.fetch ?? fetch, new Date(goalsNow()));
    return (m.gate as MacroGate | null | undefined) ?? null;
  };
  const askNow = deps.ask?.now ?? Date.now;
  // The desk's agent runs tools as the agent API does, and plans on a real account as the owner's screen does.
  const desk: DeskDeps = { invoke: (t, a, k) => agentApi.invoke(t, a, k, "web"), plan: async (t, a, account) => planStep(await screenCtx(), t, a, account) };
  const asks = askService({
    kv: journal.kv,
    env,
    fetch: deps.routineFetch,
    now: askNow,
    handlers: askKinds({ research: { env, journal, readRegimeFn: readR, ...(researchDeps ?? {}) }, collectFn: deps.ask?.collectFn, goals, gate: liveGate, sim: { loadCandles: (c) => candleLoader()(c), now: askNow }, desk, now: askNow }),
  });
  /** Asks the routine and answers the page: 202 with the running question, or in plain words why there is none. */
  const askRoutine = async <I,>(kind: AskKind, x: { subject?: string | null; question?: string | null; input: I }, extra: () => Promise<object> = async () => ({})): Promise<Response> => {
    try {
      const ask = await asks.start(kind, x);
      return json({ ask, ...(ask.state === "failed" ? { error: ask.error } : {}), ...(await extra()) }, ask.state === "failed" ? 502 : 202);
    } catch (e) {
      if (e instanceof AskBusy) return json({ error: e.message, ask: e.ask, running: true }, 409);
      if (e instanceof AskLimit) return bad(e.message, 429);
      if (e instanceof PlanBlocked) return bad(e.message, e.status);
      throw e;
    }
  };
  /** The API's answer or the routine's, as `w` says; the routine's too when the API account has no credits left and `w` lets it. */
  const apiOrRoutine = async (w: AiPlan, api: () => Promise<Response>, routine: () => Promise<Response>): Promise<Response> => {
    if (w.first !== "api") return routine();
    try {
      return await api();
    } catch (e) {
      if (!w.fallback || !outOfCredit(e)) throw e;
      console.warn("claude: the API account has no credits left, asking the routine");
      return routine();
    }
  };
  /** The routine is still on an earlier question about this: the API must not answer beside it. */
  const stillAsked = async (kind: AskKind, subject: string) => ((await asks.running(kind, subject)) ? json({ error: "Claude is already working on this. The answer shows here when it’s done.", running: true }, 409) : null);
  const aiOff = (w: AiPlan) => json({ enabled: false, error: w.off }, 503);
  /** The edit pass on the agents' journal, when the routine does it. */
  const editLater: EditLater = async (x) => {
    try {
      const a = await asks.start("edit", { input: x });
      return a.state === "failed" ? { ask: null, error: a.error ?? "The edit pass didn’t start." } : { ask: a.id, until: a.until };
    } catch (e) {
      if (e instanceof AskLimit) return { ask: null, error: e.message };
      throw e;
    }
  };
  // The agent API (REST /api/v1/*, MCP /api/mcp, cron /api/cron/session-end) authenticates with its own bearer keys.
  const agentApi = createAgentApi({ env, kv: journal.kv, candles: deps.verdictCandles, setupGrades: deps.server?.setupGrades, stale: deps.server?.stale, sectors: deps.server?.sectors, asks, editLater: canAsk(env) ? editLater : null, aiChoice, ...(deps.agent ?? {}) });

  // ---------- state ----------

  /** `proprId`: the Propr account to stand on; left out, the primary one. */
  function context(d: JournalData, meta: Meta, now = Date.now(), proprId?: string) {
    const G = limitsNow(d.gate, now);
    const rows = computeRows(d, G);
    const p = meta.propr;
    const id = proprId ?? p.live?.accountId ?? null;
    const read = proprId ? (p.accounts?.[proprId]?.live ?? null) : p.live;
    const live = read && now - Date.parse(read.readAt) < 10 * 60_000 ? read : null;
    const stats = computeStats(d, rows, G, now, live, id);
    return { d, G, rows, stats, live, reg: meta.regime, now, proprId: id };
  }

  function stamp(g: ReturnType<typeof gateCheck>, acct: AcctId, override: boolean, by: GateStamp["by"], now: number): GateStamp {
    const m = g.per[acct];
    return { verdict: m.go ? "go" : "block", reasons: m.blocks.slice(0, 12), override, by, checked_at: new Date(now).toISOString(), regime: g.regime?.note ?? null };
  }

  function gateFor(d: JournalData, meta: Meta, draft: Draft, now = Date.now(), proprId?: string) {
    const c = context(d, meta, now, proprId);
    return gateCheck(draft, { rows: c.rows, stats: c.stats, G: c.G, now, regime: regimeFit(c.reg?.m ?? null, draft.pair), propr: c.live, proprId: c.proprId });
  }

  /** The calm checks for a plan against the journal as saved; losing closes not yet in the cooldown count too. */
  /** `theses`: his theses as the plan form reads them (userTheses: the ledger's open asset theses, src/thesis/legacy.ts). */
  function planChecks(d: JournalData, meta: Meta, cd: CooldownDoc, p: PlanInput, now: number, theses: Thesis[]): PlanChecks {
    const c = context(d, meta, now);
    const cooldown = cooldownView(applyStops(cd, c.rows, c.G, now).doc, now);
    return checkPlan(p, { rows: c.rows, stats: c.stats, G: c.G, now, regime: regimeFit(c.reg?.m ?? null, p.pair), propr: c.live, cooldown, theses });
  }
  /** The per-coin theses every reader takes, from the ledger (the old rows synced in first). */
  const thesesNow = async (d?: JournalData) => userTheses(journal.kv, (d ?? (await journal.read())).theses);

  /** A placed plan's journal trade: average entry, the stop's loss as risk, the ladder and the plan's id. */
  function tradeFromPlan(plan: Plan, checks: PlanChecks, filled: boolean, now: number): Trade {
    const g = checks.gate!;
    const m = g.per[plan.account];
    return {
      id: newId(),
      account: plan.account,
      pair: plan.pair,
      side: plan.side,
      order: filled ? null : "limit",
      entry: checks.math!.avgEntry,
      stop: plan.stop,
      target: plan.target,
      risk_pct: Math.round(checks.math!.lossPct! * 1000) / 1000,
      leverage: plan.account === "propr" ? m.setLev : null,
      status: filled ? "open" : "planned",
      exit: null,
      result_pct: null,
      opened: new Date(now).toISOString(),
      closed: null,
      source: "manual",
      propr_key: null,
      line: "",
      note: plan.note,
      gate: { verdict: "go", reasons: [], override: false, by: "app", checked_at: new Date(now).toISOString(), regime: g.regime?.note ?? null },
      ladder: plan.ladder,
      ...(plan.targets ? { targets: plan.targets } : {}),
      plan_id: plan.id,
      ...(plan.group ? { plan_group: plan.group } : {}),
    };
  }

  const finiteRisk = (l: ProprLive | null) => (l ? { ...l, openRiskUsd: Number.isFinite(l.openRiskUsd) ? l.openRiskUsd : null } : null);

  function state(d: JournalData, meta: Meta, cd: CooldownDoc = emptyCooldown(), theses: Thesis[] = d.theses, vision = false) {
    const c = context(d, meta);
    const pend = pendingLoosen(c.d.gate, c.now);
    const p = meta.propr;
    return {
      now: new Date(c.now).toISOString(),
      accounts: c.d.accounts,
      limits: c.G,
      pending: pend,
      rules: rulesText(c.G),
      rows: c.rows.slice().reverse(),
      stats: c.stats,
      payouts: c.d.payouts,
      theses,
      plans: c.d.plans.slice().sort((a, b) => b.created.localeCompare(a.created)).slice(0, 50).map((p) => planView(p, c.now)),
      cooldown: cooldownView(cd, c.now),
      propr: { enabled: proprOn, readAt: p.live?.readAt ?? null, error: p.error, last: p.last, live: finiteRisk(p.live), accounts: Object.entries(p.accounts ?? {}).map(([accountId, a]) => ({ accountId, primary: accountId === p.live?.accountId, error: a.error, live: finiteRisk(a.live) })) },
      regime: c.reg?.m ? { headline: c.reg.m.headline, label: c.reg.m.label, asOf: c.reg.m.asOf } : null,
      regimeError: c.reg?.error ?? null,
      vision,
      storage: journal.kv.kind,
    };
  }

  /** Catch any losing close not yet in the cooldown (whatever closed it), then read the state. */
  async function reconcile(d: JournalData, now = Date.now()): Promise<CooldownDoc> {
    const G = limitsNow(d.gate, now);
    return recordStopOuts(journal.kv, computeRows(d, G), G, now);
  }
  /** Each desk account's balance from the desk ledger (src/desk/balances.ts): the one home for balances. `stats` keeps the
   * journal's own per-firm estimate from logged trades, which is legacy. */
  async function deskBalances() {
    const read = await deskAccounts();
    return { accounts: await readDeskBalances(journal.kv, read.accounts), error: read.error, closed: closedFirms(read) };
  }
  /** The page's whole state. `pre`: journal:meta and the journal as freshen() just read or wrote them, so a poll reads
   * each once; whatever is missing is read here. */
  async function fullState(pre: Fresh = {}) {
    const d = pre.d ?? (await journal.read());
    const [cd, heads, theses, desk, meta, ai] = await Promise.all([reconcile(d), research.heads().catch(() => ({ note: null, review: null })), thesesNow(d), deskBalances(), pre.meta ?? journal.meta(), aiOn()]);
    return { ...state(d, meta, cd, theses, ai), desk, research: { enabled: ai, note: heads.note, review: heads.review } };
  }

  // ---------- Propr and regime reads, when due ----------

  // What this instance's own sync and regime reads last wrote, so the request that waited for them answers from that
  // instead of reading the store again. `writes` counts them; a request takes only what was written after it began.
  let writes = 0;
  const wrote: { meta?: { seq: number; m: Meta }; doc?: { seq: number; d: JournalData } } = {};
  const sawMeta = (m: Meta) => void (wrote.meta = { seq: ++writes, m });
  const sawDoc = (d: JournalData) => void (wrote.doc = { seq: ++writes, d });

  /** `meta0`: journal:meta as the caller just read it (freshen), so it isn't read again. journal:meta is written once
   * per sync, because the sync's own times in it are what make the next one due. */
  let syncing: Promise<void> | null = null;
  function syncPropr(meta0?: Meta): Promise<void> {
    if (!proprOn) return Promise.resolve();
    if (syncing) return syncing;
    syncing = (async () => {
      const now = Date.now();
      try {
        const base = meta0 ?? (await journal.meta());
        // The account mirrored so far: untagged rows are its, and it stays the primary one while it is active.
        const legacy = base.propr.live?.accountId ?? null;
        const open = (await journal.read()).trades;
        const r = await readP(env, now, fillsSince(open, now), fetch, legacy, openOwners(open, legacy), journal.kv);
        const main = r.accounts.find((a) => a.live.accountId === legacy) ?? (r.errors.some((e) => e.accountId === legacy) ? null : r.accounts[0]!);
        const mine = legacy ?? main?.live.accountId ?? null;
        const mainError = main ? null : (r.errors.find((e) => e.accountId === legacy)?.error ?? null);
        const accounts: NonNullable<Meta["propr"]["accounts"]> = {};
        for (const a of r.accounts) accounts[a.live.accountId] = { live: a.live, error: null };
        for (const e of r.errors) accounts[e.accountId] = { live: base.propr.accounts?.[e.accountId]?.live ?? (e.accountId === legacy ? base.propr.live : null), error: e.error };
        const propr = { ...base.propr, live: main?.live ?? base.propr.live, accounts, at: main ? now : base.propr.at };
        const meta: Meta = { ...base, propr };
        const seen: { d?: JournalData } = {};
        const res = await journal.update((d) => {
          seen.d = d;
          const sum = { added: [] as string[], updated: [] as string[], closed: [] as string[] };
          const merge = (id: string, positions: LivePosition[], fills: Array<Record<string, unknown>>, size: number) => {
            const one = mergePositions(
              d.trades, positions, fills, size, now,
              (t) => {
                const g = gateFor(d, meta, { account: "propr", pair: t.pair, side: t.side, entry: t.entry!, stop: t.stop, target: blendedTarget(t.entry!, t.targets, t.target), risk_pct: t.risk_pct, leverage: t.leverage }, now, id);
                const s = stamp(g, "propr", false, "propr-sync", now);
                return { ...s, override: s.verdict === "block" };
              },
              { accountId: id, legacy: mine },
            );
            for (const k of ["added", "updated", "closed"] as const) sum[k].push(...one[k]);
          };
          for (const a of r.accounts) merge(a.live.accountId, a.positions, a.fills, a.live.startingBalance);
          // No longer active: nothing is open on it, so its open rows close. One that only failed to read is left alone.
          for (const g of r.gone) {
            if (!g.fills) continue; // not read: closing now would lose the result
            const size = base.propr.accounts?.[g.accountId]?.live?.startingBalance ?? (g.accountId === legacy ? base.propr.live?.startingBalance : undefined) ?? d.trades.find((t) => t.propr_account === g.accountId)?.propr_size ?? d.accounts.propr.size;
            merge(g.accountId, [], g.fills, size);
          }
          return sum;
        });
        if (seen.d) sawDoc(seen.d);
        const after: { m?: Meta } = {};
        await journal.updateMeta((m) => {
          m.propr = { ...propr, triedAt: now, error: mainError, last: res };
          after.m = m;
        });
        if (after.m) sawMeta(after.m);
        if (res.closed.length) await reconcile(seen.d ?? (await journal.read()), now);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const after: { m?: Meta } = {};
        await journal
          .updateMeta((m) => {
            m.propr = { ...m.propr, triedAt: now, error: msg };
            after.m = m;
          })
          .then(() => after.m && sawMeta(after.m))
          .catch(() => {});
      }
    })().finally(() => (syncing = null));
    return syncing;
  }

  let reading: Promise<void> | null = null;
  function refreshRegime(meta0?: Meta): Promise<void> {
    if (reading) return reading;
    const after: { m?: Meta } = {};
    reading = (meta0 ? Promise.resolve(meta0) : journal.meta())
      .then(async (meta) => {
        // The scheduled scan keeps its own cycle cache in the store; use whichever is newer, so one fetch a day serves both.
        const scanned = ((await journal.kv.get("scan:state").catch(() => null)) as { cycle?: CycleCache } | null)?.cycle;
        return readR(env, Date.now(), newerCache(meta.regime?.cycle, scanned), undefined, boardKeeper(journal.kv, fetch, env));
      })
      .then((c) =>
        journal.updateMeta((m) => {
          m.regime = c.m || !m.regime?.m ? c : { ...m.regime, error: c.error, cycle: c.cycle ?? m.regime.cycle };
          after.m = m;
        }),
      )
      .then(() => void (after.m && sawMeta(after.m)))
      .catch(() => {})
      .finally(() => (reading = null));
    return reading;
  }

  /** Start whatever is due and wait for it a few seconds; past that, answer with the last reads. Returns journal:meta,
   * and the journal when a sync wrote it, for fullState(); when the jobs outlast the wait it returns nothing, so
   * fullState() reads what they have written by then. */
  async function freshen(forcePropr = false): Promise<Fresh> {
    const now = Date.now();
    const since = writes;
    const meta = await journal.meta();
    const jobs: Promise<void>[] = [];
    if (regimeStale(meta.regime, now)) jobs.push(refreshRegime(meta));
    const last = Math.max(meta.propr.at ?? 0, meta.propr.triedAt ?? 0);
    if (proprOn && (forcePropr || now - last > SYNC_MS)) jobs.push(syncPropr(meta));
    if (!jobs.length) return { meta };
    let done = false;
    const all = Promise.all(jobs).then(() => void (done = true));
    await Promise.race([all, new Promise((r) => setTimeout(r, forcePropr ? WAIT * 2 : WAIT))]);
    if (!done) return {};
    const m = wrote.meta && wrote.meta.seq > since ? wrote.meta.m : meta;
    const d = wrote.doc && wrote.doc.seq > since ? wrote.doc.d : undefined;
    return { meta: m, d };
  }

  // ---------- HTTP ----------

  const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const bad = (msg: string, status = 400) => json({ error: msg }, status);

  const safeEqual = (x: string, y: string) => {
    const a = Buffer.from(x);
    const b = Buffer.from(y);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  // A signed session cookie: "<expiry seconds>.<device id>.<HMAC of both>", keyed by a slow hash of the password, so a cookie
  // is no quick way to test guesses of it. Changing APP_PASSWORD signs everyone out; Remove signs one device out
  // (src/devices/store.ts). One from before cookies named their device, "<expiry seconds>.<HMAC of it>", still counts and
  // is replaced by the new kind at the next page load.
  const mac = (text: string) => createHmac("sha256", cookieKey(PASSWORD)).update(text).digest("base64url");
  const sign = (exp: number, device: string | null) => mac("desk-session:" + exp + (device ? ":" + device : ""));
  const sessionCookie = (req: Request, exp: number, device: string) => setSession(req, `${exp}.${device}.${sign(exp, device)}`, exp - Math.floor(Date.now() / 1000));

  /** The id of a browser that has signed in before, from its own signed cookie. It opens nothing: see LoginLimit. */
  function deviceOf(req: Request): string | null {
    const [id, sig] = (cookieOf(req, DEVICE_COOKIE) ?? "").split(".");
    return id && sig && safeEqual(sig, mac("desk-device:" + id)) ? id : null;
  }

  function cookieOf(req: Request, name: string): string | null {
    for (const part of (req.headers.get("cookie") ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return null;
  }

  /** The devices as last read: every request with a session reads them first (loadDevices). */
  let known: Devices | null = null;
  async function loadDevices(req: Request) {
    if (PASSWORD && cookieOf(req, SESSION_COOKIE)) known = await readDevices(journal.kv);
  }

  /** The page's sign-in: when it runs out and which device it is, null when there is none or it was removed. `old`: a
   * cookie that doesn't name its device; the device cookie beside it says who it probably is. */
  function session(req: Request): { exp: number; device: string | null; old: boolean } | null {
    const v = cookieOf(req, SESSION_COOKIE)?.split(".");
    if (!PASSWORD || !v || (v.length !== 2 && v.length !== 3)) return null;
    const exp = Number(v[0]);
    const old = v.length === 2;
    if (!v[0] || !Number.isInteger(exp) || exp * 1000 < Date.now()) return null;
    if (!safeEqual(v.at(-1)!, sign(exp, old ? null : v[1]!))) return null;
    const device = old ? deviceOf(req) : v[1]!;
    if (!known || isRemoved(known, device, old ? exp : undefined) || isSignedOut(known, device, issuedAt(exp), old)) return null;
    return { exp, device, old };
  }
  /** When a cookie's password was typed, in unix seconds. */
  const issuedAt = (exp: number) => exp - SESSION_DAYS * 86400;
  const sessionOk = (req: Request) => session(req) != null;

  /** Puts a sign-in on the list, keeping the fingerprint or the OK this device already had. */
  async function remember(req: Request, id: string, exp: number) {
    const seen = { name: deviceName(req.headers.get("user-agent") ?? ""), phone: looksLikePhone(req.headers), since: new Date(issuedAt(exp) * 1000).toISOString(), exp };
    known = await updateDevices(journal.kv, Date.now(), (d) => void (d.list[id] = { ...d.list[id], ...seen }));
  }

  function setSession(req: Request, value: string, maxAge: number, name = SESSION_COOKIE): string {
    // Behind Vercel's /api forward and Ample's proxy the request reaches this process over plain http; the browser's
    // own https origin (a listed APP_ORIGINS one) still makes the cookie Secure.
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    const o = allowedOrigin(req.headers.get("origin"));
    const secure = new URL(req.url).protocol === "https:" || proto === "https" || o?.protocol === "https:";
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  const newDevice = () => randomBytes(12).toString("base64url");
  const setDevice = (req: Request, id: string) => setSession(req, `${id}.${mac("desk-device:" + id)}`, 365 * 86400, DEVICE_COOKIE);

  /** The page's session cookie, or Basic auth for scripts and curl. */
  function authed(req: Request): boolean {
    if (!PASSWORD) return true;
    if (sessionOk(req)) return true;
    const h = req.headers.get("authorization") ?? "";
    if (!h.startsWith("Basic ")) return false;
    const pass = Buffer.from(h.slice(6), "base64").toString("utf8").split(":").slice(1).join(":");
    return logins.check(req, () => safeEqual(pass, PASSWORD));
  }

  /** The owner: signed in with the desk password. With no password set there is no owner, so nothing owner-only runs;
   * an agent key (AGENT_KEY, tsk_) is a bearer token and never passes. */
  const owner = (req: Request) => !!PASSWORD && authed(req);

  const noContent = (...cookies: string[]) => new Response(null, { status: 204, headers: [...cookies.map((c): [string, string] => ["set-cookie", c]), ["cache-control", "no-store"]] });

  /** POST /api/login {password}, POST /api/logout, GET /api/session; null for any other path. */
  async function signIn(req: Request, path: string): Promise<Response | null> {
    if (path === "/api/session" && req.method === "GET") {
      const res = json({ authed: authed(req), passwordRequired: !!PASSWORD });
      const s = session(req);
      if (s && (s.old || !known?.list[s.device!])) {
        const id = s.device ?? newDevice();
        await remember(req, id, s.exp);
        for (const c of [sessionCookie(req, s.exp, id), setDevice(req, id)]) res.headers.append("set-cookie", c);
      }
      return res;
    }
    if (path === "/api/login" && req.method === "POST") {
      if (!sameOrigin(req)) return bad("Cross-origin sign-in refused", 403);
      if (!PASSWORD) return json({ authed: true });
      const b = (await req.json().catch(() => ({}))) as { password?: unknown };
      const device = deviceOf(req);
      if (logins.blocked(req, device)) return bad("Too many wrong passwords. Try again in 15 minutes.", 429);
      if (!logins.check(req, () => safeEqual(String(b.password ?? ""), PASSWORD), device)) {
        await new Promise((r) => setTimeout(r, 800));
        return bad("Wrong password", 401);
      }
      // A removed device starts again as a new one.
      const d = await readDevices(journal.kv);
      const id = device && !isRemoved(d, device) ? device : newDevice();
      // After its last sign-out, also within the same second: cookies count in whole seconds.
      const exp = Math.max(Math.floor(Date.now() / 1000), (d.signedOut[id] ?? 0) + 1) + SESSION_DAYS * 86400;
      await remember(req, id, exp);
      return noContent(sessionCookie(req, exp, id), setDevice(req, id));
    }
    if (path === "/api/logout" && req.method === "POST") {
      const s = session(req);
      if (s) {
        // A copy of the cookie ends with it. A phone's fingerprint and an allowed computer stay for the next sign-in.
        const id = s.device ?? newDevice();
        await updateDevices(journal.kv, Date.now(), (d) => {
          d.signedOut[id] = Math.max(Math.floor(Date.now() / 1000), issuedAt(s.exp), d.signedOut[id] ?? 0);
          if (d.list[id] && !d.list[id].print && !d.list[id].allowed) delete d.list[id];
        });
      }
      return noContent(setSession(req, "", 0));
    }
    return null;
  }

  /** The listed Origin, or null: APP_ORIGINS names the sites that serve this page from another host (the Vercel site
   * forwards /api/* to the Ample server, so Host here is the server's own, not the page's). Host and scheme must both
   * match a listed origin. */
  function allowedOrigin(o: string | null): URL | null {
    if (!o || !APP_ORIGINS.length) return null;
    try {
      const u = new URL(o);
      return APP_ORIGINS.some((a) => a.host === u.host && a.protocol === u.protocol) ? u : null;
    } catch {
      return null;
    }
  }

  /** The page's own address, as the browser gives it: a fingerprint belongs to one. Null when none was sent. */
  const pageOrigin = (req: Request) => (req.headers.get("origin") && sameOrigin(req) ? new URL(req.headers.get("origin")!).origin : null);

  /** Writes must come from this page: same origin when the browser sends one, or one listed in APP_ORIGINS. */
  function sameOrigin(req: Request): boolean {
    const o = req.headers.get("origin");
    if (!o) return true;
    if (allowedOrigin(o)) return true;
    try {
      const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || new URL(req.url).host;
      return new URL(o).host === host;
    } catch {
      return false;
    }
  }

  // ---------- Today: the scan's last runs, as it wrote them ----------

  /** Drops the request bodies and order ids from the executor's block of a run stored before the scan stopped placing
   * orders (new runs have none); the page shows plans, not payloads. */
  const slimRun = (r: FeedRow) => {
    const ex = (r.report as { execution?: { decisions?: Array<Record<string, unknown>>; previews?: Array<Record<string, unknown>> } | null } | undefined)?.execution;
    const strip = (d: Record<string, unknown>) => {
      const { request: _q, result: _r, ...rest } = d;
      return rest;
    };
    return ex ? { ...r, report: { ...r.report, execution: { ...ex, decisions: (ex.decisions ?? []).map(strip), previews: (ex.previews ?? []).map(strip) } } } : r;
  };

  const todayRuns = () => readRuns(journal.kv, 8);

  /** GET /api/radar/today?key=...&n=2: the scan's latest runs for the Claude radar routine, which can send a URL but
   * no header or cookie. Read only, keyed by RADAR_READ_KEY (off, 503, until it is set), never the site password. */
  async function radarToday(req: Request): Promise<Response> {
    const want = env.RADAR_READ_KEY?.trim();
    if (!want) return bad("Set RADAR_READ_KEY on the server to let the radar read the scans.", 503);
    if (req.method !== "GET") return bad("Method not allowed", 405);
    const url = new URL(req.url);
    if (!safeEqual(url.searchParams.get("key") ?? "", want)) return bad("Unauthorized", 401);
    const n = Math.min(8, Math.max(1, Math.floor(Number(url.searchParams.get("n")) || 2)));
    const { runs, source } = await todayRuns();
    return json({ readAt: new Date().toISOString(), source, runs: runs.slice(0, n).map(slimRun) });
  }

  /** The path asked for; /api/server?__path=/<path> is an old host's way of writing it. */
  function pathOf(url: URL): string {
    const p = url.searchParams.get("__path");
    if (p != null) return "/" + p.replace(/^\/+/, "");
    return url.pathname.replace(/^\/api\/server(?=\/|$)/, "") || "/";
  }

  /** The live stop of a plan's open trade on paper, for its page. Null when nothing is open or it can't be read. */
  async function planStop(id: string): Promise<number | null> {
    const p = (await goals.read(id)).plan;
    if (!p?.positionId) return null;
    const at = await screenCtx().then((c) => proprPositions(paperCtx(c), PAPER_ID)).catch(() => null);
    return ((at as { positions?: Array<{ position_id: string; stop: number | null }> } | null)?.positions ?? []).find((x) => x.position_id === p.positionId)?.stop ?? null;
  }

  /** What the screen's orders run on: the server's env with the desk's saved settings (its pause among them) on top. */
  async function screenCtx(): Promise<TradeCtx> {
    const s = await executorSettings(env, journal.kv);
    if (!s.env) throw new Refused(`${s.note}: nothing sent`);
    return { env: s.env, kv: journal.kv, journal: new AgentJournal(journal.kv), caller: { keyId: "screen", name: "You" }, ...(deps.agent?.fetch ? { fetch: deps.agent.fetch } : {}), ...(deps.agent?.now ? { now: deps.agent.now } : {}) };
  }

  async function route(req: Request): Promise<Response> {
    const path = pathOf(new URL(req.url));
    const method = req.method;
    if (!path.startsWith("/api/")) return bad("Not found: this server only answers /api/*", 404);
    if (method !== "GET" && !sameOrigin(req)) return bad("Cross-origin write refused", 403);

    if (method === "GET" && path === "/api/state") return json(await fullState(await freshen()));

    // ---------- Agent keys (src/core/auth.ts): the same create, list and revoke as `bun run agent key`, from the page ----------
    // His password session only. The plain key is in the create answer once and never stored or logged; a key that can
    // place trades (trade:execute) needs confirm_execute, so it is never made by a stray click.

    // ---------- Mandates and the exit record (src/desk/mandate.ts, exit-policy.ts): the Agents page ----------
    // The records the desk and the routine read. His session writes them, never an agent key; setting one takes the
    // fingerprint that switching to auto takes, ending one takes none.
    if (path === "/api/desk-rules" || path.startsWith("/api/desk-rules/")) {
      if (!owner(req)) return bad("Only your signed-in session can use mandates and exits (set APP_PASSWORD).", 403);
      const what = path.slice("/api/desk-rules/".length);
      const now = Date.now();
      if (method === "GET" && path === "/api/desk-rules") {
        const [mandates, modes, state, stopped, exits] = await Promise.all([readMandates(journal.kv), readModes(journal.kv), readInboxState(journal.kv), stoppedWhy(journal.kv, env as Record<string, string | undefined>), readExitPolicy(journal.kv)]);
        return json({ mandates: viewMandates(mandates, modes, state.accounts, { now, at: state.at, stopped }), accounts: state.accounts.map((a) => ({ id: a.id, label: a.label })), exits: exits && { ...exits, current: isCurrent(exits, now) } });
      }
      const { fingerprint, account, ...sent } = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const id = String(account ?? "");
      if (method === "PUT") {
        const no = await prints.check(req, session(req)?.device ?? null, rulesAct(what, { ...sent, account: id }), fingerprint);
        if (no) return no;
      }
      try {
        if (what === "mandate" && method === "PUT") await setMandate(journal.kv, id, sent, now);
        else if (what === "mandate" && method === "DELETE") await endMandate(journal.kv, id);
        else if (what === "exits" && method === "PUT") await setExitPolicy(journal.kv, sent as Record<string, string>, now);
        else if (what === "exits" && method === "DELETE") await endExitPolicy(journal.kv, now);
        else return bad("Not found", 404);
      } catch (e) {
        return bad(e instanceof Error ? e.message : String(e));
      }
      return json({ saved: true });
    }

    if (path === "/api/agent-keys" || path.startsWith("/api/agent-keys/")) {
      if (!owner(req)) return bad("Only your signed-in session can manage agent keys (set APP_PASSWORD).", 403);
      const keys = new KeyStore(journal.kv);
      /** A key is tied only to an account the desk lists now, or to paper. */
      const listed = async (account: string) => {
        if (account === PAPER_ID) return;
        const r = await deskAccounts();
        const ids = [...r.accounts, ...(r.exitOnly ?? [])].map((a) => a.id);
        if (!ids.includes(account)) throw new Error(ids.length || !r.error ? `account ${account} is not one the desk lists (${[...ids, "paper"].join(", ")})` : `the accounts can't be read now, so the key was not tied: ${r.error}`);
      };
      // A key that can trade takes the fingerprint to be made or to be let do more. Pausing, tightening and revoking never do.
      const pressed = (act: Act, answer: unknown) => prints.check(req, session(req)?.device ?? null, act, answer);
      // journal:write counts: it can arm a setup, and a second such key can write the read that lets an auto account take it.
      const reaches = (scopes: readonly string[]) => scopes.includes("trade:execute") || scopes.includes("journal:write");
      const trades = (k: KeyView) => !k.revoked_at && reaches(k.scopes);
      if (method === "GET" && path === "/api/agent-keys") {
        const [list, paused] = await Promise.all([keys.list(), keys.paused()]);
        return json({ keys: list.reverse(), scopes: SCOPES, paused, routine: routineOn(env), results: await keyResults(journal.kv).catch(() => null) });
      }
      if (method === "POST" && path === "/api/agent-keys") {
        const b = ((await req.json().catch(() => null)) ?? {}) as { name?: unknown; scopes?: unknown; confirm_execute?: unknown; account?: unknown; fingerprint?: unknown };
        // As the key will hold them, so " trade:execute" is the scope it becomes.
        const scopes = Array.isArray(b.scopes) ? b.scopes.map((s) => String(s).trim()) : [];
        if (scopes.includes("trade:execute") && b.confirm_execute !== true) return bad("A key with trade:execute can place real orders: confirm it on the page first.");
        let made: Awaited<ReturnType<KeyStore["create"]>>;
        try {
          const account = accountFor(scopes, b.account);
          if (account) await listed(account);
          if (reaches(scopes)) {
            const no = await pressed(agentKeyAct("create", String(b.name ?? ""), scopes, account), b.fingerprint);
            if (no) return no;
          }
          made = await keys.create(String(b.name ?? ""), scopes, account);
        } catch (e) {
          return bad(e instanceof Error ? e.message : String(e));
        }
        await auditKeyChange(journal.kv, "web", "key_create", made.record);
        return json(made, 201);
      }
      const tie = /^\/api\/agent-keys\/([0-9a-f]{10})\/account$/.exec(path);
      if (method === "POST" && tie) {
        const b = ((await req.json().catch(() => null)) ?? {}) as { account?: unknown; fingerprint?: unknown };
        try {
          const account = checkAccount(b.account);
          await listed(account);
          if ((await keys.list()).some((k) => k.id === tie[1] && trades(k))) {
            const no = await pressed(agentKeyAct("account", tie[1], account), b.fingerprint);
            if (no) return no;
          }
          await auditKeyChange(journal.kv, "web", "key_account", await keys.tie(tie[1]!, account));
        } catch (e) {
          return bad(e instanceof Error ? e.message : String(e));
        }
        return json({ keys: (await keys.list()).reverse() });
      }
      // A pause and the limits act on the key's next call (src/agent/api.ts); orders already out are not touched.
      const many = /^\/api\/agent-keys\/(all|routine)\/(pause|resume)$/.exec(path);
      if (method === "POST" && many) {
        const what = many[1] as "all" | "routine";
        const on = many[2] === "pause";
        // The routine's own key never holds trade:execute, and a key paused by itself stays paused.
        if (!on && what === "all" && (await keys.list()).some((k) => trades(k) && !k.paused_at)) {
          const no = await pressed(agentKeyAct("resume", "all"), ((await req.json().catch(() => null)) as { fingerprint?: unknown } | null)?.fingerprint);
          if (no) return no;
        }
        const paused = await keys.pauseMany(what, on);
        const who = { id: what, name: what === "all" ? null : "the research routine" };
        await auditKeyChange(journal.kv, "web", what === "all" ? (on ? "keys_pause" : "keys_resume") : on ? "key_pause" : "key_resume", who);
        return json({ keys: (await keys.list()).reverse(), paused });
      }
      const one = /^\/api\/agent-keys\/([0-9a-f]{10})\/(pause|resume|limits)$/.exec(path);
      if (method === "POST" && one) {
        const act = one[2]!;
        try {
          const b = ((await req.json().catch(() => null)) ?? {}) as { limits?: unknown; fingerprint?: unknown };
          const limits = act === "limits" ? cleanLimits(b.limits, deps.agent?.now?.()) : undefined;
          const was = act === "pause" ? undefined : (await keys.list()).find((k) => k.id === one[1] && trades(k));
          if (was && (act === "resume" || loosensLimits(was.limits, limits))) {
            const no = await pressed(agentKeyAct(act, was.id, limits), b.fingerprint);
            if (no) return no;
          }
          const rec = act === "limits" ? await keys.setLimits(one[1]!, await withBudget(journal.kv, one[1]!, limits, deps.agent?.now?.())) : await keys.pause(one[1]!, act === "pause");
          await auditKeyChange(journal.kv, "web", act === "limits" ? "key_limits" : act === "pause" ? "key_pause" : "key_resume", rec);
        } catch (e) {
          return bad(e instanceof Error ? e.message : String(e));
        }
        return json({ keys: (await keys.list()).reverse(), paused: await keys.paused(), results: await keyResults(journal.kv).catch(() => null) });
      }
      const m = /^\/api\/agent-keys\/([0-9a-f]{10})\/revoke$/.exec(path);
      if (method === "POST" && m) {
        const rec = (await keys.list()).find((k) => k.id === m[1]);
        if (!(await keys.revoke(m[1]!))) return bad(rec ? "That key is already revoked." : "No such key.", 404);
        await auditKeyChange(journal.kv, "web", "key_revoke", rec!);
        return json({ keys: (await keys.list()).reverse() });
      }
      return bad("Not found", 404);
    }

    if (path === "/api/agent-activity") {
      if (!owner(req)) return bad("Only your signed-in session can read what the agents did (set APP_PASSWORD).", 403);
      if (method !== "GET") return bad("Not found", 404);
      const q = new URL(req.url).searchParams;
      return json(await readActivity(journal.kv, { agent: q.get("agent"), refused: q.get("refused") === "1", cursor: q.get("cursor") }));
    }

    if (path === "/api/exchange-keys" || path.startsWith("/api/exchange-keys/")) {
      if (!owner(req)) return bad("Only your signed-in session can manage exchange keys (set APP_PASSWORD).", 403);
      if (!exchangeKeys) return bad("Exchange keys are kept by the server (bun run server), not by this process.", 503);
      const what = path.slice("/api/exchange-keys/".length) || "save";
      if (method !== "GET" && what !== "check") {
        const b = ((await req.clone().json().catch(() => null)) ?? {}) as Record<string, unknown>;
        const no = await prints.check(req, session(req)?.device ?? null, keyAct(what, b.key, b.provider), b.fingerprint);
        if (no) return no;
      }
      return exchangeKeys(req, path);
    }

    // ---------- The signed-in devices (src/devices/routes.ts), and alerts on this phone (src/push/routes.ts) ----------
    const alerts = phones && (path === "/api/phone" || path.startsWith("/api/phone/"));
    if (alerts || (devices && (path === "/api/devices" || path.startsWith("/api/devices/")))) {
      const me = session(req);
      if (!me) return bad("Only your signed-in session can do this (set APP_PASSWORD).", 403);
      if (!me.device || !known?.list[me.device]) return bad("Reload the page and try again.", 409);
      if (alerts) return phones(req, path, me.device);
      const res = await devices!(req, path, { id: me.device, signedInAt: issuedAt(me.exp) * 1000, origin: pageOrigin(req) });
      if (res.ok && path === `/api/devices/${me.device}/remove`) for (const name of [SESSION_COOKIE, DEVICE_COOKIE]) res.headers.append("set-cookie", setSession(req, "", 0, name));
      return res;
    }

    if (method === "GET" && path === "/api/today") {
      const { runs, source } = await todayRuns();
      return json({ runs: runs.map(slimRun), source, settings: (await journal.kv.get("desk:settings")) ?? null });
    }

    if (method === "PUT" && path === "/api/desk-settings") {
      // The trade mode is not a desk setting any more: it is per account (PUT /api/desk-modes, src/engine/modes.ts).
      const raw = (await req.json()) as Record<string, unknown> | null;
      const doc = { settings: cleanDeskSettings(raw), updatedAt: new Date().toISOString() };
      await journal.kv.set("desk:settings", doc);
      return json({ settings: doc });
    }

    // Who does Claude's work here: the API first, the routine only or the API only (src/ask/backend.ts). His session only:
    // no agent key reaches it, and it is nothing the desk's decider or an order reads.
    if (path === "/api/ai-settings") {
      if (method === "PUT") {
        const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!isAiChoice(b?.choice)) return bad(`choice must be one of: ${AI_CHOICES.join(", ")}`);
        await journal.kv.set(AI_CHOICE_KEY, b.choice);
      } else if (method !== "GET") return bad("Method not allowed", 405);
      return json({ choice: await aiChoice(), api: !!apiKey(env), routine: canAsk(env) });
    }

    // ---------- Propr approvals: orders the executor proposed in approval mode (src/exec/approvals.ts) ----------

    if (method === "GET" && path === "/api/propr/proposals") {
      // Conditional (src/journal/etag.ts): the queue's version (read before the queue) and every account's mode (read
      // first: the first read migrates the older homes of the mode into the store); valid until the next pending
      // proposal expires.
      const now = Date.now();
      const modes = await readModes(journal.kv);
      const ver = await journal.kv.version(PROPOSALS_KEY);
      const tag = ["proposals", ver, JSON.stringify(modes), buildId(env)];
      const hit = notModified(req, tag, now);
      if (hit) return hit;
      const items = (await new ProposalStore(journal.kv).list(now)).map((p) => {
        if (p.source !== "executor") return p;
        const { features: _f, ...rest } = p as typeof p & { features?: unknown };
        return rest;
      });
      const until = nextAfter(items.map((p) => (p.status === "pending" ? Date.parse(p.expires) : null)), now);
      return withEtag(json({ modes, items }), tag, until);
    }

    // ---------- Orders and positions from the screen (src/orders/screen.ts): nothing here sends, it records or proposes ----------

    if (/^\/api\/(orders|positions)(\/|$)/.test(path)) {
      if (!owner(req)) return bad("Sign in first: only your own session can do this.", 401);
      const r = await screenOrders(req, path, screenCtx);
      if (r) return r;
    }

    const prm = /^\/api\/propr\/proposals\/([A-Za-z0-9-]+)\/(approve|reject)$/.exec(path);
    if (prm && method === "POST") {
      const [, id, act] = prm as unknown as [string, string, "approve" | "reject"];
      const store = new ProposalStore(journal.kv);
      if (act === "reject") {
        const r = await store.mutate((l) => claimProposal(l, id, "rejected", Date.now()));
        return "error" in r ? bad(r.error, r.status) : json({ proposal: r.item });
      }
      if (!owner(req)) return bad("Only your signed-in session can approve an order (set APP_PASSWORD).", 403);
      // The fingerprint comes first and is for this order with these numbers (src/devices/fingerprint.ts).
      const waiting = claimProposal(await store.list(Date.now()), id, "sending", Date.now());
      if ("error" in waiting) return bad(waiting.error, waiting.status);
      const no = await prints.check(req, session(req)?.device ?? null, approveAct(waiting.item), ((await req.json().catch(() => null)) as { fingerprint?: unknown } | null)?.fingerprint);
      if (no) return no;
      const claimed = await store.mutate((l) => claimProposal(l, id, "sending", Date.now()));
      if ("error" in claimed) return bad(claimed.error, claimed.status);
      const p = claimed.item;
      let out: Pick<Proposal, "status" | "reasons" | "result">;
      let execution: unknown = null;
      let retry = false;
      try {
        if (p.source === "engine") {
          // An engine proposal: its intent is evaluated again on that account read fresh (or its last good snapshot),
          // against every other active account (the hedge and same-coin rules), and only an accepted decision is sent
          // (src/engine/approve.ts).
          const f = deps.engine?.fetch ?? deps.agent?.fetch ?? deps.scanJob?.fetch ?? fetch;
          const now = deps.engine?.now ?? deps.agent?.now ?? Date.now;
          const settings = await executorSettings(env, journal.kv);
          if (!settings.env) out = { status: "refused", reasons: [`${settings.note}: nothing sent`] };
          else {
            const a = await approveEngineProposal(p, {
              state: deps.engine?.state ?? liveDeps(settings.env, journal.kv, { fetch: f }),
              env: settings.env,
              kv: journal.kv,
              client: deps.engine && "client" in deps.engine ? (deps.engine.client ?? null) : orderClientOf(env, f, journal.kv),
              manual: queueManualSend(journal.kv, now),
              now,
              mid: deps.engine?.mid ?? (async (coin) => (await hlMids(f))[coin] ?? null),
              book: (coin) => hlBook(coin, f),
            });
            execution = a.execution;
            out = { status: a.status, reasons: a.reasons, ...(a.result ? { result: a.result } : {}) };
            if (a.retryable) retry = true;
            // An agent ladder the owner approved: the journal draft the live ladder writes (src/core/ladder.ts). The orders are
            // out by now, so a journal failure changes nothing about the approval.
            if (a.status === "placed" && p.origin?.agent && !p.intent.algo && a.execution?.decision?.accepted) {
              try {
                const one = agentResponse(p.intent, [{ accountId: p.accountId, ...(p.label ? { label: p.label } : {}), mode: "auto", decision: a.execution.decision, result: a.execution }]).accounts[0];
                if (one?.plan) await writeLadderDraft(new AgentJournal(journal.kv), { symbol: p.coin, side: p.side, reason: p.intent.reason }, one, Date.now(), p.origin.agent);
              } catch (e) {
                console.error(`approved agent ladder placed without a journal entry (${e instanceof Error ? e.message : String(e)}): ${p.accountId}`);
              }
            }
          }
        } else if (p.source === "change") {
          out = await approveChange(p, await screenCtx());
        } else {
          // Queued by the scan's executor or the agent's ladder before the execution engine took over: its sizing and
          // checks are not the engine's, so it is never sent as it stands.
          out = { status: "refused", reasons: [`queued by the ${p.source === "agent" ? "agent API" : "scan executor"} before the execution engine took over: nothing sent. Resubmit the idea (propr_place_ladder, or the desk) and approve the engine's proposal instead`] };
        }
      } catch (e) {
        out = { status: "failed", reasons: [`the approval run stopped: ${e instanceof Error ? e.message : String(e)}. Check the Propr account.`] };
      }
      // Refused for a reason that is not about the trade (no live price): back to pending, to be approved again.
      const done = await store.mutate((l) => (retry ? backToPending(l, id, out.reasons) : finishProposal(l, id, out, Date.now())));
      return json({ proposal: "error" in done ? null : done.item, execution });
    }

    if (method === "POST" && path === "/api/gate") {
      const b = (await req.json()) as Record<string, unknown>;
      const { draft, filled, missing } = toDraft(b);
      if (!draft) return json({ draft: filled, missing, gate: null });
      return json({ draft: filled, missing, gate: gateFor(await journal.read(), await journal.meta(), draft) });
    }

    // ---------- Plans: an order is only ever a written plan that passed the calm checks ----------

    if (method === "POST" && path === "/api/plans/check") {
      const p = parsePlanInput((await req.json().catch(() => ({}))) as Record<string, unknown>);
      const now = Date.now();
      const d = await journal.read();
      return json({ checks: planChecks(d, await journal.meta(), await readCooldown(journal.kv, now), p, now, await thesesNow(d)) });
    }

    if (method === "POST" && path === "/api/plans") {
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const p = parsePlanInput(b);
      const now = Date.now();
      const meta = await journal.meta();
      const cd = await readCooldown(journal.kv, now);
      const theses = await thesesNow();
      // Checked and saved in one change, so two quick taps can't both pass.
      const plan = await journal.update((d) => {
        const checks = planChecks(d, meta, cd, p, now, theses);
        const plan: Plan = {
          id: newId(),
          created: new Date(now).toISOString(),
          account: p.account,
          pair: p.pair,
          side: p.side,
          ladder: p.ladder,
          stop: p.stop,
          target: p.target,
          ...(p.targets ? { targets: p.targets, restByHand: p.restByHand } : {}),
          ...(typeof b.group === "string" && /^[\w-]{8,64}$/.test(b.group) ? { group: b.group } : {}),
          note: typeof b.note === "string" ? b.note.slice(0, 500) : "",
          status: b.place === true ? (checks.ok ? "placed" : "refused") : "draft",
          trade_id: null,
          checks,
          ...NO_RESEARCH,
        };
        if (plan.status === "placed") {
          const t = tradeFromPlan(plan, checks, b.filled === true, now);
          d.trades.push(t);
          plan.trade_id = t.id;
        }
        d.plans.push(plan);
        return plan;
      });
      return json({ plan, saved: plan.status, state: await fullState() });
    }

    const plm = /^\/api\/plans\/([A-Za-z0-9]+)(\/place|\/research)?$/.exec(path);
    if (plm) {
      const [, id, sub] = plm as unknown as [string, string, string | undefined];
      const place = sub === "/place";
      const missing = Symbol("missing");
      // Research this plan once (src/research/plan.ts). Advice only: never a block, never changes the checks.
      if (sub === "/research") {
        if (method !== "POST") return bad("Method not allowed", 405);
        if (!(await journal.read()).plans.some((x) => x.id === id)) return bad("No such plan", 404);
        const w = await who();
        if (w.first === "off") return aiOff(w);
        const askPlan = async () => {
          const p = (await journal.read()).plans.find((x) => x.id === id);
          if (!p) return bad("No such plan", 404);
          const block = researchBlocked(p, askNow());
          if (block) return bad(block.error, block.status);
          return askRoutine("plan", { subject: id, input: id }, async () => ({ state: await fullState() }));
        };
        if (w.first === "routine") return askPlan();
        const out = await researchPlan(id, { env, journal, readRegimeFn: readR, ...(researchDeps ?? {}), fallback: w.fallback }, Date.now());
        if (out.kind === "missing") return bad("No such plan", 404);
        if (out.kind === "blocked") return bad(out.error, out.status);
        if (out.kind === "failed" && out.handOver) return askPlan();
        if (out.kind === "failed") return json({ error: out.error, plan: out.plan, state: await fullState() }, 502);
        return json({ plan: out.plan, research: out.plan.research, state: await fullState() });
      }
      if (method === "DELETE" && !sub) {
        const r = await journal.update((d) => {
          const x = d.plans.find((y) => y.id === id);
          if (!x) return missing;
          if (x.status === "placed") return "A placed plan stays in the journal.";
          d.plans = d.plans.filter((y) => y.id !== id);
          return null;
        });
        if (r === missing) return bad("No such plan", 404);
        if (typeof r === "string") return bad(r);
        return json({ state: await fullState() });
      }
      if (method === "POST" && place) {
        const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const now = Date.now();
        const meta = await journal.meta();
        const cd = await readCooldown(journal.kv, now);
        const theses = await thesesNow();
        const r = await journal.update((d) => {
          const x = d.plans.find((y) => y.id === id);
          if (!x) return missing;
          if (x.status === "placed") return "This plan is already placed.";
          const checks = planChecks(d, meta, cd, { account: x.account, pair: x.pair, side: x.side, ladder: x.ladder, stop: x.stop, target: x.target, targets: x.targets, restByHand: x.restByHand }, now, theses);
          x.checks = checks;
          if (!checks.ok) {
            x.status = "refused";
            return structuredClone(x);
          }
          const t = tradeFromPlan(x, checks, b.filled === true, now);
          d.trades.push(t);
          x.status = "placed";
          x.trade_id = t.id;
          return structuredClone(x);
        });
        if (r === missing) return bad("No such plan", 404);
        if (typeof r === "string") return bad(r);
        return json({ plan: r, saved: r.status, state: await fullState() });
      }
      return bad("Method not allowed", 405);
    }

    if (method === "POST" && path === "/api/trades") {
      const b = (await req.json()) as Record<string, unknown>;
      const { draft, filled, missing } = toDraft(b);
      if (!draft) return bad(`Missing ${missing.join(" and ")}`);
      let kind = String(b.kind || "open");
      if (!["open", "planned", "attempt", "override"].includes(kind)) return bad("Unknown kind");
      // "I already entered it" is a fact, not an order, but it still needs a stop.
      if (kind === "override" && !stopValid(draft.side, [{ price: draft.entry, size: 1 }], draft.stop)) return bad("An entry logged against the gate still needs a stop on the right side of the entry.");
      const meta = await journal.meta();
      const now = Date.now();
      const cd = await readCooldown(journal.kv, now);
      const theses = await thesesNow();
      const t = await journal.update((d) => {
        // Gated against the journal as saved, inside the same change, so two quick taps can't both slip through.
        const g = gateFor(d, meta, draft, now);
        const m = g.per[draft.account];
        // The calm checks too, with the single entry as a one-rung ladder sized at the risk given or the cap, so this
        // form can't route around a written plan.
        const dist = draft.stop != null ? Math.abs(draft.entry - draft.stop) : 0;
        const accountSize = context(d, meta, now).stats[draft.account].size;
        const units = dist > 0 ? (accountSize * m.risk) / 100 / dist : 1;
        const calm = planChecks(d, meta, cd, { account: draft.account, pair: draft.pair, side: draft.side, ladder: [{ price: draft.entry, size: units }], stop: draft.stop, target: draft.target, leverage: draft.leverage }, now, theses);
        if ((kind === "open" || kind === "planned") && (!m.go || !calm.ok)) kind = "attempt";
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
          gate: { ...stamp(g, draft.account, kind === "override", "app", now), ...(calm.ok ? {} : { verdict: "block" as const, reasons: calm.blocks.slice(0, 12) }) },
        };
        d.trades.push(t);
        return t;
      });
      return json({ saved: t.status, id: t.id, state: await fullState() });
    }

    const tm = /^\/api\/trades\/([A-Za-z0-9]+)(?:\/(fill|close|cancel|edit))?$/.exec(path);
    if (tm) {
      const [, id, act] = tm;
      const missing = Symbol("missing");
      const find = (d: JournalData) => d.trades.find((y) => y.id === id);
      if (method === "DELETE" && !act) {
        const ok = await journal.update((d) => {
          if (!find(d)) return false;
          d.trades = d.trades.filter((x) => x.id !== id);
          return true;
        });
        return ok ? json({ state: await fullState() }) : bad("No such trade", 404);
      }
      if (method !== "POST") return bad("Method not allowed", 405);
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const now = Date.now();
      if (act === "fill") {
        const meta = await journal.meta();
        const r = await journal.update((d) => {
          const x = find(d);
          if (!x) return missing;
          if (x.status !== "planned") return "Only a planned trade can be filled";
          const g = gateFor(d, meta, { account: x.account, pair: x.pair, side: x.side, entry: x.entry!, stop: x.stop, target: blendedTarget(x.entry!, x.targets, x.target), risk_pct: x.risk_pct, leverage: x.leverage }, now);
          const s = stamp(g, x.account, !g.per[x.account].go, "app", now);
          x.status = "open";
          x.opened = new Date(now).toISOString();
          x.gate = s;
          return { blocked: !g.per[x.account].go, reasons: s.reasons };
        });
        if (r === missing) return bad("No such trade", 404);
        if (typeof r === "string") return bad(r);
        return json({ ...r, state: await fullState() });
      }
      if (act === "close") {
        const exit = parseNum(b.exit);
        const resPct = b.result_pct != null && b.result_pct !== "" ? parseNum(b.result_pct) : NaN;
        const resUsd = b.result_usd != null && b.result_usd !== "" ? parseNum(b.result_usd) : NaN;
        if (!Number.isFinite(exit) && !Number.isFinite(resPct) && !Number.isFinite(resUsd)) return bad("Give the exit price or the result");
        const r = await journal.update((d) => {
          const x = find(d);
          if (!x) return missing;
          if (x.status !== "open") return "Only an open trade can be closed";
          const size = { ...ACCOUNT_DEFAULT[x.account], ...d.accounts[x.account] }.size;
          x.status = "closed";
          x.exit = Number.isFinite(exit) ? exit : null;
          x.result_pct = Number.isFinite(resPct) ? resPct : Number.isFinite(resUsd) ? Math.round((resUsd / size) * 100 * 1000) / 1000 : null;
          x.closed = new Date(now).toISOString();
          return null;
        });
        if (r === missing) return bad("No such trade", 404);
        if (typeof r === "string") return bad(r);
        // A loss starts the cooldown (fullState would catch it too; this makes the write explicit).
        await reconcile(await journal.read(), now);
        return json({ state: await fullState() });
      }
      if (act === "cancel" || act === "edit") {
        const ok = await journal.update((d) => {
          const x = find(d);
          if (!x) return false;
          // Edit is notes only: prices and risk are what the gate judged, so they stay as logged.
          if (act === "cancel") x.status = "cancelled";
          else x.note = String(b.note ?? "").slice(0, 500);
          return true;
        });
        return ok ? json({ state: await fullState() }) : bad("No such trade", 404);
      }
    }

    if (method === "PUT" && path === "/api/limits") {
      const b = await req.json();
      const res = await journal.update((d) => {
        const r = saveLimits(d.gate, b, Date.now());
        d.gate = r.doc;
        return r.applied;
      });
      return json({ applied: res, state: await fullState() });
    }

    const am = /^\/api\/accounts\/(breakout|propr)$/.exec(path);
    if (am && method === "PUT") {
      const id = am[1] as AcctId;
      const b = (await req.json()) as Partial<Account>;
      await journal.update((d) => {
        const a = { ...ACCOUNT_DEFAULT[id], ...d.accounts[id] };
        const size = parseNum(b.size);
        if (Number.isFinite(size) && size >= 1000 && size <= 500_000) a.size = size;
        if (b.plan && DD[b.plan]) a.plan = b.plan;
        const split = parseNum(b.split);
        if (Number.isFinite(split) && split >= 50 && split <= 100) a.split = split;
        if (b.stage === "eval" || b.stage === "passed" || b.stage === "funded") a.stage = b.stage;
        if (b.since === null || (typeof b.since === "string" && Number.isFinite(Date.parse(b.since)))) a.since = b.since;
        // The firm's own rules for this account. Empty or null goes back to the plan's default; out of range is ignored.
        for (const [k, lo, hi] of [["target_pct", 1, 100], ["floor_pct", 0.5, 50], ["daily_pct", 0.5, 50]] as const) {
          const v = (b as Record<string, unknown>)[k];
          if (v === undefined) continue;
          if (v === null || v === "") a[k] = null;
          else {
            const n = parseNum(v);
            if (Number.isFinite(n) && n >= lo && n <= hi) a[k] = n;
          }
        }
        d.accounts[id] = a;
      });
      return json({ state: await fullState() });
    }

    if (method === "POST" && path === "/api/payouts") {
      const b = (await req.json()) as Record<string, unknown>;
      const net = parseNum(b.net_usd);
      const account = b.account === "breakout" ? "breakout" : "propr";
      if (!Number.isFinite(net) || net <= 0) return bad("Net payout in USD");
      const date = typeof b.date === "string" && Number.isFinite(Date.parse(b.date)) ? b.date : new Date().toISOString();
      await journal.update((d) => void d.payouts.push({ id: newId(), date, account, net_usd: net, note: String(b.note ?? "").slice(0, 200) }));
      return json({ state: await fullState() });
    }
    const pm = /^\/api\/payouts\/([A-Za-z0-9]+)$/.exec(path);
    if (pm && method === "DELETE") {
      await journal.update((d) => void (d.payouts = d.payouts.filter((p) => p.id !== pm[1])));
      return json({ state: await fullState() });
    }

    if (method === "POST" && path === "/api/propr/sync") {
      if (!proprOn) return bad("PROPR_API_KEY is not set on the server");
      return json({ state: await fullState(await freshen(true)) });
    }

    // ---------- Branches: allocation strategies replayed on daily candles ----------

    if (path === "/api/branches" && method === "GET") return json(await branches.list());
    if (path === "/api/branches" && method === "POST") {
      const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const name = branchName(b?.name);
      if (!name) return bad("Give the branch a name");
      const c = parseBranchConfig(b?.config);
      if (!c.ok) return bad(c.error);
      return json(await branches.create(name, normalizeCoins(c.config)), 201);
    }
    // The desk's agent (src/say/agent.ts): the owner's words in, an answer and the steps it did on paper or planned out.
    if (path === "/api/desk-agent") {
      if (method !== "POST") return bad("Method not allowed", 405);
      const w = await who();
      if (w.first === "off") return aiOff(w);
      const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const turns = parseTurns(b?.messages);
      if ("error" in turns) return bad(turns.error);
      const account = typeof b?.account === "string" ? b.account.trim() : "";
      const id = typeof b?.request_id === "string" ? b.request_id.trim() : "";
      if (!account) return bad("account: which account this is for");
      if (!id || id.length > 64) return bad("request_id: one per question, so a repeat never acts twice");
      try {
        return await apiOrRoutine(w, async () => {
          const call = researchDeps?.messagesStream ?? sdkStream(apiKey(env)!, { kv: journal.kv, env });
          return json(await runDesk(turns, { account, hands: deskHands(desk, { id, account, words: turns.at(-1)!.text, said: saidIn(turns) }), call, model: deskModel(env), now: Date.now }));
        }, () => askRoutine("desk", { subject: "desk", question: turns.at(-1)!.text, input: { turns, account } }));
      } catch (e) {
        if (e instanceof LlmCapError) return bad(e.message, 429);
        if (e instanceof ResearchError) return bad(e.message, 502);
        throw e;
      }
    }
    // Simulate chat: Claude turns his words into branch configs and explains the replays (src/branches/chat.ts).
    if (path === "/api/branches/chat") {
      if (method !== "POST") return bad("Method not allowed", 405);
      const w = await who();
      if (w.first === "off") return aiOff(w);
      const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const turns = parseTurns(b?.messages);
      if ("error" in turns) return bad(turns.error);
      try {
        return await apiOrRoutine(w, async () => {
          const call = researchDeps?.messagesStream ?? sdkStream(apiKey(env)!, { kv: journal.kv, env });
          return json(await simChat(turns, { call, model: researchModel(env), loadCandles: candleLoader(), now: Date.now }));
        }, () => askRoutine("simulate", { question: turns.at(-1)!.text, input: turns }));
      } catch (e) {
        if (e instanceof LlmCapError) return bad(e.message, 429);
        if (e instanceof ResearchError) return bad(e.message, 502);
        throw e;
      }
    }
    // Calendar view: one branch (a saved one or a 2025 backtest one) replayed January 2025 to today
    // (src/branches/calendar.ts). GET lists the branches it can show; POST { id } runs one. Nothing is saved.
    if (path === "/api/branches/calendar") {
      const saved = async (): Promise<CalendarSource[]> =>
        (await branches.list()).flatMap((b) => {
          const c = parseBranchConfig(b.config);
          return c.ok ? [{ id: b.id, name: b.name, source: "saved" as const, config: c.config }] : [];
        });
      const all = async () => [...backtestBranches(), ...(await saved())];
      if (method === "GET") return json((await all()).map(({ id, name, source, config }) => ({ id, name, source, startDate: config.startDate, endDate: config.endDate ?? null })));
      if (method !== "POST") return bad("Method not allowed", 405);
      const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const src = (await all()).find((x) => x.id === b?.id);
      if (!src) return bad("No such branch", 404);
      const now = Date.now();
      const config = windowConfig(src.config, now);
      if (Date.parse(config.startDate) > now) return bad(`This branch starts ${config.startDate}, after today`, 422);
      const { candles, notes } = await candleLoader()(config, now);
      try {
        return json(calendarPayload(src, config, runBranch(config, candles, now), notes, now));
      } catch (e) {
        if (e instanceof NoPriceDataError) return bad(e.message, 422);
        throw e;
      }
    }
    // Cash out: one perp trade at several sizes and leverages, marked to market against what the day's volume would have
    // let through (src/branches/liquidity.ts). Nothing is saved.
    if (path === "/api/branches/liquidity") {
      if (method !== "POST") return bad("Method not allowed", 405);
      const now = Date.now();
      const input = parseLiquidityInput(await req.json().catch(() => null), now);
      if (!input.ok) return bad(input.error);
      try {
        return json(await liquidityRuns(input.input, { loadCandles: candleLoader(), store: journal.kv, fetchFn: deps.liquidityFetch, now }));
      } catch (e) {
        if (e instanceof NoPriceDataError || e instanceof NoVenueError) return bad(e.message, 422);
        throw e;
      }
    }
    const bm = /^\/api\/branches\/([A-Za-z0-9]+)(\/run)?$/.exec(path);
    if (bm) {
      const [, id, run] = bm as unknown as [string, string, string | undefined];
      if (run) {
        if (method !== "POST") return bad("Method not allowed", 405);
        const br = await branches.get(id);
        if (!br) return bad("No such branch", 404);
        const c = parseBranchConfig(br.config);
        if (!c.ok) return bad(`Stored config is invalid: ${c.error}`, 422);
        const now = Date.now();
        const { candles, notes } = await candleLoader()(c.config, now);
        let result;
        try {
          result = runBranch(c.config, candles, now);
        } catch (e) {
          if (e instanceof NoPriceDataError) return bad(e.message, 422);
          throw e;
        }
        const out = { computed_at: new Date(now).toISOString(), result, notes };
        // Saved only if the branch wasn't edited while it ran.
        if ((await branches.get(id))?.updated_at === br.updated_at) await branches.saveResult(id, out);
        return json(out);
      }
      if (method === "GET") {
        const [br, last] = await Promise.all([branches.get(id), branches.result(id)]);
        return br ? json({ ...br, result: last }) : bad("No such branch", 404);
      }
      if (method === "PUT") {
        const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const patch: { name?: string; config?: ReturnType<typeof normalizeCoins> } = {};
        if (b?.name !== undefined) {
          const name = branchName(b.name);
          if (!name) return bad("Give the branch a name");
          patch.name = name;
        }
        if (b?.config !== undefined) {
          const c = parseBranchConfig(b.config);
          if (!c.ok) return bad(c.error);
          patch.config = normalizeCoins(c.config);
        }
        const br = await branches.update(id, patch);
        return br ? json(br) : bad("No such branch", 404);
      }
      if (method === "DELETE") return (await branches.remove(id)) ? json({ ok: true }) : bad("No such branch", 404);
      return bad("Method not allowed", 405);
    }

    // ---------- Thesis ledger (docs/THESIS.md): one living thesis per subject; the operator's routes ----------

    if (path === "/api/thesis" || path.startsWith("/api/thesis/")) {
      const parts = path.split("/").slice(3).map(decodeURIComponent);
      try {
        // Without Vercel's rewrite parameter (pathOf), which the strict listing would refuse.
        // The reads are conditional (src/journal/etag.ts): the journal's and the ledger's versions, read before the
        // documents; the legacy migration runs only on a miss, and only when the journal moved.
        if (method === "GET" && parts.length === 0) {
          const args = Object.fromEntries([...new URL(req.url).searchParams].filter(([k]) => k !== "__path"));
          const { jv, parts: tag } = await ledger.listTag(args);
          const t = [...tag, buildId(env)];
          return notModified(req, t) ?? withEtag(json(await ledger.list(args, jv)), t);
        }
        if (method === "GET" && parts.length === 2) {
          const { jv, parts: tag } = await ledger.readTag(parts[0], parts[1]);
          const t = [...tag, buildId(env)];
          return notModified(req, t) ?? withEtag(json(await ledger.read(parts[0], parts[1], jv)), t);
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "revise") {
          const r = await ledger.revise(parts[0], parts[1], await req.json().catch(() => null), "operator");
          return json(r, r.created ? 201 : 200);
        }
        if (method === "POST" && parts.length === 2 && parts[1] === "close") return json(await ledger.close(parts[0], await req.json().catch(() => null)));
      } catch (e) {
        const t = thesisErrorResponse(e);
        if (t) return json(t.body, t.status);
        throw e;
      }
      return bad("Not found", 404);
    }

    // ---------- Radar signals: the watch's queue (src/watch/queue.ts), the same calls as GET/POST /api/v1/signals ----------

    // Conditional (src/journal/etag.ts): the queue's version (one HGET, before the queue), the query, the UTC day, the
    // stale line and the cap; a poll with nothing new answers 304 without reading the queue.
    if (path === "/api/signals" && method === "GET") {
      const cap = wakeConfig(env).attentionCap;
      const stale = deps.server?.stale ? deps.server.stale() : undefined;
      const tag = ["signals", await journal.kv.version(QUEUE_KEY), queryPart(req.url), new Date().toISOString().slice(0, 10), stale ?? null, cap, buildId(env)];
      return notModified(req, tag) ?? withEtag(json(await listSignals(journal.kv, Object.fromEntries(new URL(req.url).searchParams), { cap, ...(stale !== undefined ? { stale } : {}) })), tag);
    }
    if (path === "/api/signals/ack" && method === "POST") {
      try {
        const r = await ackSignalIds(journal.kv, ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>, Date.now(), { fetch: deps.agent?.fetch, env });
        return json(r, r.status === "refused" ? 422 : 200);
      } catch (e) {
        if (e instanceof InputError) return bad(e.message);
        throw e;
      }
    }
    // The desk's setups log (src/desk/setups.ts): every entry built or refused, newest first; GET /api/v1/setups too.
    // ?graded=1 (also GET /api/setups/graded): each graded on 1h candles with a summary (src/desk/grade.ts).
    if ((path === "/api/setups/graded" || path === "/api/setups") && method === "GET" && (path.endsWith("/graded") || ["1", "true"].includes(new URL(req.url).searchParams.get("graded") ?? ""))) {
      const args = Object.fromEntries([...new URL(req.url).searchParams].filter(([k]) => k !== "__path"));
      return json(await gradedSetups(journal.kv, args, { now: deps.agent?.now?.(), fetch: deps.agent?.fetch, candles: deps.verdictCandles, cache: deps.server?.setupGrades }));
    }
    // The trade record (src/desk/cases.ts): every idea with what came of it. Read only here.
    if (path === "/api/cases" && method === "GET") {
      const q = new URL(req.url).searchParams;
      return json(listCases(await readCases(journal.kv), { coin: q.get("coin") ?? undefined, taken: q.get("taken") ?? undefined, outcome: q.get("outcome") ?? undefined, limit: Number(q.get("limit")) || undefined }));
    }
    // ?state=live|ended|refused: whether each is still alive, one row per setup (src/desk/live-setups.ts).
    if (path === "/api/setups" && method === "GET") {
      const q = new URL(req.url).searchParams;
      const state = q.get("state");
      if (state != null) {
        if (!SETUP_STATES.includes(state as SetupState)) return bad("state is live, ended or refused");
        return json(await setupsByState(journal.kv, { state: state as SetupState, account: q.get("account") ?? undefined, limit: q.get("limit") ?? undefined }, { accounts: await deskAccounts(), now: deps.agent?.now?.(), fetch: deps.agent?.fetch, candles: deps.verdictCandles, cache: deps.server?.setupGrades }));
      }
      return json(await readSetups(journal.kv, { account: q.get("account") ?? undefined, status: q.get("status") ?? undefined, limit: q.get("limit") ?? undefined }));
    }
    // The desk loop's liveness (src/desk/main.ts writes it each minute): stale after 10 minutes without a beat.
    if (path === "/api/desk/heartbeat" && method === "GET") {
      const hb = (await journal.kv.get("desk:heartbeat")) as { at?: string } | null;
      const age = hb?.at ? Date.now() - Date.parse(hb.at) : null;
      return json({ heartbeat: hb ?? null, ageMin: age == null ? null : Math.round(age / 60_000), stale: age == null || age > 10 * 60_000 });
    }
    // The shared documents (src/desk/frames.ts) and each asset's research (src/desk/research.ts); the routine writes both
    // through PUT /api/v1/frames/:frame, with /:coin for an asset's.
    // Conditional (src/journal/etag.ts): desk:frames:ver (one GET, bumped after every write), and the cadence;
    // valid until a document comes due or a text stops counting by time alone.
    if (path === "/api/frames" && method === "GET") {
      const now = Date.now();
      const cadence = frameCadence(env);
      const ver = await framesVersion(journal.kv);
      const rules = researchRules(env);
      const tag = ["frames", ver, cadence, rules, buildId(env)];
      const hit = notModified(req, tag, now);
      if (hit) return hit;
      const [frames, own] = await Promise.all([readFrames(journal.kv, cadence, now), readResearch(journal.kv)]);
      const until = [framesDeadline(frames, cadence, now), researchDeadline(own, rules, now)].filter((t) => t != null);
      return withEtag(json({ frames, assets: researchViews(own, rules, now) }), tag, until.length ? Math.min(...until) : null);
    }
    // The Plans page (docs/setups.md): each coin's research and what follows from it, and the two presses on a suggestion.
    if (path === "/api/board" && method === "GET") return json(await readBoard(journal.kv, frameCadence(env), deps.agent?.now?.() ?? Date.now(), await stories(env, deps.agent?.fetch ?? fetch), researchRules(env)));
    const dm = /^\/api\/board\/drafts\/([a-z0-9-]+)\/(start|drop)$/.exec(path);
    if (dm && method === "POST") {
      const [, id, act] = dm as unknown as [string, string, "start" | "drop"];
      try {
        if (act === "drop") return (await takeOff(journal.kv, id), json({ status: "dropped" }));
        const { plan, view } = await draftToStart(journal.kv, id);
        const started = await startPlan(await screenCtx(), plan, "operator", view);
        await takeOff(journal.kv, id);
        return json(started, 201);
      } catch (e) {
        if (e instanceof InputError) return bad(e.message);
        if (e instanceof Refused) return bad(e.message, 409);
        const r = goalErrorResponse(e);
        if (r) return r;
        throw e;
      }
    }
    // The setups inbox (src/desk/inbox.ts): his plans and logged trades, the same tools as /api/v1/inbox. The desk loop
    // on Ample decides and routes; these routes only change the inbox. Switching an account to auto is his session's.
    if (path === "/api/inbox" || path.startsWith("/api/inbox/") || path === "/api/desk-modes" || path === "/api/trades/log") {
      const parts = path.split("/").slice(3).map(decodeURIComponent);
      let name: string | null = null;
      let args: Record<string, unknown> = {};
      const b = async () => ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      if (path === "/api/desk-modes" && method === "GET") return json({ modes: await readModes(journal.kv) });
      if (path === "/api/desk-modes" && method === "PUT") {
        args = await b();
        if (args.mode === "auto" && !owner(req)) return bad("Only your signed-in session can switch an account to auto (set APP_PASSWORD).", 403);
        if (args.mode === "auto") {
          const no = await prints.check(req, session(req)?.device ?? null, autoAct(args.account), args.fingerprint);
          if (no) return no;
        }
        name = "desk_mode_set";
      } else if (path === "/api/trades/log" && method === "POST") [name, args] = ["trade_log", await b()];
      else if (parts.length === 0 && method === "GET") [name, args] = ["setups_inbox", Object.fromEntries([...new URL(req.url).searchParams].filter(([k]) => k !== "__path"))];
      else if (parts.length === 0 && method === "POST") [name, args] = ["setup_submit", await b()];
      else if (parts.length === 1 && parts[0] === "checker" && method === "GET") [name, args] = ["checker_score", {}];
      else if (parts.length === 1 && method === "GET") [name, args] = ["setup_get", { id: parts[0] }];
      else if (parts.length === 1 && method === "PATCH") [name, args] = ["setup_update", { ...(await b()), id: parts[0] }];
      else if (parts.length === 2 && method === "POST") {
        const t: Record<string, string> = { annotate: "setup_annotate", read: "setup_read", hold: "setup_hold", release: "setup_release", arm: "setup_arm", cancel: "setup_cancel", fill: "trade_fill", close: "trade_close" };
        if (t[parts[1]!]) [name, args] = [t[parts[1]!]!, { ...(await b()), id: parts[0] }];
      }
      const tool = name ? SETUP_TOOLS.find((x) => x.name === name) : undefined;
      if (!tool) return bad("Not found", 404);
      const { fingerprint, ...sent } = args;
      // A change that lets a setup do more on an auto account takes the fingerprint auto itself takes. The guard runs inside
      // the write, on the setup being replaced, so nothing that changes meanwhile slips past.
      const autos = Object.entries(await readModes(journal.kv)).flatMap(([id, m]) => (m === "auto" ? [id] : []));
      let passed: Act | null = null;
      const guard = (before: ManualSetup | null, after: ManualSetup) => {
        if (!loosens(before, after, autos)) return;
        const act = setupAct(tool.name, sent, before && mayDo(before));
        if (act !== passed) throw new NeedsPrint(act);
      };
      const run = () => tool.run(sent, { env: env as Record<string, string | undefined>, kv: journal.kv, journal: null as never, caller: { keyId: owner(req) ? "owner" : "session", name: "you" }, guard });
      try {
        let out: unknown;
        try {
          out = await run();
        } catch (e) {
          if (!(e instanceof NeedsPrint)) throw e;
          const no = await prints.check(req, session(req)?.device ?? null, e.act, fingerprint);
          if (no) return no;
          passed = e.act;
          out = await run();
        }
        return json(out, tool.statusOf?.(out) ?? 200);
      } catch (e) {
        if (e instanceof InputError) return bad(e.message);
        if (e instanceof NotFound) return bad(e.message, 404);
        if (e instanceof Refused) return bad(e.message, 409);
        if (e instanceof NeedsPrint) return bad("The setup changed meanwhile, so nothing was done. Try again.", 409);
        throw e;
      }
    }
    // The stop map (docs/stops.md): the latest clusters per coin from the store (stops:latest, any host), with the
    // measured liquidation map's clusters and coverage under `liq`; and with ?history=N the newest N snapshots with their
    // cells from the server's SQLite file (404 where the loop isn't run), the liquidation maps with &map=liq.
    if (path === "/api/stops" && method === "GET") {
      const q = new URL(req.url).searchParams;
      const coin = q.get("coin")?.trim().toUpperCase() || null;
      const n = Number(q.get("history"));
      if (q.has("history")) {
        if (!coin) return bad("history needs coin");
        const map = q.get("map")?.trim().toLowerCase() || "stops";
        if (map !== "stops" && map !== "liq") return bad("map is stops or liq");
        const read = map === "liq" ? deps.server?.liqHistory : deps.server?.stopsHistory;
        if (!read) return bad("the stop map's history is kept on the server that runs the stops loop", 404);
        return json({ coin, map, snapshots: read(coin, Number.isFinite(n) && n > 0 ? Math.min(2000, Math.floor(n)) : 96) });
      }
      const latest = (await journal.kv.get("stops:latest")) as { coins?: Array<{ coin: string }>; liq?: Array<{ coin: string }> } | null;
      if (!latest) return json({ latest: null, note: "no stop map yet: the stops loop writes one every 15 minutes (SERVER_LOOPS=...,stops)" });
      if (!coin) return json({ latest });
      return json({ latest: { ...latest, coins: (latest.coins ?? []).filter((c) => c.coin === coin), ...(latest.liq ? { liq: latest.liq.filter((c) => c.coin === coin) } : {}) } });
    }
    // The live desk chart's levels for one coin (src/desk/levels.ts): the live setups' entry, stop and take-profits, the
    // liquidation clusters (measured, else the watch's estimate) and the stop clusters, each with its source. Read only.
    if (path === "/api/levels" && method === "GET") {
      const q = new URL(req.url).searchParams;
      try {
        // The chart draws the setups the Live filter lists, so a stopped or replaced one leaves both at once.
        const live = async (coin: string) => liveOnly(journal.kv, coin, { accounts: await deskAccounts(), now: deps.agent?.now?.(), fetch: deps.agent?.fetch, candles: deps.verdictCandles, cache: deps.server?.setupGrades });
        return json(await readLevels(journal.kv, { coin: q.get("coin") ?? "", window: q.get("window") ?? undefined }, deps.agent?.now?.(), live));
      } catch (e) {
        if (e instanceof InputError) return bad(e.message);
        throw e;
      }
    }
    // The routine's verdicts and the raw signals, graded at read time (src/verdicts/read.ts); GET /api/v1/verdicts too.
    if (path === "/api/verdicts" && method === "GET") {
      const args = Object.fromEntries([...new URL(req.url).searchParams].filter(([k]) => k !== "__path"));
      return json(await gradedVerdicts(journal.kv, args, { now: deps.agent?.now?.(), fetch: deps.agent?.fetch, candles: deps.verdictCandles }));
    }

    // The trapped-side map the watch last wrote (src/watch/forced-store.ts) and the calibration of p_target
    // (src/verdicts/calibration.ts), for the desk's timing panels. Read only.
    if (path === "/api/forced" && method === "GET") return json(await forcedRead(journal.kv, {}));
    // Sector baskets and their stages (src/watch/sectors.ts), computed at read time from the watch's SQLite rows.
    if (path === "/api/sectors" && method === "GET") {
      if (!deps.server?.sectors) return bad("the sector rows are kept on the server that runs the watch", 404);
      return json(deps.server.sectors());
    }
    if (path === "/api/calibration" && method === "GET") return json(await readCalibration(journal.kv, { now: deps.agent?.now?.(), fetch: deps.agent?.fetch, candles: deps.verdictCandles, setupGrades: deps.server?.setupGrades }));

    // ---------- Theses: his own, per coin (the old Theses page; the rows sync into the ledger, src/thesis/legacy.ts) ----------

    const thm = /^\/api\/theses\/([^/]+)$/.exec(path);
    if (thm) {
      const coin = cleanCoin(decodeURIComponent(thm[1]!));
      if (method === "PUT") {
        const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!b || typeof b !== "object") return bad("Send the thesis as JSON");
        const r = parseThesisInput(coin, b, Date.now());
        if ("error" in r) return bad(r.error);
        await journal.update((d) => void (d.theses = [...d.theses.filter((t) => t.coin !== r.thesis.coin), r.thesis].sort((x, y) => x.coin.localeCompare(y.coin))));
        return json({ state: await fullState() });
      }
      if (method === "DELETE") {
        const found = await journal.update((d) => {
          const n = d.theses.length;
          d.theses = d.theses.filter((t) => t.coin !== coin);
          return d.theses.length !== n;
        });
        // Removing it on the page closes the coin's open ledger thesis (an operator act), whoever wrote its head.
        const open = coin ? (await readMemory(ledger.store, { kind: "asset", key: coin }))?.thesis : null;
        if (open?.status === "open") await closeThesis(ledger.store, open.id, "Removed on the Theses page.", { now: () => new Date() });
        else if (!found) return bad("No thesis for that coin", 404);
        return json({ state: await fullState() });
      }
      return bad("Method not allowed", 405);
    }

    // ---------- Intel: the living regime thesis (read only; rewritten on its schedule, `bun run intel update`) ----------

    if (method === "GET" && path === "/api/intel") {
      const [thesis, history, ask] = await Promise.all([intel.thesis(), intel.history(), asks.latest("thesis", "thesis")]);
      return json({ enabled: await aiOn(), thesis, history: history.slice(0, 60), ask });
    }

    // ---------- Cycle: Bitcoin's past cycles beside this one (read only; kept with the day's cycle read, src/cycle) ----------

    if (method === "GET" && path === "/api/cycle") {
      const [meta, scan, board] = await Promise.all([journal.meta(), journal.kv.get("scan:state").catch(() => null), journal.kv.get(CYCLE_BOARD_KEY).catch(() => null)]);
      const c = newerCache(meta.regime?.cycle, (scan as { cycle?: CycleCache } | null)?.cycle);
      return json({ history: c?.history ?? null, board: isBoard(board) ? board : null });
    }

    // ---------- Goals: any goal as a live tree, revised by him, by Claude in its chat and by the agent API (src/goals) ----------
    const gm = /^\/api\/goals(?:\/([a-z0-9-]+)(?:\/(revise|chat))?)?\/?$/.exec(path);
    if (gm) {
      const [, gid, action] = gm;
      const chatWith = async (id: string, text: string) => {
        const call = researchDeps?.messagesStream ?? sdkStream(apiKey(env)!, { kv: journal.kv, env });
        return goalChat(id, text, { goals, call, model: researchModel(env), now: goalsNow, gate: liveGate });
      };
      try {
        if (!gid && method === "GET") return json({ goals: await goals.list(), chat: await aiOn() });
        if (!gid && method === "POST") {
          const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const goal = await goals.create(b, "operator");
          const w = await who();
          if (b?.decompose !== true || w.first === "off") return json({ goal }, 201);
          return await apiOrRoutine(
            w,
            async () => json({ ...(await chatWith(goal.goal.id, DECOMPOSE_PROMPT)), created: true }, 201),
            async () => {
              // The goal is saved either way; the page shows the question running, or why it didn't start.
              const r = await askRoutine("goal", { subject: goal.goal.id, question: DECOMPOSE_PROMPT, input: DECOMPOSE_PROMPT });
              return json({ goal: await goals.view(goal.goal.id), created: true, ...((await r.json()) as object) }, 201);
            },
          );
        }
        if (gid && !action && method === "GET") return json({ goal: await goals.view(gid), stop: await planStop(gid), chat: await goals.chat(gid), chatEnabled: await aiOn(), ask: await asks.latest("goal", gid) });
        if (gid && !action && method === "DELETE") return (await goals.remove(gid), json({ ok: true }));
        if (gid && action === "revise" && method === "POST") return json(await goals.revise(gid, await req.json().catch(() => null), "operator"));
        if (gid && action === "chat" && method === "POST") {
          const w = await who();
      if (w.first === "off") return aiOff(w);
          const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          if (typeof b?.text !== "string") return bad("Send {text}");
          await goals.read(gid);
          const text = b.text;
          const busy = await stillAsked("goal", gid);
          if (busy) return busy;
          return await apiOrRoutine(
            w,
            async () => json(await chatWith(gid, text)),
            async () => {
              const t = text.trim();
              if (!t) return bad("Type a message");
              if (t.length > GOAL_MAX_TEXT) return bad(`At most ${GOAL_MAX_TEXT} characters`);
              return askRoutine("goal", { subject: gid, question: t, input: t });
            },
          );
        }
        return bad("Method not allowed", 405);
      } catch (e) {
        const r = goalErrorResponse(e);
        if (r) return r;
        if (e instanceof RangeError) return bad(e.message);
        if (e instanceof LlmCapError) return bad(e.message, 429);
        if (e instanceof ResearchError) return bad(e.message, 502);
        throw e;
      }
    }

    // ---------- Research: the desk note (read only) and the weekly review ----------

    // ---------- Eval: regime, path odds and tracked specs for BTC, ETH, HYPE (read only; daily history, live price) ----------
    if (method === "GET" && path === "/api/eval") return json(await evalFeed(new URL(req.url).searchParams));

    if (method === "GET" && path === "/api/research") {
      const now = Date.now();
      const [note, review, rn, rr, an, ar] = await Promise.all([research.latestNote(), research.latestReview(), research.running("note", now), research.running("review", now), asks.latest("note", "note"), asks.latest("review", "review")]);
      return json({ enabled: await aiOn(), note, review, running: { note: rn || an?.state === "running", review: rr || ar?.state === "running" }, asks: { note: an, review: ar } });
    }

    // The note is written on its schedule only (`bun run research note`); the review keeps its button.
    if (path === "/api/research/review") {
      if (method !== "POST") return bad("Method not allowed", 405);
      const w = await who();
      if (w.first === "off") return aiOff(w);
      const now = Date.now();
      if (await research.running("review", now)) return json({ error: "A weekly review is already being written.", running: true }, 409);
      const soon = await research.tooSoon("review", now);
      if (soon) return json({ error: `The last weekly review was written at ${soon.last_created.slice(11, 16)} UTC. The next one can be written from ${soon.retry_at.slice(11, 16)} UTC.`, ...soon }, 429);
      const busy = await stillAsked("review", "review");
      if (busy) return busy;
      try {
        return await apiOrRoutine(
          w,
          async () => json({ review: await generate("review", { env, journal, readRegimeFn: readR, ...(researchDeps ?? {}) }, now) }),
          () => askRoutine("review", { subject: "review", input: null }),
        );
      } catch (e) {
        if (e instanceof LockedError) return json({ error: e.message, running: true }, 409);
        if (e instanceof LlmCapError) return bad(e.message, 429);
        if (e instanceof ResearchError) return bad(e.message, 502);
        throw e;
      }
    }

    // ---------- Claude routine: ask about one idea from the scan feed ----------

    if (path === "/api/routine") {
      if (method === "GET") return json({ enabled: routineEnabled(env) });
      if (method !== "POST") return bad("Method not allowed", 405);
      if (!routineEnabled(env)) return json({ enabled: false, error: "The Claude routine is off: set CLAUDE_ROUTINE_URL and CLAUDE_ROUTINE_TOKEN on the server." }, 503);
      const b = (await req.json().catch(() => ({}))) as { coin?: unknown; side?: unknown; setup?: unknown; tf?: unknown };
      const coin = typeof b.coin === "string" ? b.coin.trim().toUpperCase() : "";
      if (!coin) return bad("Which idea? Send coin, side and setup.");
      const now = Date.now();
      const last = (await journal.kv.get("routine:asked").catch(() => null)) as { at?: number } | null;
      if (last?.at && now - last.at < ASK_GAP_MS) return json({ error: `Claude was asked ${Math.round((now - last.at) / 1000)} s ago. Ask again in a minute.` }, 429);
      const { runs } = await todayRuns();
      const match = (i: Idea) => i.coin === coin && (b.side == null || i.side === b.side) && (b.setup == null || i.setup === b.setup) && (typeof b.tf !== "string" || chartOf(i) === chartOf({ tf: b.tf }));
      const run = runs.find((r) => (r.report?.ideas ?? []).some(match));
      const idea = run?.report.ideas.find(match);
      if (!run || !idea) return bad("That idea isn't in the scan's recent runs.", 404);
      await journal.kv.set("routine:asked", { at: now });
      const res = await fireRoutine(run.report, env, deps.routineFetch ?? fetch, [askedEvent(idea)]);
      if (res.status !== "sent") return json({ error: `The routine didn't start: ${res.detail}` }, 502);
      return json({ sessionUrl: res.sessionUrl ?? null });
    }

    // ---------- What the desk asked the Claude routine (src/ask): the page polls one question until it is settled ----------
    {
      const am = /^\/api\/asks\/([A-Za-z0-9]+)\/?$/.exec(path);
      if (am) {
        if (method !== "GET") return bad("Method not allowed", 405);
        try {
          return json({ ask: await asks.get(am[1]!) });
        } catch (e) {
          if (e instanceof AskMissing) return bad("The desk no longer has this question. Ask again.", 404);
          throw e;
        }
      }
    }

    if (method === "POST" && path === "/api/screenshot") {
      const w = await who();
      if (w.first === "off") return aiOff(w);
      const len = Number(req.headers.get("content-length") || 0);
      if (len > MAX_IMAGE_BYTES + 64 * 1024) return bad("Screenshot over 4 MB", 413);
      const form = await req.formData();
      const f = form.get("image");
      if (!(f instanceof File)) return bad("No image");
      if (f.size > MAX_IMAGE_BYTES) return bad("Screenshot over 4 MB", 413);
      const bytes = new Uint8Array(await f.arrayBuffer());
      try {
        return await apiOrRoutine(
          w,
          async () => json({ fields: await readScreenshot(bytes, f.type, env, journal.kv, deps.visionFetch) }),
          async () => {
            try {
              checkImage(bytes, f.type);
            } catch (e) {
              return bad((e as Error).message);
            }
            return askRoutine("screenshot", { input: { type: f.type, bytes } });
          },
        );
      } catch (e) {
        return bad(e instanceof Error ? e.message : String(e), e instanceof LlmCapError ? 429 : 502);
      }
    }

    return bad("Not found", 404);
  }

  /** One scheduled note, review or thesis (src/ask/schedule.ts): "written" by the API, or the question the routine got. */
  async function writeDue(w: AiPlan, kind: "note" | "review" | "thesis"): Promise<AskView | "written"> {
    const routine = () => asks.start(kind, { subject: kind, input: null });
    if (w.first !== "api") return routine();
    try {
      const d = { env, journal, readRegimeFn: readR, ...(researchDeps ?? {}) };
      if (kind === "thesis") await updateThesis({ ...d, ...(deps.ask?.collectFn ? { collectFn: deps.ask.collectFn } : {}) });
      else if (kind === "note") await generate("note", d);
      else await generate("review", d);
      return "written";
    } catch (e) {
      if (w.fallback && outOfCredit(e)) return routine();
      throw e;
    }
  }

  async function cronScan(req: Request): Promise<Response> {
    const secret = env.CRON_SECRET?.trim();
    if (!secret) return bad("Set CRON_SECRET on the server to run the scheduled scan.", 503);
    if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return bad("Unauthorized", 401);
    if (req.method !== "GET" && req.method !== "POST") return bad("Method not allowed", 405);
    const res = await runScanJob({ env, kv: journal.kv, ...(deps.scanJob ?? {}) });
    if (res.status === "busy") return json({ status: "busy", startedAt: res.startedAt }, 409);
    // The eval dataset rides on this schedule (once per UTC day) until GitHub Actions takes the jobs back; EVAL_REFRESH=off skips it.
    if (env.EVAL_REFRESH?.trim().toLowerCase() !== "off") {
      const { fn, ...rest } = deps.evalRefresh ?? {};
      const ev = await (fn ?? maybeRefreshEval)({ env, kv: journal.kv, fetch: deps.scanJob?.fetch, ...rest }).catch((e) => ({ status: "failed", notes: [e instanceof Error ? e.message : String(e)] }));
      res.log.push(`eval: ${ev.status}${ev.notes.length ? ` (${ev.notes.slice(0, 4).join("; ")})` : ""}`);
    }
    if (canAsk(env)) await asks.sweep().catch((e: unknown) => res.log.push(`asks: ${e instanceof Error ? e.message : e}`));
    const w = await who();
    if (w.first !== "off") {
      const due = askDue({ kv: journal.kv, env, now: askNow(), ask: (kind) => writeDue(w, kind) }).catch((e: unknown) => [String(e)]);
      // The API writes for minutes, and the scan's answer doesn't wait for it; asking the routine takes seconds.
      if (w.first === "api") void due.then((d) => d.length && console.log(`claude: ${d.join("; ")}`));
      else for (const line of await due) res.log.push(`claude: ${line}`);
    }
    console.log(res.log.join("\n"));
    return json({ status: "done", generatedAt: res.report.generatedAt, ideas: res.report.ideas.length, log: res.log });
  }

  /** The goals' daily job (vercel.json "schedules"): the weekly macro gate read (stored, a `gate_change` desk event on a
   * change; src/goals/gate-log.ts), then every goal's gate checks and the nodes due for review (src/goals/recheck.ts).
   * ?force=1 records the gate read even inside the week. */
  async function cronGoals(req: Request): Promise<Response> {
    const secret = env.CRON_SECRET?.trim();
    if (!secret) return bad("Set CRON_SECRET on the server to run the goals job.", 503);
    if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return bad("Unauthorized", 401);
    if (req.method !== "GET" && req.method !== "POST") return bad("Method not allowed", 405);
    const force = new URL(req.url).searchParams.get("force") === "1";
    const g = deps.goals ?? {};
    const now = g.now ?? Date.now();
    const gateRead = await recordGate({ kv: journal.kv, env, force, fetch: g.fetch, now, gate: g.gate }).catch((e: unknown) => ({ status: "failed" as const, reason: e instanceof Error ? e.message : String(e) }));
    const gate = g.gate ?? (await getMacro(g.fetch ?? fetch, new Date(now)).then((m) => m.gate as MacroGate, () => null));
    const pass = await goalsPass({ kv: journal.kv, now, sources: { gate }, reviews: true });
    console.log(`goals: gate ${gateRead.status}${"reason" in gateRead ? ` (${gateRead.reason})` : ""}; ${passLine(pass)}`);
    return json({ gate: gateRead, goals: pass });
  }

  // What the public market routes read, by their ?coins= and ?hours=; the relay asks the same functions.
  const hoursOf = (u: URL) => {
    const h = Number(u.searchParams.get("hours"));
    return Number.isFinite(h) && h > 0 ? h : undefined;
  };
  const readBriefing = (u: URL) => getBriefing({ env, fetch: deps.briefing?.fetch, now: deps.briefing?.now, hours: hoursOf(u) });
  const readTape = (u: URL) => getTape(tapeCoins(u.searchParams.get("coins")), deps.tape?.fetch, deps.tape?.now ?? Date.now());
  const readSnapshot = (u: URL, briefing: boolean) =>
    cachedDeskSnapshot(tapeCoins(u.searchParams.get("coins")), { env, fetch: deps.snapshot?.fetch, now: deps.snapshot?.now, rubikGapMs: deps.snapshot?.rubikGapMs, hours: hoursOf(u) ?? 2, briefing });

  /** GET /api/public/relay[?after=<id or cursor>][&market=1|snapshot,tape,briefing][&coins=][&hours=]: the execution
   * routine's last summaries and the desk's live setups, each with an id and when it was saved, and on request the market
   * data of the routes below with `missing` naming every field that has no value (src/relay/relay.ts). Keyless: setups and
   * levels only, cleaned there. The snapshot's own briefing is left null; ask for the briefing part. */
  async function publicRelay(req: Request): Promise<Response> {
    const cors = { "content-type": "application/json", "access-control-allow-origin": "*" };
    if (req.method !== "GET") return bad("GET only", 405);
    const u = new URL(req.url);
    try {
      const parts = marketParts(u.searchParams.get("market"));
      const desk = await readRelay(journal.kv, u.searchParams.get("after")?.trim() || null);
      const at = new Date(deps.agent?.now?.() ?? Date.now()).toISOString();
      let market: Market | null = null;
      const failed: Partial<Record<MarketPart, string>> = {};
      if (parts) {
        const read: Record<MarketPart, () => Promise<unknown>> = { snapshot: () => readSnapshot(u, false), tape: () => readTape(u), briefing: () => readBriefing(u) };
        market = Object.fromEntries(await Promise.all(parts.map(async (p) => [p, await read[p]().catch((e: unknown) => {
          failed[p] = `not read: ${e instanceof Error ? e.message : String(e)}`;
          return null;
        })] as const))) as Market;
      }
      const body = { v: 1, at, ...desk, market, missing: market ? missingOf(market, failed) : null };
      return new Response(JSON.stringify(body), { headers: { ...cors, "cache-control": `public, max-age=0, s-maxage=${market ? 60 : 15}` } });
    } catch (e) {
      if (e instanceof InputError) return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { ...cors, "cache-control": "no-store" } });
      throw e;
    }
  }

  /** GET /api/public/briefing[?format=text][&hours=N]: headlines, the macro block and the calendar. Keyless: every part
   * is public data and nothing from the store is read. The edge caches it for 5 minutes. */
  async function publicBriefing(req: Request): Promise<Response> {
    if (req.method !== "GET") return bad("GET only", 405);
    const u = new URL(req.url);
    const b = await readBriefing(u);
    const cacheHeader = { "cache-control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600", "access-control-allow-origin": "*" };
    if (u.searchParams.get("format") === "text") return new Response(briefingText(b), { headers: { "content-type": "text/plain; charset=utf-8", ...cacheHeader } });
    return new Response(JSON.stringify(b), { headers: { "content-type": "application/json", ...cacheHeader } });
  }

  /** GET /api/public/tape[?coins=BTC,ETH,...]: Hyperliquid price, 24h change, funding (% per 8h) and open interest for a
   * few markets, right now. Keyless like the briefing: public market data only. The Live Trading Read page's Refresh
   * button reads it through the Vercel connector. */
  async function publicTape(req: Request): Promise<Response> {
    if (req.method !== "GET") return bad("GET only", 405);
    const t = await readTape(new URL(req.url));
    return new Response(JSON.stringify(t), { headers: { "content-type": "application/json", "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=20", "access-control-allow-origin": "*" } });
  }

  /** GET /api/public/desk-snapshot[?coins=BTC,ETH,...][&hours=N][&briefing=0]: everything the hourly brief reads from free, keyless
   * APIs in one reply (src/sources/desk-snapshot.ts): price, funding, OI and its 24h change, OKX liquidations, spot and
   * perp volume and taker flow per coin, equity structure levels, Fear & Greed, ETF flows and the news briefing, each
   * field with its source and time. Public data only, nothing from the store; cached a minute at the edge. */
  async function publicDeskSnapshot(req: Request): Promise<Response> {
    if (req.method !== "GET") return bad("GET only", 405);
    const u = new URL(req.url);
    const s = await readSnapshot(u, u.searchParams.get("briefing") !== "0");
    return new Response(JSON.stringify(s), { headers: { "content-type": "application/json", "cache-control": "public, max-age=0, s-maxage=60, stale-while-revalidate=120", "access-control-allow-origin": "*" } });
  }

  /** GET /api/public/accounts: the accounts setups are sized for, and nothing else: every active Propr account from
   * Propr's API and the active hand-listed ones (radar/desk-accounts.json). Anyone may read which accounts there are
   * and their policy; the balance and every dollar figure only a signed-in session, a read key (AGENT_KEY or a
   * tsk_ key with journal:read) or the hour's feed token. `figures` says which list this is. Never cached at the edge:
   * its cache does not tell a reader with a key from one without. */
  async function publicAccountsRoute(req: Request): Promise<Response> {
    if (req.method !== "GET") return bad("GET only", 405);
    const [r, full] = await Promise.all([deskAccounts(), authed(req) || readsPrivate(env, journal.kv, req, deps.agent?.now?.() ?? Date.now())]);
    const body = await publicAccounts({ accounts: r.accounts, error: r.error, manual: r.manual ?? [], notes: r.notes ?? [], at: r.at ?? new Date().toISOString() }, journal.kv);
    const out = full ? { ...body, figures: true } : { ...body, accounts: body.accounts.map(withoutFigures), figures: false, note: "Balances and dollar limits need a key: Authorization: Bearer AGENT_KEY." };
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": "private, no-store", "access-control-allow-origin": "*" } });
  }

  /** A scheduled call (CRON_SECRET bearer) for a loop the monolith runs elsewhere: answered "skipped", so Vercel's
   * schedule and the server never both run it. Null: go ahead (no live lease, or this process holds it). */
  async function cronYield(req: Request, path: string): Promise<Response | null> {
    const loop = CRON_LOOPS[path];
    const secret = env.CRON_SECRET?.trim();
    if (!loop || !secret || deps.server?.runs?.(loop)) return null;
    if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return null;
    const holder = await liveHolder(journal.kv, loop, Date.now()).catch(() => null);
    if (!holder) return null;
    console.log(`cron ${loop}: skipped, the server's ${loop} loop on ${holder.host} holds the lease`);
    return json({ status: "skipped", reason: `the server's ${loop} loop on ${holder.host} runs this` });
  }

  return async (req: Request) => {
    try {
      const path = pathOf(new URL(req.url));
      await loadDevices(req);
      const yielded = await cronYield(req, path);
      if (yielded) return yielded;
      // Vercel's schedule calls this with CRON_SECRET as a bearer token; it never has a session.
      if (path === "/api/cron/scan") return await cronScan(req);
      if (path === "/api/cron/goals") return await cronGoals(req);
      // The radar routine's read: its own key in the query string, ahead of the password gate.
      if (path === "/api/radar/today") return await radarToday(req);
      // The macro and news briefing (src/news/briefing.ts): public data only, no key, cached at the edge.
      if (path === "/api/public/briefing") return await publicBriefing(req);
      // Live price, funding and OI from Hyperliquid (src/sources/hl-tape.ts): public data only, no key.
      if (path === "/api/public/tape") return await publicTape(req);
      // The hourly brief's free-API numbers in one call (src/sources/desk-snapshot.ts): public data only, no key.
      if (path === "/api/public/desk-snapshot") return await publicDeskSnapshot(req);
      // The desk's runs and live setups for the other routines, with the market data on request (src/relay/relay.ts): no key, nothing private.
      if (path === "/api/public/relay") return await publicRelay(req);
      // The accounts setups are sized for: Propr's API plus the active hand-listed ones (src/desk/accounts.ts). Balances only with a key.
      if (path === "/api/public/accounts") return await publicAccountsRoute(req);
      const agent = await agentApi(req, path);
      if (agent) return agent;
      const auth = await signIn(req, path);
      if (auth) return auth;
      // A plain 401, never a Basic prompt: the frontend shows its own sign-in.
      if (!authed(req) && !PUBLIC_API.has(path)) return bad("Sign in", 401);
      const extra = deps.server?.ownerRoutes;
      if (extra && path.startsWith(extra.prefix)) {
        if (req.method !== "GET" && !sameOrigin(req)) return bad("Cross-origin write refused", 403);
        if (!owner(req)) return bad("Only your signed-in session can use the desk's commands (set APP_PASSWORD).", 403);
        const r = await extra.handle(req, path);
        if (r) return r;
      }
      return await route(req);
    } catch (e) {
      return bad(e instanceof Error ? e.message : String(e), 500);
    }
  };
}
