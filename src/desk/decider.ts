// The decider: who says take, skip or hold when an armed setup's trigger is met. Pluggable, one contract
// (docs/decider.md):
//
//   input   DeciderInput: the hydrated setup (his levels, rationale, every annotation the routine or he added), the
//           live market (mark, 1h ATR, the radar's signals and idea on the coin), every target account's state
//           (balance, equity, room to the daily limit and the floor, open positions, mode) and the desk's guards
//   output  DeciderOutput: { decision: take | skip | hold, reason, accounts?, hold_minutes? }
//
// Two implementations:
//   rules     (default) code only: a veto annotation skips, R:R under the bar skips, a mark already past the stop skips,
//             SETUP_RULES_REQUIRE_CONTEXT=1 holds a setup no one has hydrated recently, everything else takes
//             SETUP_RULES_MAX_FUNDING_BPS skips a side the perp market already crowds (funding at signal time).
//             The routine's fresh structured read (setup_read) is an input: skip/hold verdicts and a bias against the
//             side stop it, confidence under SETUP_READ_MIN_CONFIDENCE holds, size_mult scales the risk down
//   external  POST the input as JSON to SETUP_DECIDER_URL (Bearer SETUP_DECIDER_TOKEN), answer within
//             SETUP_DECIDER_TIMEOUT_MS; a failure, a timeout or a bad answer falls back to SETUP_DECIDER_FALLBACK
//             (hold by default, or rules, or skip). Any provider or service plugs in here.
//   llm       Claude through the SDK with ANTHROPIC_API_KEY and the prompt in prompts/setup-decider.md (edit it
//             freely; SETUP_DECIDER_PROMPT names another file). No key, no credits or a bad answer: the rules decide.
//
// The routine's research reaches every decider the same way: annotations on the setup (narrative, data, risk), a veto
// (skip) or a hold, all written to Upstash before the trigger. The routine never sends anything.
//
// Whatever the decider says, a take still goes through the desk's guards and sizing (proposeOpen) and each account's
// mode, and nothing reaches a firm unless DESK_DRY is off and the firm's own live flags are on.
import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { guarded } from "../llm-guard.ts";
import { formatTimeframe, longestGap, reviewCadence, tfEnv } from "../timeframe.ts";
import type { Kv } from "../journal/store.ts";
import type { Fetch } from "../http.ts";
import { MIN_RR, rrAfterFees } from "../plan/gate.ts";
import { FEE } from "../journal/firms.ts";
import { DECISIONS, freshRead, type AccountMode, type AccountView, type Decision, type ManualSetup } from "./inbox.ts";
import type { GuardCfg, RadarSignal } from "./tools.ts";
import type { ForcedFlow } from "../watch/forced.ts";

export const DECIDER_CONTRACT_VERSION = 1;

export interface DeciderInput {
  version: typeof DECIDER_CONTRACT_VERSION;
  at: string;
  setup: ManualSetup;
  trigger: { op: "above" | "below"; level: number } | null;
  market: { coin: string; mid: number; atr1h: number | null; rr: number | null; signals: RadarSignal[]; idea: unknown | null; perp: PerpCtx | null; forced?: ForcedFlow | null };
  accounts: (AccountView & { mode: AccountMode })[];
  guards: GuardCfg & { maxFiresPerWindow: number; windowMin: number; firesInWindow: number };
}

/** The perp market at signal time (Hyperliquid's asset context, read at the trigger, not cached). */
export interface PerpCtx {
  at: string;
  /** Hourly funding rate as a fraction (0.0000125 = 0.125 bps/h). */
  fundingHourly: number;
  oiUsd: number;
  dayVolumeUsd: number;
  change24hPct: number | null;
  /** Mark vs oracle, % (positive: perp over spot). */
  premiumPct: number | null;
}

export const DeciderOutputSchema = z
  .object({
    decision: z.enum(DECISIONS),
    reason: z.string().trim().min(1).max(600),
    accounts: z.array(z.string().trim().min(1)).max(10).optional(),
    hold_minutes: z.number().positive().max(24 * 60).optional(),
    risk_scale: z.number().min(0.1).max(1).optional(),
  })
  .passthrough();
