// The owner's own command for mandates, run on the server (it needs the store: KV_SQLITE or the Redis pair).
//   bun run mandate list
//   bun run mandate set <account> coins=BTC,ETH until=YYYY-MM-DD lossUsd=.. maxRiskPct=.. maxOpenTrades=..
//   bun run mandate end <account>
import { kvFromEnv } from "../journal/store.ts";
import { readModes } from "../engine/modes.ts";
import { readInboxState } from "./inbox.ts";
import { cleanMandate, MANDATES_KEY, readMandates, STATE_MAX_MS, viewMandates } from "./mandate.ts";

const [cmd, account, ...rest] = process.argv.slice(2);
const kv = kvFromEnv(process.env);
if (!kv) throw new Error("no store: run this where the desk's server runs");
const now = Date.now();
const state = await readInboxState(kv);
const mandates = await readMandates(kv);

if (cmd === "set" && account) {
  const a = state.accounts.find((x) => x.id === account);
  if (!a || !state.at || now - Date.parse(state.at) > STATE_MAX_MS) throw new Error(`no fresh read of ${account}; the desk lists: ${state.accounts.map((x) => x.id).join(", ") || "none"}`);
  const m = cleanMandate(Object.fromEntries(rest.map((x) => x.split("=", 2) as [string, string])), a.equity ?? 0, now);
  await kv.set(MANDATES_KEY, { ...mandates, [account]: m });
  console.log(`${account}: ${JSON.stringify(m)}`);
} else if (cmd === "end" && account) {
  const { [account]: gone, ...left } = mandates;
  if (!gone) throw new Error(`${account} has no mandate`);
  await kv.set(MANDATES_KEY, left);
  console.log(`${account}: mandate ended`);
} else if (cmd === "list") console.log(JSON.stringify(viewMandates(mandates, await readModes(kv), state.accounts, { now, at: state.at, stopped: null }), null, 2));
else {
  console.error("usage: bun run mandate list | set <account> coins=BTC,ETH until=YYYY-MM-DD lossUsd=N maxRiskPct=N maxOpenTrades=N | end <account>");
  process.exit(1);
}
