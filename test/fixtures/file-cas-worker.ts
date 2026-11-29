// One process of the FileKv compare-and-set race (test/kv.test.ts): `loops` read-then-CAS increments of one shared key.
// Prints {wins, errors} as JSON: wins counts writes that landed, errors any throw (a lost race is a false, not an error).
import { FileKv } from "../../src/journal/store.ts";

const [path, loops] = [process.argv[2]!, Number(process.argv[3])];
const kv = new FileKv(path);
let wins = 0;
const errors: string[] = [];
for (let i = 0; i < loops; i++) {
  try {
    const { value, version } = await kv.getVersioned("doc");
    if (await kv.setIfVersion("doc", version, { n: ((value as { n?: number } | null)?.n ?? 0) + 1 })) wins++;
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
}
console.log(JSON.stringify({ wins, errors: errors.slice(0, 5), errorCount: errors.length }));
