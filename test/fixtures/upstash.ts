// Upstash's REST API for the commands the store sends: one JSON array per POST, `{ result }` back. EVAL runs only the
// store's own scripts (CAS_SCRIPT, VERSIONS_SCRIPT, TRIM_OLDER_SCRIPT, RENEW_IF_SCRIPT, DEL_IF_SCRIPT), with Redis's semantics: one step, nothing interleaves.
import { CAS_SCRIPT, DEL_IF_SCRIPT, RENEW_IF_SCRIPT, TRIM_OLDER_SCRIPT, VERSIONS_SCRIPT } from "../../src/journal/store.ts";

export function fakeUpstash(clock: () => number = Date.now) {
  const m = new Map<string, { v: string; exp: number }>();
  const h = new Map<string, Map<string, string>>();
  const l = new Map<string, string[]>();
  const live = (k: string) => {
    const e = m.get(k);
    if (e && e.exp <= clock()) m.delete(k);
    return m.get(k);
  };
  const inits: RequestInit[] = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    inits.push(init);
    // A network hop: other requests may land in between.
    await new Promise((r) => setTimeout(r, 0));
    const [cmd, key, val, ...rest] = JSON.parse(String(init.body)) as string[];
    let result: unknown = null;
    if (cmd === "GET") result = live(key!)?.v ?? null;
    else if (cmd === "DEL") result = m.delete(key!) || h.delete(key!) ? 1 : 0;
    else if (cmd === "SET") {
      const nx = rest.includes("NX");
      const px = rest.indexOf("PX");
      if (nx && live(key!)) result = null;
      else {
        m.set(key!, { v: val!, exp: px >= 0 ? clock() + Number(rest[px + 1]) : Infinity });
        result = "OK";
      }
    } else if (cmd === "INCR") {
      const n = Number(live(key!)?.v ?? 0) + 1;
      m.set(key!, { v: String(n), exp: live(key!)?.exp ?? Infinity });
      result = n;
    } else if (cmd === "INCRBY") {
      const n = Number(live(key!)?.v ?? 0) + Number(val);
      m.set(key!, { v: String(n), exp: live(key!)?.exp ?? Infinity });
      result = n;
    } else if (cmd === "PEXPIRE") {
      const e = live(key!);
      if (e) e.exp = clock() + Number(val);
      result = e ? 1 : 0;
    } else if (cmd === "HGET") result = h.get(key!)?.get(val!) ?? null;
    else if (cmd === "HMGET") result = [val!, ...rest].map((field) => h.get(key!)?.get(field) ?? null);
    else if (cmd === "HSET") {
      const pairs = [val!, ...rest];
      const map = h.get(key!) ?? new Map<string, string>();
      let added = 0;
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        if (!map.has(pairs[i]!)) added++;
        map.set(pairs[i]!, pairs[i + 1]!);
      }
      h.set(key!, map);
      result = added;
    } else if (cmd === "HDEL") {
      const map = h.get(key!);
      result = [val!, ...rest].filter((f) => map?.delete(f)).length;
    } else if (cmd === "HKEYS") result = [...(h.get(key!)?.keys() ?? [])];
    else if (cmd === "LPUSH") {
      const list = l.get(key!) ?? [];
      list.unshift(val!, ...rest);
      l.set(key!, list);
      result = list.length;
    } else if (cmd === "LTRIM") {
      const list = l.get(key!) ?? [];
      l.set(key!, list.slice(Number(val), Number(rest[0]) + 1));
      result = "OK";
    } else if (cmd === "LRANGE") result = (l.get(key!) ?? []).slice(Number(val), Number(rest[0]) + 1);
    else if (cmd === "EVAL" && key === TRIM_OLDER_SCRIPT) {
      // ["EVAL", script, "1", KEYS[1], ARGV[1] field, ARGV[2] before]: pop the tail while its field is older.
      const [k, field, before] = [rest[0]!, rest[1]!, rest[2]!];
      const list = l.get(k) ?? [];
      let n = 0;
      while (list.length) {
        const t = new RegExp(`"${field}":"([^"]+)"`).exec(list.at(-1)!)?.[1];
        if (t && t < before) {
          list.pop();
          n++;
        } else break;
      }
      result = n;
    } else if (cmd === "EVAL" && key === CAS_SCRIPT) {
      // ["EVAL", script, "1", KEYS[1], ARGV[1] expected, ARGV[2] next, ARGV[3] doc]
      const [k, expected, next, doc] = [rest[0]!, rest[1]!, rest[2]!, rest[3]!];
      const cur = h.get(k)?.get("v") ?? "0";
      if (cur !== expected) result = 0;
      else {
        // HSET sets these two fields and keeps any others, as Redis does. The script is pinned in test/kv.test.ts.
        h.set(k, new Map([...(h.get(k) ?? []), ["v", next], ["doc", doc]]));
        result = 1;
      }
    } else if (cmd === "EVAL" && key === VERSIONS_SCRIPT) {
      // ["EVAL", script, numkeys, ...KEYS]: each key's v, "0" when missing. The script is pinned in test/kv.test.ts.
      result = rest.slice(0, Number(val)).map((k) => h.get(k)?.get("v") ?? "0");
    } else if (cmd === "EVAL" && key === RENEW_IF_SCRIPT) {
      // ["EVAL", script, "1", KEYS[1], ARGV[1] value, ARGV[2] ttl ms]
      const e = live(rest[0]!);
      if (e && e.v === rest[1]) {
        e.exp = clock() + Number(rest[2]);
        result = 1;
      } else result = 0;
    } else if (cmd === "EVAL" && key === DEL_IF_SCRIPT) {
      // ["EVAL", script, "1", KEYS[1], ARGV[1] value]
      result = live(rest[0]!)?.v === rest[1] ? (m.delete(rest[0]!), 1) : 0;
    } else return new Response(JSON.stringify({ error: `ERR unknown command ${cmd}` }), { status: 400 });
    return new Response(JSON.stringify({ result }));
  }) as unknown as typeof fetch;
  return { f, inits };
}
