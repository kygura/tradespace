#!/usr/bin/env bun
// Runs the journal locally: bun run journal → http://127.0.0.1:8787. The server (src/server/main.ts) runs the same app.
// Env (see .env.example): APP_PASSWORD (required off localhost), PROPR_API_KEY (read-only sync), ANTHROPIC_API_KEY
// (or CLAUDE_ROUTINE_TOKEN and AGENT_KEY: src/ask/backend.ts), JOURNAL_DATA, JOURNAL_HOST, JOURNAL_PORT, and the Redis REST URL and token to use Redis instead
// of local files.
import { aiPlan, readAiChoice } from "../ask/backend.ts";
import { createApp } from "./app.ts";
import { Journal, kvFromEnv } from "./store.ts";
import { MAX_IMAGE_BYTES } from "./vision.ts";
import { appPassword } from "../app-password.ts";

const env = process.env as Record<string, string | undefined>;
const HOST = env.JOURNAL_HOST?.trim() || "127.0.0.1";
const PORT = Number(env.JOURNAL_PORT) || 8787;
const PASSWORD = appPassword(env);
if (!PASSWORD && !["127.0.0.1", "localhost", "::1"].includes(HOST)) {
  console.error("APP_PASSWORD must be set when JOURNAL_HOST is not localhost.");
  process.exit(1);
}
const journal = new Journal(kvFromEnv(env));
Bun.serve({ hostname: HOST, port: PORT, maxRequestBodySize: MAX_IMAGE_BYTES + 256 * 1024, fetch: createApp({ env, journal }) });
console.log(
  `Journal on http://${HOST}:${PORT}${PASSWORD ? " (password on)" : ""}, stored in ${journal.kv.kind === "redis" ? "Redis" : journal.kv.kind === "sqlite" ? `SQLite ${env.KV_SQLITE?.trim()}` : env.JOURNAL_DATA?.trim() || "data/journal.json"}. ` +
    `Propr ${env.PROPR_API_KEY?.trim() ? "read on page load, at most once a minute" : "off (no PROPR_API_KEY)"}. Screenshots ${aiPlan(env, await readAiChoice(journal.kv)).first === "off" ? "off (no ANTHROPIC_API_KEY, no Claude routine)" : "on"}.`,
);
