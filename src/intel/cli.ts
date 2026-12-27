// bun run intel <command> — the living regime thesis.
//   update [--if-new]      collect, ask Claude for the next version, save it (--if-new: only when a report is new)
//   show [--json]          print the current thesis as Markdown (or JSON)
//   collect                run the collectors and print what they found; writes nothing
//   seed [file] [--force]  write the first version from a seed file (default src/intel/seed/weekly-tape-2026-11-18.json)
// Needs AI_BACKEND=api and ANTHROPIC_API_KEY for update; KV_REST_API_URL / KV_REST_API_TOKEN for the desk's Upstash store (local JSON
// files otherwise). INTEL_MARKDOWN=<path> also writes the Markdown there (the workflow's job summary).
import { readFileSync, writeFileSync } from "node:fs";
import { aiBackend } from "../ask/backend.ts";
import { Journal, kvFromEnv } from "../journal/store.ts";
import { ResearchError } from "../research/claude.ts";
import { renderThesis } from "./core/render.ts";
import { IntelError, collect, seedThesis, updateThesis, type SeedFile } from "./run.ts";
import { IntelStore } from "./store.ts";

const env = process.env as Record<string, string | undefined>;
const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const args = rest.filter((a) => !a.startsWith("--"));
export const DEFAULT_SEED = new URL("./seed/weekly-tape-2026-11-18.json", import.meta.url).pathname;

async function writeMarkdown(store: IntelStore) {
  const t = await store.thesis();
  if (!t) return null;
  const md = renderThesis(t, await store.history());
  if (env.INTEL_MARKDOWN?.trim()) writeFileSync(env.INTEL_MARKDOWN.trim(), md);
  return md;
}

async function main(): Promise<number> {
  const journal = new Journal(kvFromEnv(env));
  const store = new IntelStore(journal.kv);
  try {
    switch (cmd) {
      case "update": {
        if (aiBackend(env) !== "api") {
          console.error("The server asks the Claude routine for the rewrite (docs/routine.md). To rewrite from here over the API, set AI_BACKEND=api and ANTHROPIC_API_KEY.");
          return 1;
        }
        console.log(`storage: ${journal.kv.kind}`);
        const r = await updateThesis({ env, journal }, { ifNew: flags.has("--if-new") });
        for (const n of r.notes) console.log(`note: ${n}`);
        if (r.status !== "written") {
          console.log(r.reason);
          await writeMarkdown(store);
          return 0;
        }
        const t = r.thesis;
        console.log(`Thesis v${t.version} (${t.model}): ${t.source_reads.length} sources, field ${t.consensus.label} ${t.consensus.score} (${t.consensus.agreement}), ${t.usage.web_searches} searches, ${t.usage.input_tokens} in / ${t.usage.output_tokens} out tokens.`);
        console.log(`\n${t.phase}\n${t.changelog}`);
        await writeMarkdown(store);
        return 0;
      }
      case "show": {
        const t = await store.thesis();
        if (!t) {
          console.log("No thesis yet. Run `bun run intel seed` or `bun run intel update`.");
          return 0;
        }
        console.log(flags.has("--json") ? JSON.stringify(t, null, 2) : await writeMarkdown(store));
        return 0;
      }
      case "collect": {
        const r = await collect({ env, journal });
        for (const e of r.evidence) console.log(`- [${e.source}] ${e.title}${e.url ? ` <${e.url}>` : ""}: ${e.text.slice(0, 240).replace(/\n/g, " ")}`);
        for (const n of r.notes) console.log(`note: ${n}`);
        return 0;
      }
      case "seed": {
        const file = args[0] ?? DEFAULT_SEED;
        const seed = JSON.parse(readFileSync(file, "utf8")) as SeedFile;
        const t = await seedThesis(journal, seed, { force: flags.has("--force") });
        console.log(`Seeded thesis v${t.version} from ${file}: ${t.phase}. ${t.source_reads.length} source reads, field ${t.consensus.label} ${t.consensus.score}.`);
        await writeMarkdown(store);
        return 0;
      }
      default:
        console.error("Usage: bun run intel update [--if-new] | show [--json] | collect | seed [file] [--force]");
        return 2;
    }
  } catch (e) {
    if (e instanceof IntelError || e instanceof ResearchError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main());
