// The desk's execution engine for tests: the real deskEngine over a memory store, with each hand-listed account's mode
// stored (as the owner would set it) and its ledger state mirrored the way the desk ledger does, so the engine reads the
// same figures a live run would. A manual account's ticket lands in `sent` instead of going to the phone.
import { deskEngine, type DeskEngine } from "../../src/desk/engine.ts";
import { ledgerKey } from "../../src/desk/balances.ts";
import type { LedgerState } from "../../src/desk/ledger.ts";
import type { DeskAccount, Ticket } from "../../src/desk/types.ts";
import { MODES_KEY, type StoredMode } from "../../src/engine/modes.ts";
import { MemoryKv } from "../../src/journal/store.ts";

export interface TestEngine {
  engine: DeskEngine;
  kv: MemoryKv;
  sent: Ticket[];
}

export function testEngine(o: {
  accounts: DeskAccount[];
  states?: LedgerState[];
  /** The stored mode of every account (default auto); a map sets them one by one; null stores none
  // (the test sets them itself, so every account reads dry until it does). */
  mode?: StoredMode | Record<string, StoredMode> | null;
  now: () => number;
  env?: Record<string, string | undefined>;
  kv?: MemoryKv;
  /** Called with each manual ticket the engine sends (a test's book records it, as the ledger does). */
  onSend?: (t: Ticket) => void;
}): TestEngine {
  const kv = o.kv ?? new MemoryKv(o.now);
  const modes: Record<string, StoredMode> = {};
  if (o.mode !== null) for (const a of o.accounts) modes[a.id] = typeof o.mode === "object" ? o.mode[a.id] ?? "auto" : o.mode ?? "auto";
  // The store fills before the first run (the engine is built synchronously, so tests need no await).
  const ready = (async () => {
    if (o.mode !== null) await kv.set(MODES_KEY, { v: 1, modes, migrated: true });
    for (const s of o.states ?? []) await kv.set(ledgerKey(s.accountId), s);
  })();
  const sent: Ticket[] = [];
  const inner = deskEngine({
    env: { TRADING_ENABLED: "true", ...(o.env ?? {}) },
    kv,
    accounts: () => o.accounts,
    manual: async (t) => (sent.push(t), o.onSend?.(t), { status: "sent", detail: t.id }),
    now: o.now,
  });
  const engine: DeskEngine = async (intent, opts) => (await ready, inner(intent, opts));
  return { engine, kv, sent };
}
