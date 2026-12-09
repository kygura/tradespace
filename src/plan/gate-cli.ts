// `bun run setups`: the gate over radar/setups.json. `--json` prints only the live setups (for the hourly brief and Live
// Trading Read); `--at <ISO>` checks at another time. Exits 1 when nothing at all could be read.
import { describe, gate, type Registry } from "./gate.ts";

const args = process.argv.slice(2);
const at = args.includes("--at") ? Date.parse(args[args.indexOf("--at") + 1] ?? "") : Date.now();
if (!Number.isFinite(at)) throw new Error("--at needs an ISO time");
const path = new URL("../../radar/setups.json", import.meta.url);
const reg = (await Bun.file(path).json()) as Registry;
const r = gate(reg, at);
if (args.includes("--json")) {
  console.log(JSON.stringify({ at: new Date(at).toISOString(), minRR: 2, live: r.live, rejected: r.rejected }, null, 2));
} else {
  console.log(`setup gate at ${new Date(at).toISOString()}: ${r.live.length} live, ${r.rejected.length} out`);
  for (const l of describe(r)) console.log(l);
}
