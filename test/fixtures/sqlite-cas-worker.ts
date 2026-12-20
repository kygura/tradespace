// One process of the SqliteKv race (test/kv.test.ts): `loops` read-then-CAS increments of one shared key, each followed
// by a push and an incr. Prints {wins, pushes, errors} as JSON: a lost race is a false, not an error.
import { SqliteKv } from "../../src/journal/sqlite-kv.ts";

const [path, loops] = [process.argv[2]!, Number(process.argv[3])];
const kv = new SqliteKv(path);
let wins = 0, pushes = 0;
const errors: string[] = [];
for (let i = 0; i < loops; i++) {
  try {
    const { value, version } = await kv.getVersioned("doc");
    if (await kv.setIfVersion("doc", version, { n: ((value as { n?: number } | null)?.n ?? 0) + 1 })) wins++;
    await kv.push("log", { pid: process.pid, i }, 100_000);
    await kv.incr("n");
    pushes++;
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
}
console.log(JSON.stringify({ wins, pushes, errors: errors.slice(0, 5) }));
