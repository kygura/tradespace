// Where the watch's settings live: one place that the watch, the MCP tools, Nicolás's own edits and the routine all read
// and write, so they always see the same state.
//
//   GitStore   the radar-control branch of this repository (the deployed default). Every change is a commit, so the
//              branch history is the change log: who, when, why, and the content before it, which is what a revert puts
//              back. Survives a redeploy or a lost machine with no volume, can be edited by hand on GitHub, and can be
//              read by a Claude session that can only reach GitHub.
//   FileStore  a local folder (RADAR_CONTROL_DIR, default ./radar) for dev runs without a token, with its change log in
//              changes.jsonl next to the files.
//
// Writes are compare-and-swap on the version read: a write based on a stale read fails rather than overwrite a change
// made a second earlier by someone else.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Fetch } from "../http.ts";
import type { GhConfig } from "./publish.ts";

export const CONTROL_NAMES = ["zones", "config", "profiles", "goals"] as const;
export type ControlName = (typeof CONTROL_NAMES)[number];
export const isControlName = (x: unknown): x is ControlName => typeof x === "string" && (CONTROL_NAMES as readonly string[]).includes(x);
export const controlPath = (n: ControlName) => `radar/${n}.json`;

export type ControlChange = {
  id: string;
  at: string;
  author: string;
  /** The files the change touched (one, for a change made through the tools; any, for a hand edit). */
  files: ControlName[];
  summary: string;
};

export class ConflictError extends Error {}

export interface ControlStore {
  where: string;
  read(name: ControlName): Promise<{ text: string | null; version: string | null }>;
  /** `expect` is the version the new text was built on (null: the file must not exist yet). */
  write(name: ControlName, text: string, meta: { author: string; summary: string; expect: string | null }): Promise<ControlChange>;
  log(opts: { name?: ControlName; limit: number }): Promise<ControlChange[]>;
  /** What each file a change touched held just before it (null: it did not exist). */
  before(changeId: string): Promise<Array<{ name: ControlName; text: string | null }>>;
}

const AUTHOR_TRAILER = "Radar-Author:";
const clean = (s: string, max: number) => s.replace(/[\r\n]+/g, " ").trim().slice(0, max);

function parseMessage(message: string, fallbackAuthor: string): { summary: string; author: string } {
  const lines = message.split("\n");
  const trailer = lines.find((l) => l.startsWith(AUTHOR_TRAILER));
  return { summary: lines[0] ?? "", author: trailer ? trailer.slice(AUTHOR_TRAILER.length).trim() : fallbackAuthor };
}

// ---------- GitHub branch ----------

type GhContent = { sha: string; content?: string; encoding?: string };
type GhCommit = { sha: string; commit: { message: string; author?: { name?: string; date?: string }; committer?: { date?: string } }; author?: { login?: string } | null; parents?: Array<{ sha: string }>; files?: Array<{ filename: string }> };

export class GitStore implements ControlStore {
  where: string;
  constructor(
    private cfg: GhConfig,
    private f: Fetch = fetch,
  ) {
    this.where = `${cfg.repo}@${cfg.controlBranch}`;
  }

