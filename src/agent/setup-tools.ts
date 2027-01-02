// The setups inbox over the agent API and MCP: he (or any client he connects) submits setups and logs trades
// straight into Tradespace, no PR and no hardcoded positions; the "tradespace events" routine hydrates them with
// annotations and a structured read. The desk loop on Ample (src/desk/inbox-run.ts) is the only thing that decides
// and routes: nothing here sends an order. Switching an account to auto is trade:execute (or his web session).
import { isCurrent, readExitPolicy, withFallbackTarget } from "../desk/exit-policy.ts";
import { z } from "zod";
import { ROUTINE_KEY_ID } from "./env-key.ts";
import { NotFound } from "../core/journal.ts";
import { Refused } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import {
  ACCOUNT_MODES, addSetup, isAgentKey, annotateSetup, AnnotateSchema, armSetup, cancelSetup, changeSetup, CloseSchema, closeSetup,
  FillSchema, fillSetup, holdSetup, listInbox, LogTradeSchema, logTrade, newSetup, readInbox, readInboxState,
  readSetupWrite, ReadSchema, releaseSetup, SetupError, setMode, SubmitSchema, submitSetup, updateSetup, UpdateSchema,
  type AccountMode, type ManualSetup,
} from "../desk/inbox.ts";
import { readSeries } from "../chain/history.ts";
import { CONJECTURE_COINS, CONJECTURE_TFS, ConjectureSchema, type Catalog } from "../desk/conjecture.ts";
import { checkQuote, quoteHosts } from "../desk/conjecture-quote.ts";
import { CheckSchema, checkPacket, writeCheck } from "../desk/plan-store.ts";
import { inputsOfSetup, listCases, readCases, readChecker, recallFor, reviewCase } from "../desk/cases.ts";
import { CATALOG_HOURS, inputsOf, readCatalog, REQUESTS, requestOn, sayDifferent, submitConjecture } from "../desk/conjecture-store.ts";
import { loadEvents } from "../intel/events.ts";
import { optionsBoard } from "../options/read.ts";
import { hlCandles } from "../sources/hyperliquid.ts";
import type { Tool, ToolCtx } from "./tools.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import { edgeOf } from "../desk/edge.ts";
import { checkStories } from "../desk/stories.ts";
import { readMandates, stoppedWhy, viewMandates } from "../desk/mandate.ts";
import { readRunLog, RunLogSchema, writeRunLog } from "../desk/runlog.ts";
import { readModes } from "../engine/modes.ts";
import { askWithdraw } from "../engine/expiry.ts";

/** A setup with its edge: R:R after each firm's fees (full ladder and nearest rung). */
export const withEdge = (s: ManualSetup) => ({ ...s, edge: edgeOf({ side: s.side, entries: s.entries, stop: s.stop, targets: s.targets }) });

/** The catalogue a conjecture may cite, read fresh. */
async function catalogOf(c: ToolCtx, coin: string): Promise<Catalog> {
  const [bars1h, events] = await Promise.all([hlCandles(coin, "1h", CATALOG_HOURS, c.fetch, now(c)), loadEvents(c.env).then((r) => r.events)]);
  return readCatalog(c.kv, coin, now(c), { bars1h, mark: bars1h.at(-1)?.c ?? 0, events });
}
const coinOf = (a: Record<string, unknown>) => {
  const coin = String(a.coin ?? "").trim().toUpperCase();
  if (!(CONJECTURE_COINS as readonly string[]).includes(coin)) throw new InputError(`coin: ${CONJECTURE_COINS.join(" or ")}`);
  return coin;
};

/** The routine's env key (AGENT_KEY). Its submits are logged, not armed, unless SETUP_ROUTINE_ARMS=1. */
export { ROUTINE_KEY_ID };
/** The caller id the desk page's signed-in session uses (src/journal/app.ts); no API key can carry it. */
export const OWNER = "owner";

const schema = (s: z.ZodType) => {
  const j = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete j.$schema;
  return j;
};
const idOnly = { type: "object", properties: { id: { type: "string", description: "Setup id, e.g. S1A2B3." } }, required: ["id"], additionalProperties: false };
const idReason = { type: "object", properties: { id: { type: "string" }, reason: { type: "string", description: "Why, in a line." } }, required: ["id"], additionalProperties: false };

