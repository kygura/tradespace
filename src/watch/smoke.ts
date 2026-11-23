// The deploy smoke test (`bun run watch --smoke`): writes one clearly labelled file under signals/ and fires the
// "tradespace events" routine once with a test text. It needs no market data, so it proves the two outputs a real
// signal uses: the GitHub write and the routine trigger.
import type { Fetch } from "../http.ts";
import { ghConfig, signalPath, writeSignal } from "./publish.ts";
import { postRoutine } from "./wake.ts";

type Env = Record<string, string | undefined>;

export type SmokeResult = { ok: boolean; file: string; routine: string };

export async function smoke(env: Env, f: Fetch = fetch, now = Date.now()): Promise<SmokeResult> {
  const gh = ghConfig(env);
  const at = new Date(now).toISOString();
  const path = signalPath({ t: at, coin: "SMOKE", kind: "smoke" }, gh?.dir);
  let file: string;
  if (!gh) file = "skipped (RADAR_GITHUB_TOKEN not set)";
  else {
    try {
      const body = { smoke: true, note: "Deploy smoke test from the radar watch. Not a market signal.", generatedAt: at };
      file = `${await writeSignal(gh, path, `${JSON.stringify(body, null, 2)}\n`, "signal: smoke test", f)} ${path}`;
    } catch (e) {
      file = `failed (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const text = `SMOKE TEST from the radar watch deploy at ${at}. Not a market signal: no read, no trade. Reply only that the trigger arrived.\nfiles: ${path}`;
  const routine = await postRoutine(text, env, f);
  return { ok: file.startsWith("written") && routine === "sent", file, routine };
}
