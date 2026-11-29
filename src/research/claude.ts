// The one way research talks to Claude: the SDK's beta streaming call, collected with finalMessage(). Injected as a
// function so tests stub it (no network in tests).
//   - server-side refusal fallbacks (`fallbacks: "default"` under the server-side-fallback-2026-07-01 beta)
//   - `pause_turn` (the server's tool loop paused): append the assistant content and call again, at most 4 times
//   - `refusal` and `max_tokens` are errors; usage and web searches are summed over every call
import Anthropic from "@anthropic-ai/sdk";
import { guarded, type LlmGuard } from "../llm-guard.ts";
import type { BetaContentBlock, BetaMessage, BetaMessageParam, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";

export const RESEARCH_MODEL_DEFAULT = "claude-opus-5-5";
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
export const MAX_CONTINUATIONS = 4;
export const MAX_TOKENS = 64_000;

/** Stream one request and return the final message. */
export type MessagesStream = (params: BetaMessageStreamParams) => Promise<BetaMessage>;

/** Every call goes through the daily caps (src/llm-guard.ts): over a cap it throws LlmCapError before the API is reached. */
export function sdkStream(apiKey: string, guard: LlmGuard): MessagesStream {
  const client = new Anthropic({ apiKey, maxRetries: 2 });
  return (params) => guarded(guard, () => client.beta.messages.stream(params).finalMessage());
}

export const researchModel = (env: Record<string, string | undefined>) => env.RESEARCH_MODEL?.trim() || RESEARCH_MODEL_DEFAULT;

export class ResearchError extends Error {
  constructor(
    message: string,
    readonly code: "refusal" | "max_tokens" | "pause_limit" | "bad_output" | "api",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ResearchError";
  }
}

export type RunResult = {
  final: BetaMessage;
  /** Every content block of every call, in order (for sources). */
  blocks: BetaContentBlock[];
  usage: { input_tokens: number; output_tokens: number; web_searches: number };
};

/** One request, continued through pause_turn. `params.messages` is the starting conversation. */
export async function runToEnd(call: MessagesStream, params: BetaMessageStreamParams): Promise<RunResult> {
  const messages: BetaMessageParam[] = params.messages.slice();
  const blocks: BetaContentBlock[] = [];
  const usage = { input_tokens: 0, output_tokens: 0, web_searches: 0 };
  for (let i = 0; ; i++) {
    let msg: BetaMessage;
    try {
      msg = await call({ ...params, messages });
    } catch (e) {
      throw apiError(e);
    }
    blocks.push(...msg.content);
    const u = msg.usage;
    usage.input_tokens += (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
    usage.output_tokens += u?.output_tokens ?? 0;
    const counted = u?.server_tool_use?.web_search_requests;
    usage.web_searches += typeof counted === "number" ? counted : msg.content.filter((b) => b.type === "server_tool_use" && b.name === "web_search").length;
    if (msg.stop_reason === "refusal") {
      const cat = msg.stop_details?.category ?? "unspecified";
      throw new ResearchError(`Claude declined this request (category: ${cat}).`, "refusal");
    }
    if (msg.stop_reason === "max_tokens") throw new ResearchError("Claude ran out of output room before finishing.", "max_tokens");
    if (msg.stop_reason === "pause_turn") {
      if (i >= MAX_CONTINUATIONS) throw new ResearchError(`Still paused after ${MAX_CONTINUATIONS} continuations.`, "pause_limit");
      messages.push({ role: "assistant", content: msg.content });
      continue;
    }
    return { final: msg, blocks, usage };
  }
}

/** runToEnd plus the JSON Claude wrote. Output that is not the JSON asked for gets one more call, then fails (each call is
 * counted by the daily caps, src/llm-guard.ts). */
export async function runToJson(call: MessagesStream, params: BetaMessageStreamParams): Promise<RunResult & { raw: unknown }> {
  for (let attempt = 0; ; attempt++) {
    const r = await runToEnd(call, params);
    try {
      return { ...r, raw: parseJsonOutput(r.final.content) };
    } catch (e) {
      if (attempt > 0 || !(e instanceof ResearchError) || e.code !== "bad_output") throw e;
    }
  }
}

/** SDK errors as one readable line, by type. Anything else is passed through. */
export function apiError(e: unknown): unknown {
  if (e instanceof ResearchError) return e;
  if (e instanceof Anthropic.RateLimitError) return new ResearchError("Claude API is rate limited right now. Try again later.", "api", { cause: e });
  if (e instanceof Anthropic.AuthenticationError) return new ResearchError("Claude API rejected the key (ANTHROPIC_API_KEY).", "api", { cause: e });
  if (e instanceof Anthropic.APIConnectionError) return new ResearchError("Couldn't reach the Claude API.", "api", { cause: e });
  if (e instanceof Anthropic.APIError) return new ResearchError(`Claude API error ${e.status ?? ""}: ${e.message}`.trim(), "api", { cause: e });
  return e;
}

/** The JSON object Claude wrote: the last text block, else the trailing text blocks joined, else the outermost braces. */
export function parseJsonOutput(content: BetaContentBlock[]): unknown {
  const texts = content.map((b) => (b.type === "text" ? b.text : null));
  const tries: string[] = [];
  const last = [...texts].reverse().find((t) => t != null);
  if (last != null) tries.push(last);
  const tail: string[] = [];
  for (let i = texts.length - 1; i >= 0 && texts[i] != null; i--) tail.unshift(texts[i]!);
  const joined = tail.join("");
  tries.push(joined);
  const all = texts.filter((t) => t != null).join("");
  for (const s of [joined, all]) {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) tries.push(s.slice(a, b + 1));
  }
  for (const t of tries) {
    try {
      const v = JSON.parse(t.trim());
      if (v && typeof v === "object") return v;
    } catch {}
  }
  throw new ResearchError("Claude's answer wasn't the JSON asked for.", "bad_output");
}

/** The system prompt as one cached block (stable text only; the day's data goes in the user turn). */
export const cachedSystem = (text: string) => [{ type: "text" as const, text, cache_control: { type: "ephemeral" as const } }];

export const strings = (x: unknown, max = 12, len = 400): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => s.trim().slice(0, len)).slice(0, max) : []);