/** risk_scale: 0.1 to 1, shrinks each ticket's risk below the account's policy (never above). */
export type DeciderOutput = { decision: Decision; reason: string; accounts?: string[]; hold_minutes?: number; risk_scale?: number };

export interface Decider {
  name: string;
  decide(x: DeciderInput): Promise<DeciderOutput>;
}

type Env = Record<string, string | undefined>;
const numEnv = (env: Env, k: string, d: number, min: number, max: number) => {
  const v = Number(env[k]?.trim() || NaN);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
};

export interface RulesCfg { minRR: number; requireContext: boolean; contextMaxAgeMin: number; holdMin: number; maxFundingBps: number | null; readMaxAgeMin: number; readMinConfidence: number }
/** How long a read stays fresh. SETUP_READ_MAX_AGE as a timeframe (2h, "90 minutes"); by default the longest wait
 *  between two review wakes plus 30m, so a read written on one review lasts until the next (4h30m on the scan
 *  schedule), or 3h with reviews off. */
export const readMaxAgeMin = (env: Env) => {
  const gap = longestGap(reviewCadence(env, () => {}));
  return tfEnv(env, ["SETUP_READ_MAX_AGE", "SETUP_READ_MAX_AGE_MIN"], gap === null ? 180 : Math.min(10_080, gap + 30), 5, 10_080);
};
export const rulesCfg = (env: Env): RulesCfg => ({
  readMaxAgeMin: readMaxAgeMin(env),
  readMinConfidence: numEnv(env, "SETUP_READ_MIN_CONFIDENCE", 0.6, 0, 1),
  maxFundingBps: env.SETUP_RULES_MAX_FUNDING_BPS?.trim() ? numEnv(env, "SETUP_RULES_MAX_FUNDING_BPS", 1, 0.01, 100) : null,
  // never under the gate's floor (src/plan/gate.ts MIN_RR = 2): an env var can only raise it
  minRR: numEnv(env, "SETUP_RULES_MIN_RR", MIN_RR, MIN_RR, 20),
  requireContext: env.SETUP_RULES_REQUIRE_CONTEXT === "1",
  contextMaxAgeMin: tfEnv(env, ["SETUP_RULES_CONTEXT_MAX_AGE", "SETUP_RULES_CONTEXT_MAX_AGE_MIN"], 240, 10, 10_080),
  holdMin: tfEnv(env, ["SETUP_HOLD", "SETUP_HOLD_MINUTES"], 15, 1, 1440),
});

/** The higher firm fee per side, as a fraction: the decider does not know which account a setup lands on. */
const GATE_FEE = Math.max(...Object.values(FEE)) / 100;

/** R:R to TP1 after fees at the full fill and at every partial fill (equal weights, nearest rung first): the lowest,
 * rounded to 2 decimals. A market entry is taken at the mark. Null without a target or a stop on the wrong side. */
export function gateRR(s: Pick<ManualSetup, "entries" | "stop" | "targets" | "side">, mid: number): number | null {
  const tp = s.targets[0];
  if (tp == null) return null;
  const rungs = s.entries.length ? [...s.entries].sort((a, b) => (s.side === "short" ? a - b : b - a)) : [mid];
  if (rungs.some((e) => (s.side === "short" ? e >= s.stop : e <= s.stop))) return null;
  let worst = Infinity, sum = 0;
  for (let n = 1; n <= rungs.length; n++) {
    sum += rungs[n - 1]!;
    worst = Math.min(worst, rrAfterFees(s.side, sum / n, s.stop, tp, GATE_FEE));
  }
  return Math.round(worst * 100) / 100;
}

/**
 * The gates code applies before any decider is asked, rules, llm or external alike (inbox-run.ts): a refusal here is
 * final, a decider can only be stricter. Null: every gate passed. Pure apart from the clock in `x.at`.
 */
