import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { paths } from "../core/config.ts";
import type { Ctx, ToolDef } from "../core/context.ts";
import { newId, slugify } from "../core/ids.ts";
import { fail, needsInput, notFound } from "../core/result.ts";
import type { AppRec, WorkspaceRec } from "../core/types.ts";

export const MAX_DOWNLOAD = 16 * 1024 * 1024;
export const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_READ = 512 * 1024;

/** Files never copied into releases nor counted in digests. */
export function isExcluded(rel: string): boolean {
  const parts = rel.split(/[\\/]/);
  return parts.some((p) => p === "node_modules" || p === ".git" || p.startsWith(".env"));
}

// ---------------------------------------------------------------------------------------------------------------
// Path safety

/** Resolve a user path inside root. Leading "/" means the root. Rejects escapes, including through symlinks. */
export function safeJoin(root: string, p: string | undefined): string {
  const rel = (p ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  const full = resolve(root, rel);
  const r = resolve(root);
  if (full !== r && !full.startsWith(r + sep)) throw needsInput("invalid_path", `Path "${p}" leaves the workspace.`);
  // Walk up to the nearest existing ancestor and make sure its real path is still inside the real root.
  let probe = full;
  while (!existsSync(probe) && probe !== r) probe = dirname(probe);
  if (existsSync(r)) {
    const realRoot = realpathSync(r);
    let realProbe: string;
    try {
      realProbe = realpathSync(probe);
    } catch {
      realProbe = probe; // dangling symlink: lstat it below
    }
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + sep)) {
      throw needsInput("invalid_path", `Path "${p}" resolves outside the workspace.`);
    }
    if (existsSync(full) || isSymlink(full)) {
      if (isSymlink(full)) {
        const t = resolve(dirname(full), readlinkSync(full));
        if (t !== r && !t.startsWith(r + sep)) throw needsInput("invalid_path", `Path "${p}" is a link out of the workspace.`);
      }
    }
  }
  return full;
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Sorted relative paths of regular files (and symlinks) under dir, skipping excluded ones. */
export function listFiles(dir: string, exclude: (rel: string) => boolean = isExcluded): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (exclude(rel)) continue;
      if (e.isDirectory()) walk(join(d, e.name), rel);
      else if (e.isFile() || e.isSymbolicLink()) out.push(rel);
    }
  };
  walk(dir, "");
  return out.sort();
}

/** sha256 over sorted paths + contents (symlinks by target) plus an extra string (normalized options). */
export function digestDir(dir: string, extra = ""): string {
  const h = createHash("sha256");
  for (const rel of listFiles(dir)) {
    const full = join(dir, rel);
    h.update(rel + "\0");
    const st = lstatSync(full);
    if (st.isSymbolicLink()) h.update("link:" + readlinkSync(full));
    else {
      h.update(readFileSync(full));
      h.update(st.mode & 0o111 ? "x" : "-");
    }
    h.update("\0");
  }
  h.update(extra);
  return h.digest("hex");
}

/** Copy a tree, skipping excluded paths. Symlinks are copied as links. */
export function copyTree(src: string, dst: string, exclude: (rel: string) => boolean = isExcluded): void {
  mkdirSync(dst, { recursive: true });
  if (!existsSync(src)) return;
  cpSync(src, dst, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
    filter: (s) => {
      const rel = relative(src, s);
      return rel === "" || !exclude(rel);
    },
  });
}

export function emptyDir(dir: string): void {
  if (existsSync(dir)) for (const e of readdirSync(dir)) rmSync(join(dir, e), { recursive: true, force: true });
  else mkdirSync(dir, { recursive: true });
}

