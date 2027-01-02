// The owner's own command for the exit record, run on the server (it needs the store: KV_SQLITE or the Redis pair).
//   bun run exits show
//   bun run exits set hold=1d,1w close=own trail=1M fallback=4h:<R>,1d:<R> until=YYYY-MM-DD [note="..."]
//   bun run exits end
import { kvFromEnv } from "../journal/store.ts";
import { cleanExitPolicy, EXITS_KEY, readExitPolicy } from "./exit-policy.ts";

const [cmd, ...rest] = process.argv.slice(2);
const kv = kvFromEnv(process.env);
if (!kv) throw new Error("no store: run this where the desk's server runs");
const now = Date.now();

if (cmd === "set") {
  const raw = Object.fromEntries(rest.map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
  const p = cleanExitPolicy(raw, now);
  await kv.set(EXITS_KEY, p);
  console.log(JSON.stringify(p));
} else if (cmd === "end") {
  const p = await readExitPolicy(kv);
  if (!p) throw new Error("there is no exit record");
  await kv.set(EXITS_KEY, { ...p, until: new Date(now - 86_400_000).toISOString().slice(0, 10) });
  console.log("ended: no new trade takes it; trades already held keep following it");
} else if (cmd === "show") console.log(JSON.stringify(await readExitPolicy(kv), null, 2));
else {
  console.error("usage: bun run exits show | set hold=1d,1w|none close=1d|1w|own|none trail=1d|1w|1M|none fallback=<tf>:<R>,...|none until=YYYY-MM-DD [note=..] | end");
  process.exit(1);
}