export function codeGate(x: DeciderInput, cfg: RulesCfg): DeciderOutput | null {
  const s = x.setup;
  const veto = [...s.annotations].reverse().find((a) => a.veto);
  if (veto) return { decision: "skip", reason: `vetoed by ${veto.by}: ${veto.text.slice(0, 200)}` };
  const mid = x.market.mid;
  if (s.side === "long" ? mid <= s.stop : mid >= s.stop) return { decision: "skip", reason: `the mark ${mid} is already past the stop ${s.stop}` };
  const bar = Math.max(MIN_RR, s.minRR ?? cfg.minRR);
  const rr = gateRR(s, mid);
  if (rr == null || rr < bar) return { decision: "skip", reason: `R:R ${rr ?? "n/a"} to TP1 after fees (worst partial fill) under ${bar}` };
  const f = x.market.perp?.fundingHourly;
  if (cfg.maxFundingBps != null && f != null) {
    const bps = f * 10_000;
    if (s.side === "long" ? bps > cfg.maxFundingBps : bps < -cfg.maxFundingBps) return { decision: "skip", reason: `funding ${bps.toFixed(3)} bps/h: the ${s.side} side is crowded (limit ${cfg.maxFundingBps})` };
  }
  const read = freshRead(s, Date.parse(x.at), cfg.readMaxAgeMin);
  if (read) {
    const who = `${read.by}'s read (${read.verdict}, ${read.bias} ${read.confidence})`;
    if (read.verdict === "skip") return { decision: "skip", reason: `${who}: ${read.thesis.slice(0, 200)}` };
    if (read.bias !== "neutral" && read.bias !== s.side) return { decision: "skip", reason: `${who} is against the ${s.side}: ${read.thesis.slice(0, 200)}` };
    if (read.verdict === "hold") return { decision: "hold", reason: `${who} says wait: ${read.thesis.slice(0, 200)}`, hold_minutes: cfg.holdMin };
    if (read.confidence < cfg.readMinConfidence) return { decision: "hold", reason: `${who} under the ${cfg.readMinConfidence} confidence bar`, hold_minutes: cfg.holdMin };
  }
  if (cfg.requireContext && !read) {
    const since = Date.parse(x.at) - cfg.contextMaxAgeMin * 60_000;
    const fresh = s.annotations.filter((a) => (a.kind === "narrative" || a.kind === "data") && Date.parse(a.at) >= since);
    if (!fresh.length) return { decision: "hold", reason: `no narrative or data annotation in the last ${formatTimeframe(cfg.contextMaxAgeMin)}`, hold_minutes: cfg.holdMin };
  }
  return null;
}

/** Code only: the gates, then take. Pure apart from the clock in `x.at`. */
export function rulesDecider(cfg: RulesCfg): Decider {
  return {
    name: "rules",
    async decide(x) {
      const refused = codeGate(x, cfg);
      if (refused) return refused;
      const s = x.setup;
      const mid = x.market.mid;
      const bar = Math.max(MIN_RR, s.minRR ?? cfg.minRR);
      const rr = gateRR(s, mid);
      const read = freshRead(s, Date.parse(x.at), cfg.readMaxAgeMin);
      const against = s.annotations.filter((a) => a.view === "against").length;
      return {
        decision: "take",
        reason: `R:R ${rr} ≥ ${bar}, no veto${read ? `, ${read.by}'s read ${read.bias} ${read.confidence}${read.sizeMult < 1 ? ` (size x${read.sizeMult})` : ""}` : ", no fresh read"}${against ? `, ${against} annotation(s) against noted` : ""}`,
        ...(read && read.sizeMult < 1 ? { risk_scale: read.sizeMult } : {}),
      };
    },
  };
}

export interface ExternalCfg { url: string; token: string | null; timeoutMs: number; fallback: "hold" | "rules" | "skip" }

