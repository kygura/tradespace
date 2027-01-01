// Puts a store document back from the daily snapshot in the off-server history (src/history/docs.ts, table `docs`).
// Run by hand only; nothing calls it. Reads Turso with the same settings as the server (TURSO_DATABASE_URL and
// TURSO_AUTH_TOKEN from the env, else the encrypted secrets file the server reads, src/server/secrets.ts) and writes
// into the configured store (kvFromEnv: KV_SQLITE on Ample).
//
//   bun run src/history/restore.ts --list                                   every snapshot, newest first
//   bun run src/history/restore.ts --key <k> [--at <iso>]                   print the snapshot's value
//   bun run src/history/restore.ts --key <k> [--at <iso>] --to-store        dry run: what would be written
//   bun run src/history/restore.ts --key <k> [--at <iso>] --to-store --write   write it into the store
//
// --at picks the newest snapshot taken at or before that time; without it, the newest. The write goes the way the
// key's own writers go: "journal" bumps journal:ver, a frame bumps desk:frames:ver, a versioned key is
// compare-and-set over its current version, the setups list is replaced whole. Running algos (algo:active) go back paused:
// the copy can be a day old, and one that finished since would send its orders again. Look at each, then resume or cancel
// it. Restart the server after a write so
// no loop keeps an older copy in memory.
import { JOURNAL_VER_KEY, kvFromEnv, type Kv } from "../journal/store.ts";
import { FRAMES_VER_KEY } from "../desk/frames.ts";
import { RESEARCH_KEY } from "../desk/research.ts";
import { SETUPS_MAX } from "../desk/setups.ts";
import { docKind, type DocKind } from "./docs.ts";
import { historyFromEnv, type DocOut, type History } from "./turso.ts";

export type RestorePlan = { key: string; kind: DocKind; at: number; bytes: number; value: unknown; current: "absent" | "present" };

/** The snapshot to put back and what the store holds now. Null when the history has no snapshot of the key then.
 * Throws for a key the snapshot never takes, or on a failed read. */
export async function planRestore(h: History, kv: Kv, key: string, atMs?: number): Promise<RestorePlan | null> {
  const kind = docKind(key);
  if (!kind) throw new Error(`${key} is not a key the daily snapshot takes`);
  if (!h.on) throw new Error("history is off: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are needed");
  const snap: DocOut | null = await h.docAt(key, atMs);
  if (!snap) return null;
  const now = kind === "versioned" ? (await kv.getVersioned(key)).value : kind === "list" ? ((await kv.list(key, 1)).length ? true : null) : await kv.get(key);
  return { key, kind, at: snap.at, bytes: JSON.stringify(snap.value).length, value: snap.value, current: now == null ? "absent" : "present" };
}

/** Every algo asked to pause, so the runner sends nothing for it until it is resumed; a cancel stays a cancel. */
const pausedAlgos = (v: unknown) => Object.fromEntries(Object.entries((v ?? {}) as Record<string, { want?: string }>).map(([id, a]) => [id, a.want === "cancel" ? a : { ...a, want: "pause" }]));

/** Writes a plan into the store the way the key's writers do. */
export async function applyRestore(kv: Kv, p: RestorePlan): Promise<void> {
  if (p.kind === "versioned") {
    const value = p.key === "algo:active" ? pausedAlgos(p.value) : p.value;
    for (let i = 0; i < 6; i++) if (await kv.setIfVersion(p.key, await kv.version(p.key), value)) {
      if (p.key === RESEARCH_KEY) await kv.incr(FRAMES_VER_KEY);
      return;
    }
    throw new Error(`${p.key} kept changing; retry`);
  }
  if (p.kind === "list") {
    if (!Array.isArray(p.value)) throw new Error(`${p.key}: the snapshot is not a list`);
    await kv.del(p.key);
    // The list is newest first and push adds to the front: oldest first keeps the order.
    for (const item of [...p.value].reverse()) await kv.push(p.key, item, Math.max(SETUPS_MAX, p.value.length));
    return;
  }
  await kv.set(p.key, p.value);
  if (p.key === "journal") await kv.incr(JOURNAL_VER_KEY);
  if (p.key.startsWith("desk:frame:")) await kv.incr(FRAMES_VER_KEY);
}

const iso = (ms: number) => new Date(ms).toISOString();

async function main(argv: string[]): Promise<number> {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const env = { ...process.env } as Record<string, string | undefined>;
  const { applySecrets } = await import("../server/secrets.ts");
  applySecrets(env, (m) => console.error(m));
  const h = historyFromEnv(env, { log: (m) => console.error(m) });
  if (!h.on) {
    console.error("history is off: set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN (or store them through /setup/turso).");
    return 1;
  }
  if (argv.includes("--list")) {
    const rows = await h.docsList();
    if (!rows.length) console.log("no snapshots");
    for (const r of rows) console.log(`${iso(r.at)}  ${r.key}  ${r.bytes} B`);
    return 0;
  }
  const key = arg("--key");
  if (!key) {
    console.error("usage: bun run src/history/restore.ts --list | --key <k> [--at <iso>] [--to-store [--write]]");
    return 1;
  }
  const atText = arg("--at");
  const atMs = atText ? Date.parse(atText) : undefined;
  if (atText && !Number.isFinite(atMs)) {
    console.error(`--at ${atText}: not a time`);
    return 1;
  }
  if (!argv.includes("--to-store")) {
    const snap = await h.docAt(key, atMs);
    if (!snap) {
      console.error(`no snapshot of ${key}${atText ? ` at or before ${atText}` : ""}`);
      return 1;
    }
    console.error(`${key} as of ${iso(snap.at)}`);
    console.log(JSON.stringify(snap.value, null, 2));
    return 0;
  }
  const kv = kvFromEnv(env);
  const plan = await planRestore(h, kv, key, atMs);
  if (!plan) {
    console.error(`no snapshot of ${key}${atText ? ` at or before ${atText}` : ""}`);
    return 1;
  }
  const line = `${plan.key} (${plan.kind}) from the snapshot of ${iso(plan.at)}, ${plan.bytes} B, into the ${kv.kind} store (it holds the key now: ${plan.current === "present" ? "yes, it will be replaced" : "no"})`;
  if (!argv.includes("--write")) {
    console.log(`dry run: would write ${line}. Add --write to write it.`);
    return 0;
  }
  await applyRestore(kv, plan);
  console.log(`wrote ${line}. Restart the server so no loop keeps an older copy.`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
