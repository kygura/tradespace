// One intent through the whole engine: read every account (fresh, or its last good snapshot when the read fails), size and
// check the intent per account (evaluateAll), then carry out each accepted decision the way that account's mode says
// (executeDecision). Rejected and unreadable accounts say why and send nothing.
import type { Kv } from "../journal/store.ts";
import { evaluate } from "./engine.ts";
import { executeDecision, type ExecResult, type ManualSend, type OrderPort } from "./executor.ts";
import { resolveAccounts } from "./fresh.ts";
import type { StateDeps } from "./readers/accounts.ts";
import type { Intent } from "./types.ts";

type Env = Record<string, string | undefined>;

export interface RunDeps {
  state: StateDeps;
  env: Env;
  kv: Kv;
  client: OrderPort | null;
  manual?: ManualSend;
  now?: () => number;
}

export type AccountOutcome = { accountId: string; rejected?: string[]; unreadable?: string; result?: ExecResult };

export async function runIntent(intent: Intent, deps: RunDeps): Promise<AccountOutcome[]> {
  const now = (deps.now ?? Date.now)();
  const { resolved } = await resolveAccounts(deps.state, now);
  const peers = resolved.flatMap((r) => (r.ok ? [r.snapshot] : []));
  const out: AccountOutcome[] = [];
  for (const r of resolved) {
    if (!r.ok) {
      out.push({ accountId: r.id, unreadable: r.reason });
      continue;
    }
    if (!r.snapshot.active) {
      out.push({ accountId: r.id, rejected: ["account_active: not active"] });
      continue;
    }
    const d = evaluate(intent, r.snapshot, r.profile, now, peers);
    if (!d.accepted) {
      out.push({ accountId: r.id, rejected: d.reasons });
      continue;
    }
    out.push({ accountId: r.id, result: await executeDecision(d, { env: deps.env, kv: deps.kv, now: () => now, intent, account: r.account, client: deps.client, manual: deps.manual, staleSnapshotAgeMs: r.staleSnapshotAgeMs }) });
  }
  return out;
}
