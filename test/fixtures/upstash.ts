// Upstash's REST API for the commands the store sends: one JSON array per POST, `{ result }` back; POST .../pipeline
// takes an array of them (src/server/kv-copy.ts, which also sends SCAN, TYPE, PTTL, HGETALL, RPUSH). EVAL runs only the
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
  const s = new Map<string, Set<string>>();
  const inits: RequestInit[] = [];
  const urls: string[] = [];
  const typeOf = (k: string) => (live(k) ? "string" : h.get(k)?.size ? "hash" : l.get(k)?.length ? "list" : s.get(k)?.size ? "set" : "none");
  const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  // LRANGE / LTRIM's inclusive start and stop, negative from the end as Redis counts them.
  const range = (list: string[], start: string, stop: string) => {
    const at = (i: number) => (i < 0 ? list.length + i : i);
    return list.slice(Math.max(0, at(Number(start))), at(Number(stop)) + 1);
  };
  // One command, as Upstash answers it: { result } or { error }.
  const run = (args: string[]): { result?: unknown; error?: string } => {
    const [cmd, key, val, ...rest] = args;
    let result: unknown = null;
    if (cmd === "GET") result = live(key!)?.v ?? null;
    else if (cmd === "DEL") result = [m, h, l, s].filter((x) => x.delete(key!)).length ? 1 : 0;
    else if (cmd === "TYPE") result = typeOf(key!);
    else if (cmd === "PTTL") {
      const t = typeOf(key!);
      const e = live(key!);
      result = t === "none" ? -2 : e && e.exp !== Infinity ? e.exp - clock() : -1;
    } else if (cmd === "SCAN") {
      // ["SCAN", cursor, "MATCH", pattern, "COUNT", n]: the cursor is an index into the sorted live keys.
      const mi = args.indexOf("MATCH"), ci = args.indexOf("COUNT");
      const re = glob(mi >= 0 ? args[mi + 1]! : "*");
      const count = ci >= 0 ? Number(args[ci + 1]) : 10;
      const all = [...new Set([...m.keys(), ...h.keys(), ...l.keys(), ...s.keys()])].filter((k) => typeOf(k) !== "none" && re.test(k)).sort();
      const at = Number(key);
      const next = at + count;
      result = [next >= all.length ? "0" : String(next), all.slice(at, next)];
    } else if (cmd === "HGETALL") result = [...(h.get(key!) ?? [])].flat();
    else if (cmd === "RPUSH") {
      const list = l.get(key!) ?? [];
      list.push(val!, ...rest);
      l.set(key!, list);
      result = list.length;
    } else if (cmd === "SADD") {
      const set = s.get(key!) ?? new Set<string>();
      for (const x of [val!, ...rest]) set.add(x);
      s.set(key!, set);
      result = set.size;
    } else if (cmd === "SET") {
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
      l.set(key!, range(list, val!, rest[0]!));
      result = "OK";
    } else if (cmd === "LRANGE") result = range(l.get(key!) ?? [], val!, rest[0]!);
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
    } else return { error: `ERR unknown command ${cmd}` };
    return { result };
  };
  const f = (async (url: string, init: RequestInit = {}) => {
    inits.push(init);
    urls.push(String(url));
    // A network hop: other requests may land in between.
    await new Promise((r) => setTimeout(r, 0));
    const body = JSON.parse(String(init.body)) as string[] | string[][];
    // POST <base>/pipeline: an array of commands, an array of { result } / { error } back, in order.
    if (String(url).replace(/\/+$/, "").endsWith("/pipeline")) return new Response(JSON.stringify((body as string[][]).map(run)));
    const out = run(body as string[]);
    return new Response(JSON.stringify(out), { status: out.error ? 400 : 200 });
  }) as unknown as typeof fetch;
  return { f, inits, urls };
}
