#!/usr/bin/env bun
// The thesis ledger by hand (docs/THESIS.md), on the journal's store (Redis with KV_REST_API_URL, else JOURNAL_DATA).
//
//   bun run thesis migrate     sync the old per-coin theses into the ledger now (idempotent; it also runs on first read)
//   bun run thesis list [open|invalidated|closed]
import { kvFromEnv } from "../journal/store.ts";
import { listTheses } from "./ledger.ts";
import { thesisService } from "./service.ts";

const env = process.env as Record<string, string | undefined>;
const [cmd, arg] = process.argv.slice(2);
const svc = thesisService(kvFromEnv(env));

if (cmd === "migrate") {
  const coins = await svc.migrate();
  console.log(coins.length ? `migrated: ${coins.join(", ")}` : "nothing to migrate");
} else if (cmd === "list") {
  const status = arg === "open" || arg === "invalidated" || arg === "closed" ? arg : undefined;
  for (const { thesis: t, head, claims } of (await listTheses(svc.store, { status, limit: 200 })).items) {
    console.log(`${t.subject.kind} ${t.subject.key} · ${t.status} · rev ${t.headRev} · ${t.stance} · ${head.author} ${head.at}`);
    for (const c of claims) console.log(`  ${c.kind} [${c.status}] ${c.text} (${c.check.kind}${c.lastValue != null ? `, last ${c.lastValue}` : ""})`);
  }
} else {
  console.error("usage: bun run thesis migrate | list [open|invalidated|closed]");
  process.exit(1);
}
