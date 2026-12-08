// The open narratives for the scan (src/watch/narratives.ts): narratives/<slug>.json on the default branch.
//
// With RADAR_GITHUB_TOKEN (the watch's read-write token) they are read from GitHub at scan time, so a narrative committed
// a minute ago is in the next scan. Without it, RADAR_PUBLIC_READ=1 reads the public repo with no token (within
// RADAR_PUBLIC_READ_CACHE, default 5m, of the last commit; src/watch/publish.ts). Otherwise, or when GitHub fails, they
// come from the narratives/ folder next to the code: on Vercel that is the deployed copy, which a commit to narratives/
// redeploys (vercel.json). Never throws: the note says what was read.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "./http.ts";
import { parseNarrative, type Narrative } from "./watch/narratives.ts";
import { ghReadConfig, ghReadLabel, listDir, readFile } from "./watch/publish.ts";

type Env = Record<string, string | undefined>;

export type LoadedNarratives = { list: Narrative[]; note: string };

function summary(list: Narrative[], problems: string[], from: string): string {
  const open = list.filter((n) => n.status === "open").length;
  return `${open} open of ${list.length} (${from})${problems.length ? `; skipped ${problems.join(", ")}` : ""}`;
}

export async function loadNarratives(env: Env, f: Fetch = fetch): Promise<LoadedNarratives> {
  const problems: string[] = [];
  const list: Narrative[] = [];
  const add = (text: string | null, name: string) => {
    const r = text == null ? { narrative: null, problem: `${name}: gone` } : parseNarrative(text, name.replace(/\.json$/, ""));
    if (r.narrative) list.push(r.narrative);
    else if (r.problem) problems.push(r.problem);
  };
  const gh = ghReadConfig(env);
  if (gh) {
    try {
      const files = (await listDir(gh, gh.branch, "narratives", f)).filter((x) => x.name.endsWith(".json"));
      for (const x of files) add(await readFile(gh, gh.branch, x.path, f), x.name);
      return { list, note: summary(list, problems, ghReadLabel(gh)) };
    } catch (e) {
      // Fall through to the deployed copy rather than scan without narratives.
      problems.push(`github: ${e instanceof Error ? e.message : String(e)}`);
      list.length = 0;
    }
  }
  const dir = env.RADAR_NARRATIVES_DIR?.trim() || join(process.cwd(), "narratives");
  let names: string[];
  try {
    names = readdirSync(dir).filter((x) => x.endsWith(".json"));
  } catch {
    return { list: [], note: `none read (no ${dir})${problems.length ? `; ${problems.join(", ")}` : ""}` };
  }
  for (const name of names) {
    try {
      add(readFileSync(join(dir, name), "utf8"), name);
    } catch (e) {
      problems.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { list, note: summary(list, problems, "deployed copy") };
}