/** Fetch an https URL (or one on our own API base) into memory, capped. */
export async function fetchCapped(url: string, max = MAX_DOWNLOAD, allowPrefix?: string): Promise<Uint8Array> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw needsInput("invalid_url", `"${url}" is not a URL.`);
  }
  const own = allowPrefix && url.startsWith(allowPrefix);
  if (u.protocol !== "https:" && !own) throw needsInput("invalid_url", "Only https URLs can be downloaded.");
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw fail("download_failed", `GET ${u.host}${u.pathname} answered ${res.status}.`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw needsInput("too_large", `The file is ${len} bytes; the limit is ${max}.`);
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw needsInput("too_large", `The download passed the ${max}-byte limit.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------------------------
// Tar extraction

async function sh(argv: string[], cwd?: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

const PRESERVED = ["outpost.toml", "ample.toml", ".ample"];

/**
 * Replace dir's content with a tar.gz. Rejects absolute paths, "..", links pointing outside and special files.
 * Keeps outpost.toml / ample.toml / .ample from the old tree unless the archive brings its own.
 */
export async function extractTarGz(
  data: Uint8Array,
  dir: string,
  opts: { preserve?: boolean; dropEnv?: boolean } = {},
): Promise<{ files: number; dropped: string[] }> {
  if (data.byteLength > MAX_ARCHIVE) throw needsInput("too_large", `Archives are limited to ${MAX_ARCHIVE} bytes.`);
  const tmp = mkdtempSync(join(dirname(dir), ".extract-"));
  try {
    const file = join(tmp, "in.tgz");
    writeFileSync(file, data);
    const list = await sh(["tar", "-tvzf", file]);
    if (list.code !== 0) throw needsInput("invalid_archive", `Not a tar.gz archive: ${list.err.trim().slice(0, 300)}`);
    const names = (await sh(["tar", "-tzf", file])).out.split("\n").filter(Boolean);
    for (const n of names) {
      if (n.startsWith("/") || n.split("/").includes("..")) throw needsInput("unsafe_archive", `Archive entry "${n}" escapes the target directory.`);
    }
    const lines = list.out.split("\n").filter(Boolean);
    lines.forEach((line, idx) => {
      const t = line[0];
      if (t && !"-dlh".includes(t)) throw needsInput("unsafe_archive", `Archive has a special file: ${line.slice(0, 200)}`);
      const m = / (?:->|link to) (.+)$/.exec(line);
      if (m && (t === "h" || t === "l")) {
        const target = m[1]!;
        // Symlink targets are relative to the link's directory; hard link targets to the archive root.
        const base = t === "l" ? posix.dirname((names[idx] ?? "").replace(/^\.\//, "")) : ".";
        const joined = posix.normalize(posix.join(base, target));
        if (target.startsWith("/") || joined === ".." || joined.startsWith("../")) {
          throw needsInput("unsafe_archive", `Archive link ${names[idx] ?? ""} points outside the archive (${target}).`);
        }
      }
    });
    const out = join(tmp, "out");
    mkdirSync(out);
    const x = await sh(["tar", "-xzf", file, "-C", out, "--no-same-owner", "--no-same-permissions"]);
    if (x.code !== 0) throw needsInput("invalid_archive", `Extracting failed: ${x.err.trim().slice(0, 300)}`);
    // Symlinks must stay inside.
    const realOut = realpathSync(out);
    const dropped: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        if (e.isSymbolicLink()) {
          const target = resolve(dirname(full), readlinkSync(full));
          if (target !== realOut && !target.startsWith(realOut + sep) && target !== out && !target.startsWith(out + sep)) {
            throw needsInput("unsafe_archive", `Archive link ${relative(out, full)} points outside the archive.`);
          }
        } else if (e.isDirectory()) walk(full);
        else if (!e.isFile()) throw needsInput("unsafe_archive", `Archive has a special file: ${relative(out, full)}`);
        if (opts.dropEnv && e.name.startsWith(".env") && !e.isDirectory()) {
          rmSync(full, { force: true });
          dropped.push(relative(out, full));
        }
      }
    };
    walk(out);
    if (opts.preserve !== false && existsSync(dir)) {
      for (const keep of PRESERVED) {
        if (existsSync(join(dir, keep)) && !existsSync(join(out, keep))) cpSync(join(dir, keep), join(out, keep), { recursive: true, verbatimSymlinks: true });
      }
    }
    const old = `${dir}.old-${Date.now()}`;
    if (existsSync(dir)) renameSync(dir, old);
    renameSync(out, dir);
    rmSync(old, { recursive: true, force: true });
    return { files: listFiles(dir, () => false).length, dropped };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Workspace records

export function getWorkspace(ctx: Ctx, ref: string): WorkspaceRec {
  const ws = ctx.store.find("workspaces", ref);
  if (!ws) throw notFound("workspace", ref);
  return ws;
}

export function findApp(ctx: Ctx, ref: string): AppRec | undefined {
  return (
    ctx.store.find("apps", ref) ??
    ctx.store.all("apps").find((a) => a.service_id === ref || ctx.store.get("services", a.service_id)?.links?.includes(ref))
  );
}

export function createWorkspace(ctx: Ctx, name: string, extra: Partial<WorkspaceRec> = {}): WorkspaceRec {
  const id = newId("ws");
  const dir = join(paths(ctx.config).workspaces, id, "src");
  mkdirSync(dir, { recursive: true });
  const now = ctx.now();
  return ctx.store.put("workspaces", { id, name: slugify(name), dir, created_at: now, updated_at: now, ...extra });
}

/** The source dir of an app's live (or newest) release. */
export function liveSourceDir(app: AppRec): string | undefined {
  const rel = app.releases.find((r) => r.status === "live") ?? app.releases[0];
  return rel ? join(rel.dir, "src") : undefined;
}

/** Workspace from a host directory: copied in fresh (node_modules/.git/.env* excluded), one workspace per dir. */
export function workspaceFromDir(ctx: Ctx, dir: string): WorkspaceRec {
  const abs = resolve(dir);
  let ws = ctx.store.all("workspaces").find((w) => (w as WorkspaceRec & { source_dir?: string }).source_dir === abs);
  if (!ws) ws = createWorkspace(ctx, basename(abs), { source_dir: abs } as Partial<WorkspaceRec>);
  emptyDir(ws.dir);
  copyTree(abs, ws.dir);
  return ws;
}

/** Workspace by id/name, or a host directory (absolute path) copied into one. */
export function resolveWorkspace(ctx: Ctx, ref: string): WorkspaceRec {
  const ws = ctx.store.find("workspaces", ref);
  if (ws) return ws;
  if (isAbsolute(ref) && existsSync(ref) && statSync(ref).isDirectory()) return workspaceFromDir(ctx, ref);
  throw notFound("workspace", ref);
}

function isBinary(buf: Buffer): boolean {
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head.length < buf.length ? head.subarray(0, head.length - 4) : head);
    return false;
  } catch {
    return true;
  }
}

async function maybeDeploy(ctx: Ctx, ws: WorkspaceRec, deploy: boolean | undefined): Promise<Record<string, unknown>> {
  if (!deploy) return {};
  return { deploy: await ctx.deployer.deploy({ path: ws.id }) };
}

function def<S extends z.ZodObject>(t: ToolDef<S>): ToolDef {
  return t as unknown as ToolDef;
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

export const tools: ToolDef[] = [
  def({
    name: "workspace_create",
    description: "Create a workspace (a source tree you edit, then deploy). from_app starts it with the app's live source.",
    input: z.object({
      name: z.string().optional().describe("Workspace name; defaults to the app's name or 'workspace'"),
      from_app: z.string().optional().describe("App id or name whose live source to copy in"),
    }),
    async run(a, ctx) {
      let app: AppRec | undefined;
      if (a.from_app) {
        app = findApp(ctx, a.from_app);
        if (!app) throw notFound("app", a.from_app);
      }
      const ws = createWorkspace(ctx, a.name ?? app?.name ?? "workspace", app ? { from_app: app.id, deploy_name: app.name } : {});
      let files = 0;
      if (app) {
        const src = liveSourceDir(app);
        if (src && existsSync(src)) copyTree(src, ws.dir, () => false);
        files = listFiles(ws.dir).length;
      }
      return { id: ws.id, workspace: ws, files };
    },
  }),
  def({
    name: "workspace_list",
    description: "List workspaces.",
    untracked: true,
    input: z.object({}),
    async run(_a, ctx) {
      return { workspaces: ctx.store.all("workspaces").map((w) => ({ id: w.id, name: w.name, from_app: w.from_app, deploy_name: w.deploy_name, created_at: w.created_at, updated_at: w.updated_at })) };
    },
  }),
  def({
    name: "workspace_read",
    description: "Read a file (text with line numbers for a range or pattern; base64 for binary) or list a directory.",
    untracked: true,
    input: z.object({
      id: z.string(),
      path: z.string().optional().describe("File or directory; default the root"),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      pattern: z.string().optional().describe("Regular expression; returns matching lines with numbers"),
    }),
    async run(a, ctx) {
      const ws = getWorkspace(ctx, a.id);
      const full = safeJoin(ws.dir, a.path);
      if (!existsSync(full)) throw needsInput("not_found", `No file ${a.path ?? "/"} in workspace ${ws.name}.`);
      const st = statSync(full);
      if (st.isDirectory()) {
        const entries = readdirSync(full, { withFileTypes: true })
          .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "link" : "file", size: e.isFile() ? statSync(join(full, e.name)).size : undefined }))
          .sort((x, y) => x.name.localeCompare(y.name));
        return { id: ws.id, path: a.path ?? "/", type: "dir", entries };
      }
      const buf = readFileSync(full);
      if (isBinary(buf)) {
        if (buf.length > MAX_READ * 8) throw needsInput("too_large", `${a.path} is ${buf.length} bytes; binary reads are limited to ${MAX_READ * 8}.`);
        return { id: ws.id, path: a.path, type: "binary", size: buf.length, data_base64: buf.toString("base64") };
      }
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      if (text.endsWith("\n")) lines.pop();
      if (a.pattern !== undefined) {
        let re: RegExp;
        try {
          re = new RegExp(a.pattern);
        } catch (e) {
          throw needsInput("invalid_pattern", String((e as Error).message));
        }
        const hits = lines.map((l, i) => [i + 1, l] as const).filter(([, l]) => re.test(l));
        return { id: ws.id, path: a.path, type: "text", total_lines: lines.length, matches: hits.length, text: hits.map(([n, l]) => `${n}: ${l}`).join("\n") };
      }
      if (a.start_line !== undefined || a.end_line !== undefined) {
        const s = a.start_line ?? 1;
        const e = Math.min(a.end_line ?? lines.length, lines.length);
        const sel = lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`);
        return { id: ws.id, path: a.path, type: "text", total_lines: lines.length, start_line: s, end_line: e, text: sel.join("\n") };
      }
      if (buf.length > MAX_READ) {
        throw needsInput("too_large", `${a.path} has ${lines.length} lines (${buf.length} bytes); read a range with start_line/end_line or a pattern.`);
      }
      return { id: ws.id, path: a.path, type: "text", total_lines: lines.length, text };
    },
  }),
  def({
    name: "workspace_write",
    description: "Write a whole file from text, data_base64 or an https source_url (16 MiB). deploy redeploys the workspace.",
    input: z.object({
      id: z.string(),
      path: z.string(),
      text: z.string().optional(),
      data_base64: z.string().optional(),
      source_url: z.string().optional(),
      executable: z.boolean().optional(),
      deploy: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const ws = getWorkspace(ctx, a.id);
      const given = [a.text, a.data_base64, a.source_url].filter((v) => v !== undefined).length;
      if (given !== 1) throw needsInput("invalid_arguments", "Give exactly one of text, data_base64 or source_url.");
      const full = safeJoin(ws.dir, a.path);
      if (full === resolve(ws.dir)) throw needsInput("invalid_path", "path must name a file.");
      let data: Uint8Array;
      if (a.text !== undefined) data = Buffer.from(a.text, "utf8");
      else if (a.data_base64 !== undefined) data = Buffer.from(a.data_base64, "base64");
      else data = await fetchCapped(a.source_url!, MAX_DOWNLOAD, ctx.config.apiBase);
      if (existsSync(full) && statSync(full).isDirectory()) throw needsInput("invalid_path", `${a.path} is a directory.`);
      mkdirSync(dirname(full), { recursive: true });
      if (isSymlink(full)) rmSync(full);
      writeFileSync(full, data);
      if (a.executable) chmodSync(full, 0o755);
      ctx.store.patch("workspaces", ws.id, {});
      return { id: ws.id, path: a.path, bytes: data.byteLength, ...(await maybeDeploy(ctx, ws, a.deploy)) };
    },
  }),
  def({
    name: "workspace_edit",
    description: "Replace parts of a file: each [old, new] pair's old text must occur exactly once. All edits apply or none do.",
    input: z.object({
      id: z.string(),
      path: z.string(),
      replace: z.array(z.tuple([z.string(), z.string()])).min(1),
      deploy: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const ws = getWorkspace(ctx, a.id);
      const full = safeJoin(ws.dir, a.path);
      if (!existsSync(full) || !statSync(full).isFile()) throw needsInput("not_found", `No file ${a.path} in workspace ${ws.name}.`);
      let text = readFileSync(full, "utf8");
      const problems: { index: number; occurrences: number; old: string }[] = [];
      a.replace.forEach(([oldText, newText], index) => {
        if (oldText === "") {
          problems.push({ index, occurrences: 0, old: oldText });
          return;
        }
        const n = text.split(oldText).length - 1;
        if (n !== 1) problems.push({ index, occurrences: n, old: oldText.slice(0, 200) });
        else text = text.replace(oldText, () => newText);
      });
      if (problems.length) {
        throw needsInput("edit_not_unique", `Nothing was changed: each old text must occur exactly once (${problems.map((p) => `#${p.index}: ${p.occurrences}×`).join(", ")}). Add surrounding lines to make it unique.`, { problems });
      }
      writeFileSync(full, text);
      ctx.store.patch("workspaces", ws.id, {});
      return { id: ws.id, path: a.path, replaced: a.replace.length, ...(await maybeDeploy(ctx, ws, a.deploy)) };
    },
  }),
  def({
    name: "workspace_upload",
    description: "Replace the workspace's source with a tar.gz (base64). outpost.toml / ample.toml / .ample are kept unless the archive has them.",
    input: z.object({ id: z.string(), data_base64: z.string() }),
    async run(a, ctx) {
      const ws = getWorkspace(ctx, a.id);
      const data = Buffer.from(a.data_base64, "base64");
      const r = await extractTarGz(data, ws.dir, { preserve: true });
      ctx.store.patch("workspaces", ws.id, {});
      return { id: ws.id, bytes: data.byteLength, files: r.files };
    },
  }),
  def({
    name: "workspace_import",
    description: "Clone a public https git repository (shallow) into an empty workspace; .git is removed.",
    input: z.object({
      id: z.string().optional().describe("Workspace id or name; a new one is made when omitted"),
      url: z.string(),
      reference: z.string().optional().describe("Branch, tag or commit"),
    }),
    async run(a, ctx) {
      let u: URL;
      try {
        u = new URL(a.url);
      } catch {
        throw needsInput("invalid_url", `"${a.url}" is not a URL.`);
      }
      if (u.protocol !== "https:" || u.username || u.password) throw needsInput("invalid_url", "Only public https git URLs can be imported.");
      if (a.reference && !/^[A-Za-z0-9._\/-]+$/.test(a.reference)) throw needsInput("invalid_reference", "reference has unexpected characters.");
      const ws = a.id ? getWorkspace(ctx, a.id) : createWorkspace(ctx, basename(u.pathname).replace(/\.git$/, "") || "import");
      if (existsSync(ws.dir) && readdirSync(ws.dir).length) throw needsInput("workspace_not_empty", `Workspace ${ws.name} already has files; import into a new workspace.`);
      const tmp = mkdtempSync(join(dirname(ws.dir), ".import-"));
      try {
        const dst = join(tmp, "repo");
        const isSha = a.reference && /^[0-9a-f]{7,40}$/.test(a.reference);
        let r = await sh(["git", "clone", "--depth", "1", ...(a.reference && !isSha ? ["--branch", a.reference] : []), "--", a.url, dst]);
        if (r.code === 0 && isSha) {
          r = await sh(["git", "fetch", "--depth", "1", "origin", a.reference!], dst);
          if (r.code === 0) r = await sh(["git", "checkout", "--quiet", "FETCH_HEAD"], dst);
        }
        if (r.code !== 0) throw fail("import_failed", `git could not clone ${a.url}: ${r.err.trim().split("\n").slice(-3).join(" ")}`, { owner: "app" });
        const head = (await sh(["git", "rev-parse", "HEAD"], dst)).out.trim();
        rmSync(join(dst, ".git"), { recursive: true, force: true });
        emptyDir(ws.dir);
        copyTree(dst, ws.dir, () => false);
        ctx.store.patch("workspaces", ws.id, {});
        return { id: ws.id, name: ws.name, commit: head, files: listFiles(ws.dir).length };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  }),
];
