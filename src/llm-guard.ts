// The daily LLM guard. Every Claude call in the server goes through `guarded`: one KV INCR on a per-UTC-day counter
// before the provider call (over LLM_DAILY_CALLS: refused), and after the call its estimated USD cost is added to a
// second counter (over LLM_DAILY_USD: the next call is refused). It fails closed: a KV that cannot be reached refuses
// the call, and a refusal is a LlmCapError the caller shows, never an empty result.
import { outOfCredit } from "./ask/backend.ts";
import type { Kv } from "./journal/store.ts";

export const DEFAULT_DAILY_CALLS = 40;
export const DEFAULT_DAILY_USD = 5;
const DAY_MS = 86_400_000;
/** A day's counters outlive the day by one more, then expire on their own. */
const TTL_MS = 2 * DAY_MS;
/** The USD counter holds whole micro-dollars (INCRBY takes integers). */
const MICRO = 1_000_000;

export class LlmCapError extends Error {
  constructor(detail: string) {
    super(`daily LLM cap reached (${detail})`);
    this.name = "LlmCapError";
  }
}

export type LlmGuard = { kv: Kv; env: Record<string, string | undefined>; now?: () => number };

export type LlmUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
};

/** USD per million input / output tokens. Unknown models are priced as Opus, the dearest in use. */
const PRICES: Array<[RegExp, number, number]> = [
  [/haiku/, 1, 5],
  [/sonnet/, 3, 15],
  [/opus/, 4, 20],
];
const WEB_SEARCH_USD = 0.01;

export function estimateUsd(model: string | undefined, u: LlmUsage | undefined | null): number {
  if (!u) return 0;
  const [, inUsd, outUsd] = PRICES.find(([re]) => re.test(model ?? "")) ?? [/./, 4, 20];
  const inputs = (u.input_tokens ?? 0) + 1.25 * (u.cache_creation_input_tokens ?? 0) + 0.1 * (u.cache_read_input_tokens ?? 0);
  return (inputs * inUsd + (u.output_tokens ?? 0) * outUsd) / 1e6 + (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;
}

const limit = (raw: string | undefined, dflt: number) => {
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};
const day = (g: LlmGuard) => new Date((g.now ?? Date.now)()).toISOString().slice(0, 10);

/** Before the provider call. Throws LlmCapError when over a cap or when the counters cannot be read or written. */
export async function reserveLlmCall(g: LlmGuard): Promise<void> {
  const calls = limit(g.env.LLM_DAILY_CALLS, DEFAULT_DAILY_CALLS);
  const usd = limit(g.env.LLM_DAILY_USD, DEFAULT_DAILY_USD);
  let n: number;
  try {
    const spent = (Number(await g.kv.get(`llm:usd:${day(g)}`)) || 0) / MICRO;
    if (spent >= usd) throw new LlmCapError(`$${spent.toFixed(2)} spent today, LLM_DAILY_USD is ${usd}`);
    n = await g.kv.incrBy(`llm:calls:${day(g)}`, 1, TTL_MS);
  } catch (e) {
    if (e instanceof LlmCapError) throw e;
    throw new LlmCapError(`usage counter unreachable, refusing the call: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (n > calls) throw new LlmCapError(`${calls} calls a day, LLM_DAILY_CALLS`);
}

/** After the call: its cost goes on the USD counter. A failed write never loses the answer; the next reserve fails closed. */
export async function recordLlmUsage(g: LlmGuard, model: string | undefined, usage: LlmUsage | undefined | null): Promise<void> {
  const micro = Math.ceil(estimateUsd(model, usage) * MICRO);
  if (micro > 0) await g.kv.incrBy(`llm:usd:${day(g)}`, micro, TTL_MS).catch(() => {});
}

/** Run one provider call under the caps. `fn` returns the SDK's message (model and usage are read from it). */
export async function guarded<T extends { model?: string; usage?: LlmUsage | null }>(g: LlmGuard, fn: () => Promise<T>): Promise<T> {
  await reserveLlmCall(g);
  const msg = await fn().catch(async (e: unknown) => {
    // Refused for want of credits: nothing ran, so it takes none of the day's calls. Otherwise a day of these would reach
    // the cap, and the cap's refusal would stand where the Claude routine should be asked.
    if (outOfCredit(e)) await g.kv.incrBy(`llm:calls:${day(g)}`, -1, TTL_MS).catch(() => {});
    throw e;
  });
  await recordLlmUsage(g, msg.model, msg.usage);
  return msg;
}
