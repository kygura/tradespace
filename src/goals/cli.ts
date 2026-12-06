// bun run goals                 every goal: status, nodes, checks due
// bun run goals show <id>       one goal's tree by horizon, with live check states and what is due for review
// bun run goals pass            the daily job by hand: gate checks against the live macro gate, reviews queued
import { Journal, kvFromEnv } from "../journal/store.ts";
import { getMacro, type MacroGate } from "../macro.ts";
import { HORIZONS } from "./contract.ts";
import { goalsPass, passLine } from "./recheck.ts";
import { seedGoals } from "./seed.ts";
import { applyPlanUpdates } from "./updates.ts";
import { goalService } from "./service.ts";
import { thesisCheckText } from "./text.ts";

const env = process.env as Record<string, string | undefined>;
const kv = new Journal(kvFromEnv(env)).kv;
const [cmd, arg] = process.argv.slice(2);
const goals = goalService(kv);
await seedGoals(kv);
await applyPlanUpdates(kv);

if (cmd === "show" && arg) {
  const g = await goals.view(arg);
  console.log(`${g.goal.title} (${g.goal.id}, ${g.goal.status}, rev ${g.goal.headRev})\n${g.goal.statement}\n`);
  for (const h of HORIZONS) {
    console.log(`${h.toUpperCase()}`);
    for (const n of g.nodes.filter((x) => x.horizon === h)) {
      console.log(`  ${n.id} ${n.kind} "${n.title}" [${n.status}, ${n.cadence}${n.due ? `, due ${n.due}` : ""}${g.due.includes(n.id) ? ", REVIEW DUE" : ""}]${n.parent ? ` under ${n.parent}` : ""}`);
      if (n.proposal) console.log(`     ${n.proposal.side} ${n.proposal.asset} ${n.proposal.timeframe}: ${n.proposal.entry}${n.proposal.stop ? `, stop ${n.proposal.stop}` : ""}${n.proposal.targets.length ? `, targets ${n.proposal.targets.join(" / ")}` : ""}`);
      for (const c of n.checks) console.log(`     ${c.id} ${c.state.padEnd(7)} ${c.text} [${thesisCheckText(c.check)}]${c.value != null ? ` = ${c.value}` : ""}`);
      for (const o of n.options) console.log(`     ${o.chosen ? "(x)" : "( )"} ${o.text}`);
    }
  }
} else if (cmd === "pass") {
  const gate = (await getMacro(fetch, new Date(), true)).gate as MacroGate;
  console.log(passLine(await goalsPass({ kv, now: Date.now(), sources: { gate }, reviews: true })));
} else {
  for (const r of await goals.list()) {
    const g = await goals.view(r.id);
    console.log(`${r.id}  ${r.title}  [${r.status}] ${g.nodes.length} nodes, ${g.nodes.reduce((s, n) => s + n.checks.length, 0)} checks, ${g.due.length} due`);
  }
}