  private async gh<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T | null }> {
    const r = await this.f(`https://api.github.com/repos/${this.cfg.repo}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.cfg.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let body: T | null = null;
    try {
      body = text ? (JSON.parse(text) as T) : null;
    } catch {
      body = null;
    }
    return { status: r.status, body };
  }

  private async contentAt(path: string, ref: string): Promise<{ text: string | null; version: string | null }> {
    const r = await this.gh<GhContent>(`/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (r.status === 404) return { text: null, version: null };
    if (r.status !== 200 || !r.body) throw new Error(`github ${r.status} reading ${ref}:${path}`);
    const text = r.body.encoding === "base64" && r.body.content != null ? Buffer.from(r.body.content, "base64").toString("utf8") : (r.body.content ?? "");
    return { text, version: r.body.sha };
  }

  read(name: ControlName) {
    return this.contentAt(controlPath(name), this.cfg.controlBranch);
  }

  /** Create the control branch from the default branch's head, the first time anything is written. */
  private async ensureBranch(): Promise<void> {
    const ref = await this.gh(`/git/ref/heads/${encodeURIComponent(this.cfg.controlBranch)}`);
    if (ref.status === 200) return;
    const repo = await this.gh<{ default_branch: string }>("");
    const base = await this.gh<{ object: { sha: string } }>(`/git/ref/heads/${encodeURIComponent(repo.body?.default_branch ?? "main")}`);
    if (!base.body) throw new Error(`github ${base.status} reading the default branch`);
    const made = await this.gh("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${this.cfg.controlBranch}`, sha: base.body.object.sha }) });
    if (made.status !== 201 && made.status !== 422) throw new Error(`github ${made.status} creating ${this.cfg.controlBranch}`);
  }

  async write(name: ControlName, text: string, meta: { author: string; summary: string; expect: string | null }): Promise<ControlChange> {
    const author = clean(meta.author, 60) || "unknown";
    const summary = clean(meta.summary, 200) || `update ${name}`;
    const body = JSON.stringify({
      message: `radar ${name}: ${summary}\n\n${AUTHOR_TRAILER} ${author}`,
      content: Buffer.from(text, "utf8").toString("base64"),
      branch: this.cfg.controlBranch,
      ...(meta.expect ? { sha: meta.expect } : {}),
    });
    const put = () => this.gh<{ commit: { sha: string; committer?: { date?: string } } }>(`/contents/${controlPath(name)}`, { method: "PUT", body });
    let r = await put();
    if (r.status === 404) {
      await this.ensureBranch();
      r = await put();
    }
    // 409: the sha sent is not the file's current one. 422: a sha was missing for a file that exists (or sent for one
    // that does not). Both mean someone else wrote in between.
    if (r.status === 409 || r.status === 422) throw new ConflictError(`radar/${name}.json changed since it was read; read it again`);
    if ((r.status !== 200 && r.status !== 201) || !r.body) throw new Error(`github ${r.status} writing ${name}`);
    return { id: r.body.commit.sha, at: r.body.commit.committer?.date ?? new Date().toISOString(), author, files: [name], summary: `radar ${name}: ${summary}` };
  }

  async log(opts: { name?: ControlName; limit: number }): Promise<ControlChange[]> {
    const path = opts.name ? controlPath(opts.name) : "radar";
    const r = await this.gh<GhCommit[]>(`/commits?sha=${encodeURIComponent(this.cfg.controlBranch)}&path=${encodeURIComponent(path)}&per_page=${Math.min(100, Math.max(1, opts.limit))}`);
    if (r.status === 404) return [];
    if (r.status !== 200 || !r.body) throw new Error(`github ${r.status} listing changes`);
    return r.body.map((c) => {
      const { summary, author } = parseMessage(c.commit.message, `${c.author?.login ?? c.commit.author?.name ?? "unknown"} (by hand)`);
      const named = /^radar (zones|config|profiles|goals):/.exec(summary)?.[1];
      return { id: c.sha, at: c.commit.committer?.date ?? c.commit.author?.date ?? "", author, files: named ? [named as ControlName] : opts.name ? [opts.name] : [], summary };
    });
  }

  async before(changeId: string): Promise<Array<{ name: ControlName; text: string | null }>> {
    if (!/^[0-9a-f]{7,40}$/i.test(changeId)) throw new Error("change_id is a commit sha from list_changes");
    const c = await this.gh<GhCommit>(`/commits/${changeId}`);
    if (c.status !== 200 || !c.body) throw new Error(`github ${c.status} reading change ${changeId}`);
    const parent = c.body.parents?.[0]?.sha;
    const names = (c.body.files ?? []).map((f) => /^radar\/(zones|config|profiles|goals)\.json$/.exec(f.filename)?.[1]).filter((n): n is ControlName => isControlName(n));
    if (!names.length) throw new Error(`change ${changeId} touched no radar settings file`);
    return Promise.all(names.map(async (name) => ({ name, text: parent ? (await this.contentAt(controlPath(name), parent)).text : null })));
  }
}

// ---------- local folder ----------

type LogRow = ControlChange & { prior: Record<string, string | null> };
const versionOf = (text: string) => createHash("sha1").update(text).digest("hex");

export class FileStore implements ControlStore {
  where: string;
  private seq = 0;
  constructor(private dir: string) {
    this.where = `local folder ${dir}`;
  }
  private file(name: ControlName) {
    return `${this.dir}/${name}.json`;
  }
  private rows(): LogRow[] {
    try {
      return readFileSync(`${this.dir}/changes.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as LogRow);
    } catch {
      return [];
    }
  }
  async read(name: ControlName) {
    try {
      const text = readFileSync(this.file(name), "utf8");
      return { text, version: versionOf(text) };
    } catch {
      return { text: null, version: null };
    }
  }
  async write(name: ControlName, text: string, meta: { author: string; summary: string; expect: string | null }): Promise<ControlChange> {
    const cur = await this.read(name);
    if (cur.version !== meta.expect) throw new ConflictError(`radar/${name}.json changed since it was read; read it again`);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file(name), text);
    const at = new Date().toISOString();
    const change: ControlChange = { id: `${Date.now().toString(36)}${(this.seq++).toString(36)}${versionOf(text).slice(0, 6)}`, at, author: clean(meta.author, 60) || "unknown", files: [name], summary: `radar ${name}: ${clean(meta.summary, 200) || `update ${name}`}` };
    appendFileSync(`${this.dir}/changes.jsonl`, `${JSON.stringify({ ...change, prior: { [name]: cur.text } })}\n`);
    return change;
  }
  async log(opts: { name?: ControlName; limit: number }): Promise<ControlChange[]> {
    return this.rows()
      .filter((r) => !opts.name || r.files.includes(opts.name))
      .reverse()
      .slice(0, opts.limit)
      .map(({ prior: _p, ...c }) => c);
  }
  async before(changeId: string) {
    const row = this.rows().find((r) => r.id === changeId);
    if (!row) throw new Error(`no change ${changeId}`);
    return row.files.map((name) => ({ name, text: row.prior[name] ?? null }));
  }
}
