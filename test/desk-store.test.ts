// The desk on whatever store it is handed (the server's kv: SQLite, file or Redis), not only on Upstash: its queue sink,
// the routine's wakes, the setups log and the ledger's desk:state:<id> copy all go to it.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendAll, sinksFromEnv } from "../src/desk/alerts.ts";
import { ledgerKey } from "../src/desk/balances.ts";
import { setBalance } from "../src/desk/ledger.ts";
import { queueWake, setupDesk } from "../src/desk/main.ts";
import { readSetups, setupEntry } from "../src/desk/setups.ts";
import { deskStore, storeConfigured } from "../src/desk/store.ts";
import { FileKv, MemoryKv, type Kv } from "../src/journal/store.ts";
import { readQueue } from "../src/watch/queue.ts";

const NOW = Date.UTC(2026, 11, 20, 14);
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "desk-store-"));
  dirs.push(d);
  return d;
};
const market = { mids: async () => ({ BTC: 90_000 }), candles: async () => [], radar: async () => ({ at: NOW, universe: ["BTC"], ideas: [], features: {}, signals: [] }) } as never;

/** A desk with no Upstash variables at all, on `kv` (undefined: the env's choice). */
function desk(o: { kv?: Kv | null; env?: Record<string, string>; inspect?: boolean }) {
  const dir = tmp();
  const accounts = join(dir, "accounts.json");
  copyFileSync("test/fixtures/desk-accounts.json", accounts);
  const env = { DESK_STATE_DIR: dir, DESK_ACCOUNTS_PATH: accounts, DESK_DECIDER: "routine", DESK_QUALITY: "off", ...(o.env ?? {}) };
  return setupDesk(env, { dry: true, inspect: o.inspect, market, call: null, now: () => NOW, ...(o.kv !== undefined ? { kv: o.kv } : {}) });
}

describe("the desk on a store that is not Upstash", () => {
  for (const kind of ["memory", "file"] as const) {
    test(`${kind}: queue sink, wakes, setups log and ledger copy all land in the handed-in store`, async () => {
      const kv: Kv = kind === "memory" ? new MemoryKv(() => NOW) : new FileKv(join(tmp(), "journal.json"));
      const d = desk({ kv });
      expect(d.kv).toBe(kv);
      expect(d.sinks.map((s) => s.name)).toEqual(["console", "queue"]);
      expect(d.ctx.setups).toBeDefined();
      expect(d.ledger.mirror).toBe(kv);

      // An alert through the sinks is a desk item on the queue.
      expect(await sendAll(d.sinks, { id: "T1", title: "BREAKOUT 25K · LONG BTC", body: "qty 0.1", priority: "high", tags: [] })).toBe(true);
      // A routine wake is a desk_wake item on the same queue.
      expect(await queueWake(d.kv, () => NOW)({ id: "wake-1", severity: "medium", text: "price crossed", detail: { triggers: [], snapshot: "" } })).toBe(true);
      const kinds = (await readQueue(kv)).queue.items.map((x) => x.kind).sort();
      expect(kinds).toEqual(["desk_wake", "manual_order"]);

      // The setups log.
      const acct = d.accounts.find((a) => a.enabled)!;
      const base = { at: new Date(NOW).toISOString(), source: "routine", coin: "BTC", side: "long", orderType: "limit", entry: 90_000, stop: 89_000, targets: [93_000], setup: "routine_oi_spike", trigger: "t", reason: "t", invalidation: "89000" } satisfies Parameters<typeof setupEntry>[0];
      await d.ctx.setups!([setupEntry(base, { account: acct, status: "dry" })]);
      expect((await readSetups(kv)).items.length).toBe(1);

      // The ledger's copy: desk:state:<id> on a real change.
      setBalance(acct.id, 10_250, undefined, d.ledger);
      await Bun.sleep(5);
      expect(((await kv.get(ledgerKey(acct.id))) as { balance?: number } | null)?.balance).toBe(10_250);
    });
  }

  test("no store handed in: the env's configured store (JOURNAL_DATA here), never only Upstash", () => {
    const d = desk({ env: { JOURNAL_DATA: join(tmp(), "journal.json") } });
    expect(d.kv?.kind).toBe("file");
    expect(d.sinks.map((s) => s.name)).toEqual(["console", "queue"]);
    expect(d.ctx.setups).toBeDefined();
  });

  test("truly no store: console only, no setups log, no ledger copy", () => {
    const d = desk({});
    expect(d.kv).toBeNull();
    expect(d.sinks.map((s) => s.name)).toEqual(["console"]);
    expect(d.ctx.setups).toBeUndefined();
    expect(d.ledger.mirror).toBeNull();
  });

  test("--once writes nothing to the store: no ledger copy, no setups log", () => {
    const d = desk({ kv: new MemoryKv(), inspect: true });
    expect(d.ledger.mirror).toBeNull();
    expect(d.ctx.setups).toBeUndefined();
  });
});

describe("the env's store", () => {
  test("configured by Upstash (URL and token), KV_SQLITE or JOURNAL_DATA; nothing else", () => {
    expect(storeConfigured({})).toBe(false);
    expect(storeConfigured({ KV_REST_API_URL: "https://x.upstash.io" })).toBe(false);
    expect(storeConfigured({ KV_REST_API_URL: "https://x.upstash.io", KV_REST_API_TOKEN: "t" })).toBe(true);
    expect(storeConfigured({ UPSTASH_REDIS_REST_URL: "https://x.upstash.io", UPSTASH_REDIS_REST_TOKEN: "t" })).toBe(true);
    expect(storeConfigured({ KV_SQLITE: "/data/kv.sqlite" })).toBe(true);
    expect(storeConfigured({ JOURNAL_DATA: " " })).toBe(false);
    expect(deskStore({})).toBeNull();
    expect(deskStore({ JOURNAL_DATA: join(tmp(), "j.json") })?.kind).toBe("file");
  });

  test("sinksFromEnv: an explicit null store is none, whatever the env says", () => {
    expect(sinksFromEnv({ JOURNAL_DATA: join(tmp(), "j.json") }, null).map((s) => s.name)).toEqual(["console"]);
    expect(sinksFromEnv({ JOURNAL_DATA: join(tmp(), "j.json") }).map((s) => s.name)).toEqual(["console", "queue"]);
  });
});
