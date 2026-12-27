// bun run research note | review — write a desk note or the weekly review and save it to the journal's store (KV on
// the local JSON files otherwise) over the Anthropic API. Needs AI_BACKEND=api and ANTHROPIC_API_KEY; KV_REST_API_URL / KV_REST_API_TOKEN to
// reach the desk's Upstash store. Not rate-limited (the 30-minute gap is for the desk's button), but it respects the
// lock, so it never runs alongside a generation the desk started.
import { Journal, kvFromEnv } from "../journal/store.ts";
import { ResearchError } from "./claude.ts";
import { aiBackend } from "../ask/backend.ts";
import { LockedError, generate } from "./run.ts";

const env = process.env as Record<string, string | undefined>;
const kind = process.argv[2];

async function main(): Promise<number> {
  if (kind !== "note" && kind !== "review") {
    console.error("Usage: bun run research note|review");
    return 2;
  }
  if (aiBackend(env) !== "api") {
    console.error("The server asks the Claude routine for notes and reviews (docs/routine.md). To write one from here over the API, set AI_BACKEND=api and ANTHROPIC_API_KEY.");
    return 1;
  }
  const journal = new Journal(kvFromEnv(env));
  console.log(`storage: ${journal.kv.kind}`);
  try {
    if (kind === "note") {
      const n = await generate("note", { env, journal });
      console.log(`Desk note ${n.id} (${n.model}): ${n.coins.length} coins, ${n.sources.length} sources, ${n.usage.web_searches} searches, ${n.usage.input_tokens} in / ${n.usage.output_tokens} out tokens.`);
      console.log(`\n${n.summary}\n`);
      for (const c of n.coins) console.log(`${c.coin} [${c.thesis_fit}] ${c.read}`);
    } else {
      const r = await generate("review", { env, journal });
      console.log(`Weekly review ${r.id} (${r.model}) for the week of ${r.numbers.week_start}: ${r.numbers.trades} trades, ${r.findings.length} findings, ${r.usage.input_tokens} in / ${r.usage.output_tokens} out tokens.`);
      for (const f of r.findings) console.log(`- ${f.title}: ${f.detail}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof LockedError || e instanceof ResearchError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

process.exit(await main());
