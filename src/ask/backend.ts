// Who does the writing and reading Claude does for the desk (notes, reviews, plan research, the regime thesis, goal and
// Simulate chat, the desk's agent, screenshots, the journal's edit pass). By default the Anthropic API with ANTHROPIC_API_KEY set, and the
// Claude routine, which answers over /api/v1/asks (src/ask/service.ts), without a key or when the API refuses because the
// account has no credits left. The setting on Agents (AI_CHOICE_KEY, read at each request) can keep it to one of the two.
// The desk's own decider, the watch and "Ask Claude" on an idea don't read it.
import type { Kv } from "../journal/store.ts";
import { routineOn } from "../agent/env-key.ts";
import { routineTarget } from "../watch/wake.ts";

type Env = Record<string, string | undefined>;
export type AiBackend = "api" | "routine" | "off";

export const apiKey = (env: Env): string | null => env.ANTHROPIC_API_KEY?.trim() || null;
/** Can the routine be asked? Without its token it can't be started, and without AGENT_KEY it couldn't answer. */
export const canAsk = (env: Env): boolean => !!routineTarget(env).token && routineOn(env);

/** The owner's setting: "auto" is the API first and the routine as its fallback; the others are that one only. */
export type AiChoice = "auto" | "routine" | "api";
export const AI_CHOICES: readonly AiChoice[] = ["auto", "routine", "api"];
export const AI_CHOICE_KEY = "ai:choice";
export const isAiChoice = (v: unknown): v is AiChoice => AI_CHOICES.includes(v as AiChoice);
/** Nothing stored is "auto". A store that can't be read throws: a guess could spend on the API against "routine only". */
export const readAiChoice = async (kv: Kv): Promise<AiChoice> => {
  const v = await kv.get(AI_CHOICE_KEY);
  return isAiChoice(v) ? v : "auto";
};

/** Who is asked first, whether the routine takes over when the API's credits are gone, and what a page says when nobody can. */
export type AiPlan = { first: AiBackend; fallback: boolean; off: string };
export function aiPlan(env: Env, choice: AiChoice): AiPlan {
  const api = !!apiKey(env);
  const routine = canAsk(env);
  if (choice === "api") return { first: api ? "api" : "off", fallback: false, off: "Claude is set to use only the API, and the server has no API key. Change it on Agents, under How Claude answers." };
  if (choice === "routine") return { first: routine ? "routine" : "off", fallback: false, off: "Claude is set to use only the routine, and the server can’t start it. Change it on Agents, under How Claude answers." };
  return { first: api ? "api" : routine ? "routine" : "off", fallback: api && routine, off: AI_OFF };
}

/** The API refused because the account can't pay: 402 billing_error, or the 400 that says the credit balance is too low.
 * Every other refusal (a rejected key, a rate limit, a spend limit he set, an outage) stays the error it is. Looks
 * through the errors the callers wrap it in. */
export function outOfCredit(e: unknown): boolean {
  for (let x = e, i = 0; x && typeof x === "object" && i < 6; x = (x as { cause?: unknown }).cause, i++) {
    const { status, type, message } = x as { status?: unknown; type?: unknown; message?: unknown };
    if (status === 402 || type === "billing_error" || (typeof status === "number" && typeof message === "string" && /credit balance is too low/i.test(message))) return true;
  }
  return false;
}

/** What a page is told when neither is set up. */
export const AI_OFF = "Claude is switched off on the desk: the server has neither an API key nor a way to start the Claude routine.";
