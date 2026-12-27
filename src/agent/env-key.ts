// The routine's own bearer key, read from the environment (src/agent/api.ts says what it opens).
export const AGENT_KEY_MIN = 32;
/** The key's value: AGENT_KEY, else THESIS_AGENT_KEY, its name until Dec 2026, still read where only that one is set. */
export const agentKey = (env: Record<string, string | undefined>): string | undefined => env.AGENT_KEY?.trim() || env.THESIS_AGENT_KEY?.trim();
/** Is the routine's env key switched on at all? */
export const routineOn = (env: Record<string, string | undefined>): boolean => (agentKey(env)?.length ?? 0) >= AGENT_KEY_MIN;
/** The key's id in calls and in the audit log. It keeps the key's old name on purpose: setups on file carry it (armKey), and
 * a new id would let the routine's own read unlock a setup it armed itself (readUnlocks). */
export const ROUTINE_KEY_ID = "env:THESIS_AGENT_KEY";
