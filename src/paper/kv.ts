// The store the paper account runs on: the real one, with every key it writes under `paper:`, so nothing done on paper
// reaches the desk's queues, logs, locks, modes or guard memo. A few documents are read from the real store as they are
// (the desk's pause and settings, the journal's limits, the market maps): paper trades under the same limits. They cannot
// be written from here.
import { MODES_KEY, proprDeskId, type ModesDoc } from "../engine/modes.ts";
import type { Kv } from "../journal/store.ts";
import { FORCED_KEY } from "../watch/forced-store.ts";

export const PAPER_ACCOUNT = "urn:prp-account:paper";
/** Its desk id. Both are here, because the watch reads this file and may load no package. */
export const PAPER_ID = proprDeskId(PAPER_ACCOUNT);

const SHARED = new Set(["journal", "desk:settings", "stops:latest", FORCED_KEY]);

/** `deskId`: the one account on this store. Its mode is auto here and is never read from, or written to, the desk's modes. */
export function paperKv(kv: Kv, deskId: string): Kv {
  const modes: ModesDoc = { v: 1, modes: { [deskId]: "auto" }, migrated: true };
  const r = (k: string) => (SHARED.has(k) ? k : `paper:${k}`);
  const w = (k: string) => {
    if (SHARED.has(k) || k === MODES_KEY) throw new Error(`the paper account does not write ${k}`);
    return `paper:${k}`;
  };
  return {
    kind: kv.kind,
    get: async (k) => (k === MODES_KEY ? modes : kv.get(r(k))),
    set: async (k, v) => kv.set(w(k), v),
    list: async (k, n) => kv.list(r(k), n),
    push: async (k, v, max) => kv.push(w(k), v, max),
    setNx: async (k, v, ttl) => kv.setNx(w(k), v, ttl),
    del: async (k) => kv.del(w(k)),
    renewIf: async (k, v, ttl) => kv.renewIf(w(k), v, ttl),
    delIf: async (k, v) => kv.delIf(w(k), v),
    incrBy: async (k, n, ttl) => kv.incrBy(w(k), n, ttl),
    incr: async (k) => kv.incr(w(k)),
    trimListOlder: async (k, f, before) => kv.trimListOlder(w(k), f, before),
    getVersioned: async (k) => (k === MODES_KEY ? { value: modes, version: 1 } : kv.getVersioned(r(k))),
    version: async (k) => (k === MODES_KEY ? 1 : kv.version(r(k))),
    versions: async (ks) => (await kv.versions(ks.map(r))).map((v, i) => (ks[i] === MODES_KEY ? 1 : v)),
    setIfVersion: async (k, v, x) => kv.setIfVersion(w(k), v, x),
    hset: async (k, e) => kv.hset(w(k), e),
    hmget: async (k, f) => kv.hmget(r(k), f),
    hdel: async (k, f) => kv.hdel(w(k), f),
    hkeys: async (k) => kv.hkeys(r(k)),
  };
}
