// The setups inbox over the agent API and MCP: he (or any client he connects) submits setups and logs trades
// straight into Tradespace, no PR and no hardcoded positions; the "tradespace events" routine hydrates them with
// annotations and a structured read. The desk loop on Ample (src/desk/inbox-run.ts) is the only thing that decides
// and routes: nothing here sends an order. Switching an account to auto is trade:execute (or his web session).
import { z } from "zod";
import { NotFound } from "../core/journal.ts";
import { Refused } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import {
  ACCOUNT_MODES, addSetup, annotateSetup, AnnotateSchema, armSetup, cancelSetup, changeSetup, CloseSchema, closeSetup,
  FillSchema, fillSetup, holdSetup, listInbox, LogTradeSchema, logTrade, newSetup, readInbox, readInboxState,
  readSetupWrite, ReadSchema, releaseSetup, SetupError, setMode, SubmitSchema, updateSetup, UpdateSchema,
  type AccountMode,
} from "../desk/inbox.ts";
import type { Tool, ToolCtx } from "./tools.ts";
import { readForcedMap } from "../watch/forced-store.ts";

/** The routine's env key (THESIS_AGENT_KEY): its submits are logged, not armed, unless SETUP_ROUTINE_ARMS=1. */
export const ROUTINE_KEY_ID = "env:THESIS_AGENT_KEY";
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

const change = (c: ToolCtx, id: string, fn: Parameters<typeof changeSetup>[3]) => call(() => changeSetup(c.kv, id, now(c), fn));

export const SETUP_TOOLS: Tool[] = [
  {
    name: "setups_inbox",
    title: "List the setups inbox",
    description:
      "His setups and logged trades on the desk, newest first, with each account's mode (dry, approve, auto) and the desk's latest account view (balance, room to the daily limit and the floor). state: live (logged, armed, held: the default), all, or one state. Each setup carries its levels, the desk's sizing preview, annotations, the routine's structured read, the decider's last answer and its events.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: { type: "object", properties: { state: { type: "string", description: "live (default), all, logged, armed, held, fired, skipped, open, closed, cancelled, expired" }, account: { type: "string" }, coin: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 300 } }, additionalProperties: false },
    run: async (a, c) => {
      const [doc, st] = await Promise.all([readInbox(c.kv), readInboxState(c.kv)]);
      return { ...listInbox(doc, { ...a, state: a.state ?? "live" }), desk: st };
    },
  },
  {
    name: "setup_get",
    title: "Read one setup",
    description: "One setup by id, with everything on it.",
    scope: "journal:read",
    readOnly: true,
    inputSchema: idOnly,
    run: async (a, c) => {
      const id = idOf(a).toUpperCase();
      const s = (await readInbox(c.kv)).items.find((x) => x.id === id);
      if (!s) throw new NotFound(`no setup ${id}`);
      return s;
    },
  },
  {
    name: "setup_submit",
    title: "Submit a setup",
    description:
      "A trade plan into the desk: coin, side, limit entries (a ladder when several) or a market entry, stop, 1 to 6 targets, the target accounts (empty: every enabled account), an optional trigger (default for a limit: price reaches the nearest entry), expiry (default 72 h), a risk cap and an R:R bar, the rationale and the invalidation. thesis_id: the ledger thesis it rests on (warned when missing); while it is open the setup can wait, and once it is invalidated or closed the setup goes stale and never fires. timing: {checks: ledger check objects (the same kinds as a thesis claim), forced: true to need the side opposite the trade trapped and breaking}; the watch reads it each tick (armed: waiting for trigger, never decided; triggered: the normal flow below). Armed by default: when the trigger is met the desk asks the decider and routes a take by each account's mode (dry logs it, approve queues it, auto sends it to Propr behind the desk's guards). arm=false only logs it. The desk sizes it for each account within a minute (preview). Nothing is sent by this call.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(SubmitSchema),
    run: async (a, c) => {
      const s = await call(() => addSetup(c.kv, now(c), (taken) => newSetup(c.caller.keyId === ROUTINE_KEY_ID && c.env.SETUP_ROUTINE_ARMS !== "1" ? { ...a, arm: false } : a, { now: now(c), by: by(c), taken })));
      return s.thesisId ? s : { ...s, warnings: ["no thesis_id: no ledger thesis gates this setup; name the one it rests on (theses lists them)"] };
    },
    statusOf: () => 201,
  },
  {
    name: "setup_update",
    title: "Change a setup",
    description: "Change the levels, accounts, trigger, expiry, caps, rationale or invalidation of a live setup. The desk re-sizes it, and the decider's last answer is cleared.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(UpdateSchema),
    run: (a, c) => change(c, idOf(a), (s) => updateSetup(s, a, { now: now(c), by: by(c) })),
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
      "The research distilled into what the desk acts on at the trigger: verdict (go, hold, skip), bias (long, short, neutral), confidence 0 to 1, size_mult 0.1 to 1 (scales each ticket's risk down; never above the account's policy), the thesis, the invalidation, evidence lines (funding, OI, liquidation map, positioning, news) and sources. The newest read replaces the last. At the trigger the desk skips on skip or a bias against the side, holds on hold or a confidence under its bar, and otherwise takes with the size scaled. An auto account sends only with a fresh read (SETUP_READ_MAX_AGE; by default until the next review wake, plus 30m); without one it falls back to approve. Nothing is sent by this call.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: schema(ReadSchema),
    run: async (a, c) => {
      // Code's trapped-side map at write time, so the read records code's crowd next to the model's consensus.
      const map = await readForcedMap(c.kv).catch(() => null);
      return change(c, idOf(a), (s) => readSetupWrite(s, a, { now: now(c), by: by(c), forced: map?.coins[s.coin] ?? null }));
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
    run: (a, c) => change(c, idOf(a), (s) => releaseSetup(s, { now: now(c), by: by(c) })),
  },
  {
    name: "setup_arm",
    title: "Arm a setup",
    description: "Arm a logged (or skipped) setup so its trigger is watched.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idOnly,
    run: (a, c) => change(c, idOf(a), (s) => armSetup(s, { now: now(c), by: by(c) })),
  },
  {
    name: "setup_cancel",
    title: "Cancel a setup",
    description: "Cancel a setup that has not filled. Orders already placed at a firm are not touched: cancel those there.",
    scope: "journal:write",
    readOnly: false,
    inputSchema: idReason,
    run: (a, c) => change(c, idOf(a), (s) => cancelSetup(s, { now: now(c), by: by(c), reason: reasonOf(a) })),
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
    description: "dry (default: log only) or approve (Propr approval queue, Breakout phone ticket). auto (Propr sends on a take, behind the desk's guards, DESK_DRY and the firm's live flags) is switched on only from his signed-in desk page. trade:execute only.",
    scope: "trade:execute",
    readOnly: false,
    inputSchema: { type: "object", properties: { account: { type: "string", description: "Desk account id (setups_inbox lists them)." }, mode: { type: "string", enum: [...ACCOUNT_MODES] } }, required: ["account", "mode"], additionalProperties: false },
    run: (a, c) =>
      call(async () => {
        // auto lets the desk send on its own: his signed-in session switches it on, never a key
        if (a.mode === "auto" && c.caller.keyId !== OWNER) throw new Refused("Switching an account to auto is yours alone: do it from the desk page signed in. A key can set dry or approve.");
        return { modes: await setMode(c.kv, now(c), String(a.account ?? ""), a.mode as AccountMode) };
      }),
  },
];