const now = (c: ToolCtx) => (c.now ?? Date.now)();
const by = (c: ToolCtx) => (c.caller.keyId === ROUTINE_KEY_ID ? "routine" : c.caller.name);
const idOf = (a: Record<string, unknown>) => {
  if (typeof a.id !== "string" || !a.id.trim()) throw new InputError("give the setup id");
  return a.id.trim();
};
const reasonOf = (a: Record<string, unknown>) => (typeof a.reason === "string" ? a.reason.trim().slice(0, 300) : "");

/** Refuses a narrative that isn't open on the setup's coin. A list of the wrong shape is left to the schema. */
const storiesOf = async (a: Record<string, unknown>, c: ToolCtx, coin: unknown) => {
  if (Array.isArray(a.narratives) && typeof coin === "string") await checkStories(c.env, c.fetch ?? fetch, a.narratives.map(String), coin.trim().toUpperCase());
};

/** Inbox errors to the API's statuses: bad input 400, unknown id 404, wrong state or a race 409. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof z.ZodError) throw new InputError(e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
    if (e instanceof SetupError) throw e.code === "not_found" ? new NotFound(e.message) : new Refused(e.message);
    throw e;
  }
}

const change = (c: ToolCtx, id: string, fn: Parameters<typeof changeSetup>[3]) =>
  call(() => changeSetup(c.kv, id, now(c), (was, doc) => {
    const next = fn(was, doc);
    if (next !== was) c.guard?.(was, next);
    return next;
  }));

export const SETUP_TOOLS: Tool[] = [
  {
    name: "setups_inbox",
    title: "List the setups inbox",
    description:
      "His setups and logged trades on the desk, with each account's mode (dry, approve, auto) and the desk's latest account view (balance, room to the daily limit and the floor). state: live (logged, armed, held: the default), all, or one state. Each setup carries its levels, the desk's sizing preview, annotations, the routine's structured read, the decider's last answer, its events and `edge`: per firm the R:R to TP1 after fees with the whole ladder filled and with only the nearest rung. R:R is an input to weigh, never a bar here. Newest first.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: { state: { type: "string", description: "live (default), all, logged, armed, held, fired, skipped, open, closed, cancelled, expired" }, account: { type: "string" }, coin: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 300 } }, additionalProperties: false },
    run: async (a, c) => {
      const [doc, st, modes] = await Promise.all([readInbox(c.kv), readInboxState(c.kv), readModes(c.kv)]);
      const l = listInbox(doc, { ...a, state: a.state ?? "live" }, modes);
      // A plan nobody armed comes without its history here: a run reads a dozen of them, and setup_get has it all.
      const slim = (s: ManualSetup) => (isAgentKey(c.caller.keyId) && s.plan && s.state === "logged" ? { ...s, events: undefined, timingState: undefined, annotations: undefined, preview: undefined } : withEdge(s));
      return { ...l, items: l.items.map(slim), desk: st };
    },
  },
  {
    name: "setup_get",
    title: "Read one setup",
    description: "One setup by id, with everything on it, and `past`: the closest past ideas like it with how each ended (information only).",
    scope: "journal:read",
    readOnly: true,
    inputSchema: idOnly,
    run: async (a, c) => {
      const id = idOf(a).toUpperCase();
      const s = (await readInbox(c.kv)).items.find((x) => x.id === id);
      if (!s) throw new NotFound(`no setup ${id}`);
      return { ...withEdge(s), past: await recallFor(c.kv, inputsOfSetup(s), { exclude: s.id }) };
    },
  },
  {
    name: "plan_checks",
    title: "Plans the checker has not answered",
    description:
      "The packet for the checker, whose job is to try to kill each new or changed plan of the model's (prompts/routine/checker.md). `plans`: every one without an answer, each with its `key`, levels, trigger and why, the price now, the stop's distance in % and ATR, `past` (the earlier times the same trigger fired at these prices and how the plan would have ended each time, after fees), the crowd when its map is fresh, `unknown` (what could not be read or is over 30 minutes old), and `before`, the objection to the version it replaced. `charts`: the last closed bars of each chart. Empty when nothing is due.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_a, c) => call(() => checkPacket({ kv: c.kv, now: now(c), candles: (coin, tf, hours) => hlCandles(coin, tf, hours, c.fetch, now(c)), options: () => optionsBoard(c.fetch ?? fetch, now(c)) })),
  },
  {
    name: "mandates_read",
    title: "What the routine may do on each account",
    description: "The owner's mandates, one per account: mode (dry, approve, auto), coins, last day, most risk per trade, most open trades, open now, loss budget left in dollars (null: the account can't be read now), live, and why not. A plan the checker keeps arms itself only inside a live one. `exits` is the owner's exit record (null: none). Nothing writes a mandate or that record through this API: only the owner does, on the server.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (_a, c) => {
      const [mandates, modes, state, stopped] = await Promise.all([readMandates(c.kv), readModes(c.kv), readInboxState(c.kv), stoppedWhy(c.kv, c.env)]);
      const exits = await readExitPolicy(c.kv);
      return { mandates: viewMandates(mandates, modes, state.accounts, { now: now(c), at: state.at, stopped }), accountsReadAt: state.at, exits: exits && { ...exits, current: isCurrent(exits, now(c)) } };
    },
  },
  {
    name: "run_log_read",
    title: "What the last runs left",
    description: "The run log, newest first: what the desk holds and why, what changed and what it waits for. Read at the start of every run, then checked against the accounts, which are the truth.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 30 } }, additionalProperties: false },
    run: async (a, c) => ({ runs: (await readRunLog(c.kv)).slice(0, Math.max(1, Math.min(30, Number(a.limit) || 3))) }),
  },
  {
    name: "run_log_write",
    title: "Write this run to the log",
    description: "One entry at the end of a run: holds, did and waiting, each a list of lines. Private, unlike the relay.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(RunLogSchema),
    run: (a, c) => call(() => writeRunLog(c.kv, a, now(c))),
    statusOf: () => 201,
  },
  {
    name: "checker_score",
    title: "The checker's calls against what happened",
    description: "Every plan the checker answered that filled as written and ended, kept next to dropped: how many made money, lost, never filled, and the average result in R after fees. Every plan is graded the same way, traded or not. `ready` from 20 finished plans.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_a, c) => readChecker(c.kv),
  },
  {
    name: "plan_check",
    title: "Store the checker's answer on a plan",
    description:
      "The checker's answer to one plan from plan_checks: call (keep or drop), the strongest objection (on a keep too), why, what the past fires show, what it found, what is unknown, https sources and data_at, the time of the oldest live reading it rests on (over 30 minutes old is refused). It counts for the levels its `key` names: a plan that changed since, or has its answer, is refused. A keep lets the plan go on through every check there was before; a drop makes it wait for the owner. It arms, sizes and sends nothing.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(CheckSchema),
    run: (a, c) => change(c, idOf(a), (s) => writeCheck(s, a, { now: now(c), by: by(c) })),
  },
  {
    name: "setup_submit",
    title: "Submit a setup",
    description:
      "A trade plan into the desk: coin, side, limit entries (a ladder when several) or a market entry, stop, 1 to 6 targets (left out: the owner's fallback multiple of the risk for that timeframe, when his exit record has one and the entry is a limit), the timeframe (15m, 1h, 4h, 1d or 1w: the chart it is read and its stop drawn on; the stop must clear that chart's ATR, and without one it is measured against the 1h ATR and the preview says so), the target accounts (empty: every enabled account), an optional trigger (default for a limit: price reaches the nearest entry), expiry (default 72 h), a risk cap and an R:R bar, the rationale and the invalidation (invalidation_level: a price that kills it). The desk retires it (cancelled, with `retired`) once its stop or invalidation level trades before entry, judged on the high and low since the levels were set, as well as on expiry and on replacement. It replaces the live setups on the same coin, side and chart, and any live ids in `replaces`: those go to cancelled, marked with the new id. A key never replaces a setup the owner submitted or armed, and a setup that is only logged never replaces an armed one: both then stay live, and the new setup's events say so. The answer carries its `edge` (R:R after fees, expected R once the routine reads it). thesis_id: the ledger thesis it rests on (warned when missing); while it is open the setup can wait, and once it is invalidated or closed the setup goes stale and never fires. timing: {checks: ledger check objects (the same kinds as a thesis claim), forced: true to need the side opposite the trade trapped and breaking}. crowd: {stance: with|against|none, why}: where the trade stands to the crowd; at the trigger code holds the setup unless that is what it reads, and with no crowd line it waits, against a crowded side, until that side breaks. The watch reads timing each tick (armed: waiting for trigger, never decided; triggered: the normal flow below). Armed by default: when the trigger is met the desk asks the decider and routes a take by each account's mode (dry logs it, approve queues it, auto sends it to Propr behind the desk's guards). arm=false only logs it. The desk sizes it for each account within a minute (preview). Nothing is sent by this call.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(SubmitSchema),
    run: async (a, c) => {
      await storiesOf(a, c, a.coin);
      const filled = withFallbackTarget(a, await readExitPolicy(c.kv), now(c));
      const s = withEdge(await call(() => submitSetup(c.kv, now(c), by(c), (taken) => {
        const made = newSetup(c.caller.keyId === ROUTINE_KEY_ID && c.env.SETUP_ROUTINE_ARMS !== "1" ? { ...filled, arm: false } : filled, { now: now(c), by: by(c), key: c.caller.keyId, taken });
        c.guard?.(null, made);
        return made;
      }, c.caller.account)));
      return s.thesisId ? s : { ...s, warnings: ["no thesis_id: no ledger thesis gates this setup; name the one it rests on (theses lists them)"] };
    },
    statusOf: () => 201,
  },
  {
    name: "conjecture_catalog",
    title: "What a conjecture may cite",
    description:
      "Everything code can read for a conjecture on one coin (BTC or ETH) right now: the crowded side, the facts with their source, the calendar events, the levels by id with price, the ATR per chart, and what is missing. For the horizon you give (horizon_h, default 336) each fact comes over several windows with its value and `rank`, the share of its own past it sits above: unusually high from 0.8, unusually low to 0.2. Code does not say which side a reading favours; that is yours to argue. Two kinds of level are not listed but accepted: round:<price> and range:<4h|1d|1w>:<bars>:high|low, the edge of the last so many closed bars. Name the idea you have in mind too (side, and what you know of timeframe, stance, zone, fact with reading, or event) and `past` lists the closest past ideas, the ones that made money next to the ones that lost, each with what was the same, what was not, which part held and why. It is information: it never blocks, sizes or ranks a trade. Read it before conjecture_submit.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: { coin: { type: "string", enum: [...CONJECTURE_COINS] }, horizon_h: { type: "integer", minimum: 12, maximum: 3360, description: "Hours the idea has to play out" }, side: { type: "string", enum: ["long", "short"], description: "With it, `past` is filled." }, timeframe: { type: "string", enum: [...CONJECTURE_TFS] }, stance: { type: "string", enum: ["with", "against", "none"] }, zone: { type: "string", description: "The level id it would trade at" }, fact: { type: "string" }, reading: { type: "string", enum: ["high", "low"] }, event: { type: "string" } }, required: ["coin"], additionalProperties: false },
    run: (a, c) => call(async () => {
      const one = <T extends string>(k: string, of: readonly T[]): T | undefined => { if (a[k] == null || a[k] === "") return undefined; const v = of.find((y) => y === a[k]); if (!v) throw new InputError(`${k}: ${of.join(", ")}`); return v; };
      const text = (k: string) => (typeof a[k] === "string" && a[k].trim() ? a[k].trim() : undefined);
      const side = one("side", ["long", "short"] as const), stance = one("stance", ["with", "against", "none"] as const), zone = text("zone");
      const idea = side ? inputsOf({ side, timeframe: one("timeframe", CONJECTURE_TFS), ...(stance ? { crowd: { stance } } : {}), ...(zone ? { zone: { level: zone } } : {}), not_priced_in: { fact: text("fact"), reading: one("reading", ["high", "low"] as const), event: text("event") } }) : null;
      const [cat, past] = await Promise.all([catalogOf(c, coinOf(a)), idea ? recallFor(c.kv, idea) : null]);
      const { forced, events, facts, bars, ...k } = cat;
      const h = a.horizon_h == null ? 336 : Number(a.horizon_h);
      if (!(h >= 12 && h <= 3360)) throw new InputError("horizon_h: 12 to 3360");
      const windows = [1, 3, 7, 14, 30].filter((w) => w <= Math.ceil(h / 24));
      const read = facts.map((f) => ({ id: f.id, label: f.label, unit: f.unit, source: f.source, venue: f.venue, windows: windows.map((w) => { const x = readSeries(f, w, h, k.at); return "error" in x ? { window_d: w, error: x.error } : { window_d: w, value: x.value, rank: Math.round(x.rank * 100) / 100, of_days: x.lookbackD, asOf: x.asOf }; }) }));
      return { ...k, horizon_h: h, past: idea ? past : "add side (and timeframe, stance, zone, fact, reading) to see past ideas like yours", facts: read, bars: Object.fromEntries(Object.entries(bars).map(([tf, b]) => [tf, b.length])), at: new Date(k.at).toISOString(), crowd: forced ? { side: forced.trappedSide, crowding: forced.crowding, at: forced.at, src: forced.crowdingSrc } : null, events: events.filter((e) => e.t > k.at && e.t < k.at + 30 * 86_400_000).map((e) => ({ id: e.id, name: e.name, at: new Date(e.t).toISOString() })) };
    }),
  },
  {
    name: "conjecture_submit",
    title: "Submit a conjecture",
    description:
      "The only way to start a trade on your own. You bring the view, code checks it; longs and shorts get the same checks. Give side, timeframe and horizon_h (3 to 20 bars of that chart). crowd: {stance: with|against|none, why}: where the trade stands to the crowd and why that pays on this horizon; code reads the crowded side itself and refuses a stance that does not match, and neither stance is favoured. not_priced_in, exactly one: {fact, window_d, reading: high|low} where the reading is in the outer fifth of its own past; {event} from the calendar inside the horizon; or {url, quote} code finds word for word on a known publisher's page dated inside the horizon. `why` says why it favours this side on this horizon. zone is the level it trades: on-chain, a range edge, any listed level, within what the chart usually covers in the horizon. entry is at_level (rests at the zone first; 1d and 1w only) or on_confirmation. confirm is one level check and one flow check. kill is the level that proves it wrong and becomes the stop, at least 1 ATR of the chart away. target is optional: left out, the stop trails and the owner decides when to sell. The crowded side code read is stamped on it; a missing or old reading is a refusal. different says what is different from the past ideas in the catalogue's `past`; it is kept with the trade and never decides anything. No probability, confidence, size or typed price: refused. The answer is accepted, or refused with every reason. A refusal is a normal answer: do not swap in another fact, window or level to get past it.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(ConjectureSchema),
    run: (a, c) => call(() => submitConjecture(c.kv, a, { now: now(c), by: by(c), key: c.caller.keyId, catalog: (coin) => catalogOf(c, coin), quote: (url, q) => checkQuote(url, q, quoteHosts(c.env), c.fetch) })),
    statusOf: (o) => ((o as { accepted?: boolean }).accepted ? 201 : 200),
  },
  {
    name: "conjecture_request",
    title: "Take risk off a conjecture",
    description: "After a conjecture is accepted you can only ask for less: cancel (its order has not filled), reduce (half the position at market) or close. The desk does it on its next pass on accounts set to auto and asks the owner elsewhere. Nothing here moves a stop away or adds size.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: { type: "object", properties: { id: { type: "string" }, action: { type: "string", enum: [...REQUESTS] }, reason: { type: "string", description: "Why, in a line." } }, required: ["id", "action", "reason"], additionalProperties: false },
    run: (a, c) => {
      const action = REQUESTS.find((x) => x === a.action);
      if (!action) throw new InputError(`action: ${REQUESTS.join(", ")}`);
      if (!reasonOf(a)) throw new InputError("reason: say why, in a line");
      return change(c, idOf(a), (s) => requestOn(s, action, reasonOf(a), { now: now(c), by: by(c) }));
    },
  },
  {
    name: "conjecture_different",
    title: "Say what is different this time",
    description: "Write on an accepted conjecture what is different from the past ideas like it, when the submit left it out. Kept with the trade and shown when a later idea is like this one. It changes nothing about the trade.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: { type: "object", properties: { id: { type: "string" }, different: { type: "string", description: "One or two sentences." } }, required: ["id", "different"], additionalProperties: false },
    run: (a, c) => {
      const text = String(a.different ?? "").trim();
      if (!text) throw new InputError("different: say it in a line");
      return change(c, idOf(a), (s) => sayDifferent(s, text, { now: now(c), by: by(c) }));
    },
  },
  {
    name: "cases_list",
    title: "The trade record",
    description:
      "Every trade idea and what came of it, newest first: conjectures (refused ones too), plans, the desk's own setups. Each has its result in R with its basis (real: the firm's own record; paper; as_written: graded on 1h candles to its own horizon), how it ended, the grade as written next to it, for a conjecture which of its four parts held, how far price went its way after it came off, and the reason once one is written. counts: made money, lost, stopped out, not filled, running, for real, paper and passed ideas. review_due=1: the ones that ended and still need a reason (case_review).",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: { coin: { type: "string" }, taken: { type: "string", enum: ["real", "paper", "passed"] }, outcome: { type: "string", enum: ["made_money", "lost", "not_filled", "running", "unknown"] }, review_due: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false },
    run: async (a, c) => {
      const s = (k: string) => (typeof a[k] === "string" && a[k].trim() ? a[k].trim() : undefined);
      return listCases(await readCases(c.kv), { coin: s("coin"), taken: s("taken"), outcome: s("outcome"), review_due: a.review_due === true || a.review_due === "1" || a.review_due === "true", ...(a.limit != null ? { limit: Number(a.limit) } : {}) });
    },
  },
  {
    name: "case_review",
    title: "Say why a trade worked or failed",
    description: "Write the reason a finished idea in the trade record worked or failed: which part of the idea was right or wrong, from what code checked and what you can cite. A right idea that was stopped out early is not a bad idea: say which it was. Saved as a trade_review in the agent journal, linked to the trade, and shown when a later idea is like it. It changes no trade.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Case id (cases_list)." }, why: { type: "string", description: "Two or three sentences." } }, required: ["id", "why"], additionalProperties: false },
    run: (a, c) => {
      const why = String(a.why ?? "").trim().slice(0, 1200);
      if (why.length < 10) throw new InputError("why: say it in a sentence or two");
      const id = String(a.id ?? "").trim().toUpperCase();
      return call(() => reviewCase(c.kv, c.journal, id, why, { now: now(c), by: `agent:${c.caller.name}` }));
    },
  },
  {
    name: "setup_update",
    title: "Change a setup",
    description: "Change the levels, timeframe, accounts, trigger, expiry, caps, crowd line, rationale or invalidation of a live setup. The desk re-sizes it, and the decider's last answer is cleared.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(UpdateSchema),
    run: async (a, c) => {
      if (a.narratives !== undefined) await storiesOf(a, c, (await readInbox(c.kv)).items.find((s) => s.id === idOf(a))?.coin);
      return change(c, idOf(a), (s) => updateSetup(s, a, { now: now(c), by: by(c), key: c.caller.keyId }));
    },
  },
  {
    name: "setup_annotate",
    title: "Annotate a setup",
    description: "Hydrate a setup: narrative, data, risk or a note, with your view (supports, against, neutral), sources (https) and optionally veto=true (the rules decider skips it at the trigger) or hold=true (it stops until released). Use setup_read for the verdict the desk acts on.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(AnnotateSchema),
    run: (a, c) => change(c, idOf(a), (s) => annotateSetup(s, a, { now: now(c), by: by(c) })),
  },
  {
    name: "setup_read",
    title: "Write the structured read on a setup",
    description:
      "The research distilled into what the desk acts on at the trigger: verdict (go, hold, skip), bias (long, short, neutral), the thesis, the invalidation, evidence lines (funding, OI, liquidation map, positioning, news) and sources. Every number those lines print is checked against what the server holds for the setup (its levels, what code derives from them, the trapped-side map); numbers with no source there are recorded in read.unbacked and the line is kept. The newest read replaces the last. At the trigger the desk skips on skip or a bias against the side, holds on hold, and otherwise takes at the size the account's limits give. There is no field for a confidence, a probability or a size: those would be guesses. An auto account sends only with a fresh read (SETUP_READ_MAX_AGE; by default until the next review wake, plus 30m); without one it falls back to approve. A read by the same key that armed the setup, or last changed its levels, does not count for that: someone else has to read it. Changing the levels clears the read. Nothing is sent by this call.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(ReadSchema),
    run: async (a, c) => {
      // Code's trapped-side map at write time, so the read records code's crowd next to the model's consensus.
      const map = await readForcedMap(c.kv).catch(() => null);
      return change(c, idOf(a), (s) => readSetupWrite(s, a, { now: now(c), by: by(c), key: c.caller.keyId, forced: map?.coins[s.coin] ?? null }));
    },
  },
  {
    name: "setup_hold",
    title: "Hold a setup",
    description: "Stop a logged or armed setup from firing until setup_release.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idReason,
    run: (a, c) => change(c, idOf(a), (s) => holdSetup(s, { now: now(c), by: by(c), reason: reasonOf(a) })),
  },
  {
    name: "setup_release",
    title: "Release a held setup",
    description: "Arm a held setup again.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idOnly,
    run: (a, c) => change(c, idOf(a), (s) => releaseSetup(s, { now: now(c), by: by(c), key: c.caller.keyId })),
  },
  {
    name: "setup_arm",
    title: "Arm a setup",
    description: "Arm a logged (or skipped) setup so its trigger is watched.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idOnly,
    run: (a, c) => change(c, idOf(a), (s) => armSetup(s, { now: now(c), by: by(c), key: c.caller.keyId })),
  },
  {
    name: "setup_cancel",
    title: "Cancel a setup",
    description: "Cancel a setup that has not filled. Orders already placed at a firm are not touched: cancel those there.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idReason,
    run: (a, c) => change(c, idOf(a), (s) => cancelSetup(s, { now: now(c), by: by(c), reason: reasonOf(a), key: c.caller.keyId })),
  },
  {
    name: "trade_fill",
    title: "Record a fill",
    description: "Mark a setup filled (open) at a price, with the quantity and account if known.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(FillSchema),
    run: (a, c) => change(c, idOf(a), (s) => fillSetup(s, a, { now: now(c), by: by(c) })),
  },
  {
    name: "trade_close",
    title: "Close a trade",
    description: "Close an open setup at a price; P&L is computed from the fill when not given.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(CloseSchema),
    run: (a, c) => change(c, idOf(a), (s) => closeSetup(s, a, { now: now(c), by: by(c) })),
  },
  {
    name: "trade_log",
    title: "Log a trade",
    description: "Log a trade he already took (filled), with its stop and targets, so the desk tracks it: an open setup in the inbox.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(LogTradeSchema),
    run: (a, c) => call(() => addSetup(c.kv, now(c), (taken) => logTrade(a, { now: now(c), by: by(c), taken }))),
    statusOf: () => 201,
  },
  {
    name: "desk_mode_set",
    title: "Set an account's mode",
    description: "dry (default: log only; the entries the desk left resting there are withdrawn) or approve (Propr approval queue, Breakout phone ticket). auto (Propr sends on a take, behind the desk's guards and TRADING_ENABLED) is switched on only from his signed-in desk page. Modes are stored per account in the engine's mode store (kv desk:modes). trade:execute only.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: { type: "object", properties: { account: { type: "string", description: "Desk account id (setups_inbox lists them)." }, mode: { type: "string", enum: [...ACCOUNT_MODES] } }, required: ["account", "mode"], additionalProperties: false },
    run: (a, c) =>
      call(async () => {
        // auto lets the desk send on its own: his signed-in session switches it on, never a key
        if (a.mode === "auto" && c.caller.keyId !== OWNER) throw new Refused("Switching an account to auto is yours alone: do it from the desk page signed in. A key can set dry or approve.");
        const account = String(a.account ?? "").trim();
        const modes = await setMode(c.kv, now(c), account, a.mode as AccountMode);
        // Dry sends nothing new; what this system left resting there is withdrawn by the desk's next pass.
        if (a.mode === "dry") await askWithdraw(c.kv, account, now(c));
        return { modes };
      }),
  },
];
