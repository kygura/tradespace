// bun run five-year            the plan's state: phase, live gate, the last stored weekly reads
// bun run five-year record     read the gate now and store it in the local store (what GET /api/cron/gate does weekly)
import { gateLines } from "../macro.ts";
import { Journal, kvFromEnv } from "../journal/store.ts";
import { recordGate, readSummary, changeText } from "./gate-log.ts";
import { fiveYearFeed } from "./feed.ts";

const env = process.env as Record<string, string | undefined>;
const kv = new Journal(kvFromEnv(env)).kv;
const cmd = process.argv[2];

if (cmd === "record") {
  const r = await recordGate({ kv, env, force: process.argv.includes("--force") });
  if (r.status === "recorded") {
    console.log(`recorded ${r.read.date}: ${readSummary(r.read)}${r.baseline ? " (baseline)" : ""}`);
    for (const c of r.changes) console.log(`  ${changeText(c)}`);
    if (r.changes.length) console.log(r.alerted ? "  queued a gate_change desk event" : "  desk event already queued");
  } else console.log(`${r.status}: ${r.reason}`);
} else {
  const f = await fiveYearFeed({ kv, env });
  console.log(f.plan.goal);
  console.log(f.plan.gateNote);
  console.log("");
  if (f.gate) console.log(gateLines(f.gate).join("\n"));
  else console.log(`live gate unavailable: ${f.gateError}`);
  console.log(`\nweekly log (every ${f.everyWeeks} week${f.everyWeeks > 1 ? "s" : ""}; last run ${f.lastRunAt ?? "never"}${f.lastStatus ? `, ${f.lastStatus}` : ""}):`);
  for (const row of f.log.slice(0, 12)) console.log(`  ${row.read.date}  ${readSummary(row.read)}${row.changes.length ? `  · ${row.changes.join("; ")}` : ""}`);
  if (!f.log.length) console.log("  nothing stored yet (bun run five-year record)");
}
