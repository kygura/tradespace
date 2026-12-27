// radar/timeframes.json as the server reads it before a scan.
import type { Fetch } from "../http.ts";
import { ghReadConfig, readFile } from "../watch/publish.ts";
import { BUILT_CHARTS, parseCharts, type Charts } from "./settings.ts";

/** The settings as committed on the default branch when the server may read it, else the copy in the code. Never throws. */
export async function loadCharts(env: Record<string, string | undefined>, f: Fetch = fetch): Promise<{ charts: Charts; note: string }> {
  const gh = ghReadConfig(env);
  if (!gh) return { charts: BUILT_CHARTS, note: "the deployed copy" };
  try {
    const text = await readFile(gh, gh.branch, "radar/timeframes.json", f);
    if (text == null) return { charts: BUILT_CHARTS, note: "the deployed copy (no radar/timeframes.json on the branch)" };
    const r = parseCharts(JSON.parse(text));
    return { charts: r.charts, note: `from radar/timeframes.json${r.dropped.length ? `; dropped ${r.dropped.join(", ")}` : ""}` };
  } catch (e) {
    return { charts: BUILT_CHARTS, note: `the deployed copy (${e instanceof Error ? e.message : String(e)})` };
  }
}
