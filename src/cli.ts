#!/usr/bin/env bun
// perp-radar CLI.
//   bun run scan                      table + ideas, writes out/latest.json and out/<timestamp>.json
//   bun run scan --json               print the report as JSON only
//   bun run scan --coins BTC,ETH,SOL  scan just these coins (the regime still reads the core coins)
//   bun run scan --notify             push fresh ideas to ntfy (NTFY_TOPIC)
//   bun run scan --execute            run the Propr executor on the ideas (dry run unless PROPR_LIVE=true, see README)
//   bun run scan --publish            send the run to the Trading Desk page's table (needs SUPABASE_URL and
//                                     SUPABASE_SERVICE_ROLE_KEY); with --execute, the page's saved settings apply too
//   bun run scan --routine            fire the Claude routine when the run has an event worth a look (src/routine.ts;
//                                     needs CLAUDE_ROUTINE_URL and CLAUDE_ROUTINE_TOKEN)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "./config.ts";
import { alertText, renderReport } from "./format.ts";
import { executionAlert, renderExecution } from "./exec/format.ts";
import { fetchPageSettings, mergeSettings, publishReport } from "./feed.ts";
import { runExecutor } from "./exec/execute.ts";
import { fireRoutine } from "./routine.ts";
import { scan, emptyState, type State } from "./scan.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const STATE = "state/state.json";
const OUT = opt("out") ?? "out";

function loadState(): State {
  try {
    return existsSync(STATE) ? { ...emptyState(), ...JSON.parse(readFileSync(STATE, "utf8")) } : emptyState();
  } catch {
    return emptyState();
  }
}

async function notify(title: string, body: string): Promise<string> {
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic) return "skipped (NTFY_TOPIC not set)";
  const server = (process.env.NTFY_SERVER?.trim() || "https://ntfy.sh").replace(/\/+$/, "");
  const r = await fetch(`${server}/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: { Title: title.replace(/[^\x20-\x7e]/g, "").slice(0, 200), Priority: "4", Tags: "chart_with_upwards_trend" },
    body,
  });
  return r.ok ? "sent" : `failed (${r.status})`;
}

const coins = opt("coins")?.split(",").map((s) => s.trim()).filter(Boolean);
// The regime's cycle overlay comes from hl-cycles' static site; HL_CYCLES_URL=off skips it.
const cycleEnv = process.env.HL_CYCLES_URL?.trim();
const cycleUrl = cycleEnv === "off" ? null : cycleEnv || undefined;
const { report, state } = await scan({ config: DEFAULT_CONFIG, state: loadState(), coins, cycleUrl });
let settingsNote = "repo variables";
if (flag("execute")) {
  const page = flag("publish") ? await fetchPageSettings(process.env) : null;
  if (page) settingsNote = page.note;
  report.execution = await runExecutor({ report, env: page ? mergeSettings(process.env, page.env) : process.env });
}

mkdirSync("state", { recursive: true });
writeFileSync(STATE, JSON.stringify(state));
mkdirSync(OUT, { recursive: true });
const json = JSON.stringify(report, null, 2);
writeFileSync(`${OUT}/latest.json`, json);
writeFileSync(`${OUT}/${report.generatedAt.replace(/[:.]/g, "-")}.json`, json);

if (flag("json")) console.log(json);
else console.log(renderReport(report) + (report.execution ? `\n\n${renderExecution(report.execution)}\nExecutor settings: ${settingsNote}` : ""));

if (flag("publish")) console.error(`Trading Desk feed: ${await publishReport(report, process.env, settingsNote)}`);

if (flag("notify")) {
  const a = alertText(report);
  console.error(a ? `ntfy: ${await notify(a.title, a.body)}` : "ntfy: nothing fresh to push");
  const x = report.execution ? executionAlert(report.execution) : null;
  if (x) console.error(`ntfy (propr): ${await notify(x.title, x.body)}`);
}

if (flag("routine")) {
  const f = await fireRoutine(report, process.env);
  console.error(`Claude routine: ${f.status}, ${f.detail}${f.sessionUrl ? ` (${f.sessionUrl})` : ""}`);
}
