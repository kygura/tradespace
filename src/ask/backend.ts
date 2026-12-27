// Who does the writing and reading Claude does for the desk (notes, reviews, plan research, the regime thesis, goal and
// Simulate chat, screenshots, the journal's edit pass). By default the Claude routine: the server asks, the routine
// answers over /api/v1/asks (src/ask/service.ts), no Anthropic API key anywhere. AI_BACKEND=api with ANTHROPIC_API_KEY set
// brings the direct API calls back; the key alone switches nothing.
import { routineOn } from "../agent/env-key.ts";
import { routineTarget } from "../watch/wake.ts";

type Env = Record<string, string | undefined>;
export type AiBackend = "routine" | "api" | "off";

export function aiBackend(env: Env): AiBackend {
  if (env.AI_BACKEND?.trim().toLowerCase() === "api" && env.ANTHROPIC_API_KEY?.trim()) return "api";
  // Without its token the routine can't be started, and without AGENT_KEY it couldn't answer.
  return routineTarget(env).token && routineOn(env) ? "routine" : "off";
}

/** The API key, only when the API is the chosen backend. */
export const apiKey = (env: Env): string | null => (aiBackend(env) === "api" ? env.ANTHROPIC_API_KEY!.trim() : null);

/** What a page is told when neither is set up. */
export const AI_OFF = "Claude is switched off on the desk: the server has no way to start the Claude routine.";
