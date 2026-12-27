#!/usr/bin/env bun
// Agent API admin, against the same store the server uses (Upstash Redis when KV_REST_API_URL / KV_REST_API_TOKEN are
// set, e.g. after `vercel env pull`; local JSON files otherwise).
//
//   bun run agent key create <name> <scope,scope> [account]   prints the key once (the desk's Agent keys page does the same);
//       with trade:execute the account is required: a desk id such as propr-nung1btt, or paper
//   bun run agent key account <id> <account>        ties a key that has no account to one, for good
//   bun run agent key list
//   bun run agent key revoke <id>
//   bun run agent audit [n]                         newest audit rows
//   bun run agent seed [--url https://... --key tsk_...]
//       posts the first lessons through the edit pass: straight into the store, or over REST to a deployment
import { KeyStore, SCOPES, accountFor, auditKeyChange, readAudit } from "../core/auth.ts";
import { claudeEditor } from "../core/editor.ts";
import { AgentJournal, parseAddInput } from "../core/journal.ts";
import { kvFromEnv } from "../journal/store.ts";
import { seedBodies } from "./seed.ts";

const env = process.env as Record<string, string | undefined>;
const [cmd, ...rest] = process.argv.slice(2);
const kv = kvFromEnv(env);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

async function main() {
  if (cmd === "key") {
    const keys = new KeyStore(kv);
    const [sub, a, b, acct] = rest;
    if (sub === "create") {
      if (!a || !b) throw new Error(`usage: key create <name> <scopes> [account], scopes from ${SCOPES.join(", ")}`);
      const { key, record } = await keys.create(a, b.split(","), accountFor(b.split(",").map((s) => s.trim()), acct));
      await auditKeyChange(kv, "cli", "key_create", record);
      console.log(JSON.stringify(record, null, 2));
      console.log(`\nKey (shown once, store it in the agent's secret settings):\n${key}`);
      return;
    }
    if (sub === "account") {
      if (!a || !b) throw new Error("usage: key account <id> <account>");
      const record = await keys.tie(a, b);
      await auditKeyChange(kv, "cli", "key_account", record);
      return console.log(JSON.stringify(record, null, 2));
    }
    if (sub === "list") return console.log(JSON.stringify(await keys.list(), null, 2));
    if (sub === "revoke") {
      const rec = (await keys.list()).find((k) => k.id === a);
      const ok = await keys.revoke(a ?? "");
      if (ok && rec) await auditKeyChange(kv, "cli", "key_revoke", rec);
      return console.log(ok ? `revoked ${a}` : `no live key ${a}`);
    }
    throw new Error("usage: key create|account|list|revoke");
  }
  if (cmd === "audit") return console.log(JSON.stringify(await readAudit(kv, Number(rest[0]) || 20), null, 2));
  if (cmd === "seed") {
    const url = flag("url");
    const key = flag("key") ?? env.TRADESPACE_API_KEY;
    for (const body of seedBodies()) {
      let out: unknown;
      if (url) {
        if (!key) throw new Error("--key tsk_... (or TRADESPACE_API_KEY) with journal:write");
        const r = await fetch(`${url.replace(/\/+$/, "")}/api/v1/journal`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
        out = await r.json();
      } else {
        const editor = claudeEditor(env, kv);
        if (!editor) console.warn("Saving the raw text without the edit pass (it runs on the server, or here with AI_BACKEND=api and ANTHROPIC_API_KEY).");
        out = await new AgentJournal(kv, editor).add(parseAddInput(body, "agent:claude"));
      }
      const o = out as { status?: string; entry?: { id: string; title: string; body: string }; duplicate?: { id: string }; edit_error?: string; error?: string };
      console.log(`\n[${o.status ?? "error"}] ${o.entry?.id ?? o.duplicate?.id ?? ""} ${o.entry?.title ?? body.title}${o.edit_error ? `\n  edit pass: ${o.edit_error}` : ""}${o.error ? `\n  ${o.error}` : ""}`);
      if (o.entry) console.log(o.entry.body.replace(/^/gm, "  "));
    }
    return;
  }
  console.log("usage: bun run agent key create|account|list|revoke, audit [n], seed [--url URL --key KEY]");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
