// The owner's own command for mandates, run on the server (it needs the store: KV_SQLITE or the Redis pair).
//   bun run mandate list
//   bun run mandate set <account> coins=BTC,ETH until=YYYY-MM-DD lossUsd=.. maxRiskPct=.. maxOpenTrades=..
//   bun run mandate end <account>
import { kvFromEnv } from "../journal/store.ts";
import { readModes } from "../engine/modes.ts";
import { readInboxState } from "./inbox.ts";
import { endMandate, readMandates, setMandate, viewMandates } from "./mandate.ts";

const [cmd, account, ...rest] = process.argv.slice(2);
const kv = kvFromEnv(process.env);
if (!kv) throw new Error("no store: run this where the desk's server runs");
const now = Date.now();

if (cmd === "set" && account) console.log(`${account}: ${JSON.stringify(await setMandate(kv, account, Object.fromEntries(rest.map((x) => x.split("=", 2) as [string, string])), now))}`);
else if (cmd === "end" && account) {
  await endMandate(kv, account);
  console.log(`${account}: mandate ended`);
} else if (cmd === "list") {
  const state = await readInboxState(kv);
  console.log(JSON.stringify(viewMandates(await readMandates(kv), await readModes(kv), state.accounts, { now, at: state.at, stopped: null }), null, 2));
} else {
  console.error("usage: bun run mandate list | set <account> coins=BTC,ETH until=YYYY-MM-DD lossUsd=N maxRiskPct=N maxOpenTrades=N | end <account>");
  process.exit(1);
}
