// The journal as one Vercel Function (Bun runtime, see vercel.json). Every path is rewritten here.
// Set in the Vercel project: APP_PASSWORD (required), PROPR_API_KEY, ANTHROPIC_API_KEY (every active Propr account is traded by its own id: none is named here),
// and Upstash Redis from the Storage tab (it sets KV_REST_API_URL and KV_REST_API_TOKEN).
// The scheduled scan (vercel.json "schedules", GET /api/cron/scan) needs CRON_SECRET; it also reads CYCLE (off skips
// the cycle overlay), BGEOMETRICS_TOKEN and ROUTINE_MIN_SCORE, queues what the owner should hear on the signal queue,
// and sends no orders: orders go through the execution engine (src/engine), as each account's stored mode says.
// After the scan it refreshes the eval dataset once per UTC day (docs/eval.md); EVAL_REFRESH=off skips that.
// The agent API (/api/v1/*, /api/mcp) reads TRADING_ENABLED, MAX_RISK_PCT, MAX_LEVERAGE, RULE_BUFFER_PCT, SESSION_END and
// EDITOR_MODEL; the hourly GET /api/cron/session-end uses CRON_SECRET too. THESIS_AGENT_KEY (32+ characters) lets the
// research routine list, read and revise theses on /api/v1/thesis with that bearer, read from this project like RADAR_READ_KEY.
// GET /api/radar/today?key=... (the Claude radar routine's read of the latest scans, no password) is on only with
// RADAR_READ_KEY; the routine reads that plain variable from this project with the Vercel connector.
import { createApp } from "../src/journal/app.ts";
import { Journal, kvFromEnv } from "../src/journal/store.ts";
import { appPassword } from "../src/app-password.ts";

const env = process.env as Record<string, string | undefined>;

function boot(): (req: Request) => Promise<Response> {
  const fail = (msg: string) => async () => new Response(msg, { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
  if (!appPassword(env)) return fail("Set APP_PASSWORD in the Vercel project's environment variables, then redeploy.");
  try {
    return createApp({ env, journal: new Journal(kvFromEnv(env)) });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

Bun.serve({ fetch: boot() });
