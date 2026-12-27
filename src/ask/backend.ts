// Who does the writing and reading Claude does for the desk (notes, reviews, plan research, the regime thesis, goal and
// Simulate chat, screenshots, the journal's edit pass). With ANTHROPIC_API_KEY set: the Anthropic API. Without a key, or
// when the API refuses because the account has no credits left: the Claude routine, which answers over /api/v1/asks
// (src/ask/service.ts). Nothing else switches between them.
import { routineOn } from "../agent/env-key.ts";
import { routineTarget } from "../watch/wake.ts";

type Env = Record<string, string | undefined>;
export type AiBackend = "api" | "routine" | "off";

export const apiKey = (env: Env): string | null => env.ANTHROPIC_API_KEY?.trim() || null;
/** Can the routine be asked? Without its token it can't be started, and without AGENT_KEY it couldn't answer. */
export const canAsk = (env: Env): boolean => !!routineTarget(env).token && routineOn(env);
/** Who is asked first. */
export const aiBackend = (env: Env): AiBackend => (apiKey(env) ? "api" : canAsk(env) ? "routine" : "off");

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
