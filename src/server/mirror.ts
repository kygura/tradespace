// The monolith keeps nothing on disk that matters: the files its loops write (the watch's state, the desk's spend
// ledger, thesis and journal) are copied to the shared store, and a fresh host takes them back before the loops start.
// The desk's ledger mirrors itself on every real change, marks alone at most every 5m (`desk:state:<id>`, src/desk/ledger.ts); hydrateLedger restores it.
// Everything else the scan and the journal keep is in the store already (scan:state, the signal queue, the journal).
//
// Files are pushed when their content changed (a hash), on a timer and after every owner command. A file newer on
// disk than in the store is kept; one missing or older is replaced by the store's copy.
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Kv } from "../journal/store.ts";
import type { DeskAccount } from "../desk/types.ts";

export interface MirroredFile {
  path: string;
  /** Keep only the last maxBytes of a file that only grows (the desk's journal). */
  maxBytes?: number;
  /** The name in the store (server:file:<key>) when it differs from the path: the watch's files keep their old
   * state/... names wherever RADAR_STATE_DIR puts them, so a copy pushed before the move is still restored. */
  key?: string;
}

type Stored = { at: number; text: string };
export const fileKey = (path: string) => `server:file:${path}`;
const isStored = (v: unknown): v is Stored => !!v && typeof v === "object" && typeof (v as Stored).text === "string" && typeof (v as Stored).at === "number";

const hash = (s: string) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `${s.length}:${h >>> 0}`;
};

const tail = (text: string, max?: number) => {
  if (!max || text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut;
};

export function fileMirror(kv: Kv, files: MirroredFile[], log: (m: string) => void = console.log) {
  const pushed = new Map<string, string>();

  /** Restore every file the store has and the disk lacks (or has older). Returns the paths written. */
  async function hydrate(): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      try {
        const v = await kv.get(fileKey(f.key ?? f.path));
        if (!isStored(v)) continue;
        pushed.set(f.path, hash(v.text));
        const local = existsSync(f.path) ? statSync(f.path).mtimeMs : null;
        if (local != null && local >= v.at) continue;
        mkdirSync(dirname(f.path), { recursive: true });
        writeFileSync(f.path, v.text);
        utimesSync(f.path, new Date(v.at), new Date(v.at));
        out.push(f.path);
      } catch (e) {
        log(`mirror: ${f.path} not restored (${e instanceof Error ? e.message : e})`);
      }
    }
    return out;
  }

  /** Push every file whose content changed since the last push. Returns how many were written. */
  async function flush(): Promise<number> {
    let n = 0;
    const failed: string[] = [];
    for (const f of files) {
      if (!existsSync(f.path)) continue;
      try {
        const text = tail(readFileSync(f.path, "utf8"), f.maxBytes);
        const h = hash(text);
        if (pushed.get(f.path) === h) continue;
        await kv.set(fileKey(f.key ?? f.path), { at: statSync(f.path).mtimeMs, text } satisfies Stored);
        pushed.set(f.path, h);
        n++;
      } catch (e) {
        failed.push(`${f.path} (${e instanceof Error ? e.message : e})`);
      }
    }
    if (failed.length) throw new Error(`not mirrored: ${failed.join(", ")}`);
    return n;
  }

  return { hydrate, flush, files };
}
export type FileMirror = ReturnType<typeof fileMirror>;

/** Restore the desk's ledger (one `desk:state:<id>` per account) where the store's copy is newer than the disk's. */
export async function hydrateLedger(kv: Kv, accounts: Pick<DeskAccount, "id">[], dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const a of accounts) {
    const v = (await kv.get(`desk:state:${a.id}`)) as { updatedAt?: string; accountId?: string } | null;
    if (!v || typeof v !== "object" || v.accountId !== a.id || typeof v.updatedAt !== "string") continue;
    const f = join(dir, `${a.id.replace(/[^\w.-]/g, "_")}.json`);
    if (existsSync(f)) {
      try {
        const local = JSON.parse(readFileSync(f, "utf8")) as { updatedAt?: string };
        if (typeof local.updatedAt === "string" && Date.parse(local.updatedAt) >= Date.parse(v.updatedAt)) continue;
      } catch {
        // a torn local file: the store's copy wins
      }
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(f, JSON.stringify(v, null, 2));
    out.push(a.id);
  }
  return out;
}