export function externalCfg(env: Env): ExternalCfg | null {
  const url = env.SETUP_DECIDER_URL?.trim();
  if (!url || !/^https?:\/\//.test(url)) return null;
  const fb = env.SETUP_DECIDER_FALLBACK?.trim().toLowerCase();
  return { url, token: env.SETUP_DECIDER_TOKEN?.trim() || null, timeoutMs: numEnv(env, "SETUP_DECIDER_TIMEOUT_MS", 20_000, 1000, 120_000), fallback: fb === "rules" || fb === "skip" ? fb : "hold" };
}

/** POSTs the input to his endpoint. Any failure is answered by the fallback, never thrown. */
export function externalDecider(cfg: ExternalCfg, rules: Decider, holdMin: number, fetchFn: Fetch = fetch): Decider {
  const fallback = async (x: DeciderInput, why: string): Promise<DeciderOutput> => {
    if (cfg.fallback === "rules") {
      const r = await rules.decide(x);
      return { ...r, reason: `external decider failed (${why}); rules: ${r.reason}` };
    }
    if (cfg.fallback === "skip") return { decision: "skip", reason: `external decider failed (${why})` };
    return { decision: "hold", reason: `external decider failed (${why}); holding`, hold_minutes: holdMin };
  };
  return {
    name: "external",
    async decide(x) {
      let res: Response;
      try {
        res = await fetchFn(cfg.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}) },
          body: JSON.stringify(x),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
      } catch (e) {
        return fallback(x, (e as Error).name === "TimeoutError" ? `no answer in ${cfg.timeoutMs} ms` : String((e as Error).message).slice(0, 120));
      }
      if (!res.ok) return fallback(x, `HTTP ${res.status}`);
      const body = await res.json().catch(() => null);
      const p = DeciderOutputSchema.safeParse(body);
      if (!p.success) return fallback(x, `bad answer: ${p.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ").slice(0, 200)}`);
      return { decision: p.data.decision, reason: p.data.reason, ...(p.data.accounts ? { accounts: p.data.accounts } : {}), ...(p.data.hold_minutes ? { hold_minutes: p.data.hold_minutes } : {}), ...(p.data.risk_scale ? { risk_scale: p.data.risk_scale } : {}) };
    },
  };
}

// ---------- llm: Claude with his key and the prompt in the repo ----------

export const LLM_DECIDER_MODEL = "claude-opus-5-5";
export const LLM_DECIDER_PROMPT_FILE = "prompts/setup-decider.md";

const LLM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    decision: { type: "string", enum: ["take", "skip", "hold"] },
    reason: { type: "string", description: "One or two plain sentences: the deciding evidence." },
    accounts: { type: "array", items: { type: "string" }, description: "Subset of the input accounts to send to; empty means all targets." },
    hold_minutes: { type: "number", description: "With hold: minutes until the trigger is re-checked (5 to 240). 0 otherwise." },
    risk_scale: { type: "number", description: "0.1 to 1: share of the account's normal risk to use. 1 is full size." },
  },
  required: ["decision", "reason", "accounts", "hold_minutes", "risk_scale"],
};

export interface LlmCfg { apiKey: string; model: string; prompt: string; promptFile: string; timeoutMs: number }

export function llmCfg(env: Env, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): LlmCfg | { error: string } {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return { error: "ANTHROPIC_API_KEY is not set" };
  const promptFile = env.SETUP_DECIDER_PROMPT?.trim() || LLM_DECIDER_PROMPT_FILE;
  let prompt: string;
  try { prompt = readFile(promptFile).trim(); } catch (e) { return { error: `${promptFile} unreadable: ${(e as Error).message}` }; }
  if (!prompt) return { error: `${promptFile} is empty` };
  return { apiKey, model: env.SETUP_DECIDER_MODEL?.trim() || LLM_DECIDER_MODEL, prompt, promptFile, timeoutMs: numEnv(env, "SETUP_DECIDER_TIMEOUT_MS", 60_000, 5000, 300_000) };
}

/** The setup and its context as the model reads it: JSON, with the bulky preview and event history trimmed. */
export function llmUserText(x: DeciderInput): string {
  const s = x.setup;
  const setup = { ...s, events: s.events.slice(-8), preview: s.preview ? { at: s.preview.at, lines: s.preview.lines.slice(0, 6) } : null };
  return `Decide this setup now. Contract version ${x.version}, time ${x.at}.\n\n${JSON.stringify({ ...x, setup }, null, 1)}`;
}

/** Claude decides; any failure (no credits, rate limit, refusal, bad JSON, the daily LLM caps) goes to the rules. */
export function llmDecider(cfg: LlmCfg, rules: Decider, guard: { kv: Kv; env: Env } | null, fetchFn?: Fetch): Decider {
  const client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: 1, timeout: cfg.timeoutMs, ...(fetchFn ? { fetch: fetchFn } : {}) });
  const fallback = async (x: DeciderInput, why: string): Promise<DeciderOutput> => {
    const r = await rules.decide(x);
    return { ...r, reason: `llm decider unavailable (${why}); rules: ${r.reason}`.slice(0, 600) };
  };
  return {
    name: "llm",
    async decide(x) {
      const call = () => client.beta.messages.create({
        model: cfg.model,
        max_tokens: 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: cfg.prompt,
        output_config: { effort: "high", format: { type: "json_schema", schema: LLM_SCHEMA } },
        messages: [{ role: "user", content: llmUserText(x) }],
      });
      let msg: Anthropic.Beta.BetaMessage;
      try {
        msg = guard ? await guarded(guard, call) : await call();
      } catch (e) {
        if (e instanceof Anthropic.APIError) return fallback(x, `API ${e.status ?? ""} ${e.message}`.trim().slice(0, 140));
        return fallback(x, String((e as Error).message).slice(0, 140));
      }
      if (msg.stop_reason === "refusal") return fallback(x, `declined (${msg.stop_details?.category ?? "unspecified"})`);
      if (msg.stop_reason === "max_tokens") return fallback(x, "ran out of tokens");
      const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      let body: unknown;
      try { body = JSON.parse(text); } catch { return fallback(x, "answer was not JSON"); }
      const b = (body ?? {}) as { hold_minutes?: number; risk_scale?: number };
      const rs = typeof b.risk_scale === "number" ? Math.min(1, Math.max(0.1, b.risk_scale)) : undefined;
      const p = DeciderOutputSchema.safeParse({ ...(body as object), hold_minutes: b.hold_minutes || undefined, risk_scale: rs });
      if (!p.success) return fallback(x, "answer did not fit the contract");
      const known = new Set(x.accounts.map((a) => a.id));
      const accounts = (p.data.accounts ?? []).filter((id) => known.has(id));
      return {
        decision: p.data.decision, reason: p.data.reason,
        ...(accounts.length ? { accounts } : {}),
        ...(p.data.decision === "hold" ? { hold_minutes: Math.min(240, Math.max(5, p.data.hold_minutes ?? 15)) } : {}),
        ...(p.data.decision === "take" && p.data.risk_scale != null && p.data.risk_scale < 1 ? { risk_scale: p.data.risk_scale } : {}),
      };
    },
  };
}

/** SETUP_DECIDER=rules (default), external or llm. A missing URL or key falls back to the rules and says so. */
export function deciderFromEnv(env: Env, fetchFn?: Fetch, guard?: { kv: Kv; env: Env }): { decider: Decider; note: string } {
  const rc = rulesCfg(env);
  const rules = rulesDecider(rc);
  const want = env.SETUP_DECIDER?.trim().toLowerCase() || "rules";
  const rulesNote = `rules (min R:R ${rc.minRR}${rc.maxFundingBps != null ? `, funding limit ${rc.maxFundingBps} bps/h` : ""}${rc.requireContext ? `, context within ${formatTimeframe(rc.contextMaxAgeMin)} required` : ""})`;
  if (want === "llm") {
    const lc = llmCfg(env);
    if ("error" in lc) return { decider: rules, note: `SETUP_DECIDER=llm but ${lc.error}: using ${rulesNote}` };
    return { decider: llmDecider(lc, rules, guard ?? null, fetchFn), note: `llm (${lc.model}, prompt ${lc.promptFile}, fallback ${rulesNote})` };
  }
  if (want !== "external") return { decider: rules, note: rulesNote };
  const ec = externalCfg(env);
  if (!ec) return { decider: rules, note: `SETUP_DECIDER=external but SETUP_DECIDER_URL is not set: using ${rulesNote}` };
  return { decider: externalDecider(ec, rules, rc.holdMin, fetchFn), note: `external (${new URL(ec.url).host}, fallback ${ec.fallback})` };
}
