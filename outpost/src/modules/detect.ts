import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ServiceKind } from "../core/types.ts";
import { loadManifest, type Manifest, type ManifestService } from "./manifest.ts";

export type Stack = "bun" | "node" | "python" | "static" | "go" | "procfile" | "dockerfile-unsupported";

export interface PlanService {
  name: string;
  stack: Stack;
  install?: string;
  build?: string;
  start?: string;
  kind: ServiceKind;
  port?: number;
  template: string;
  /** Subdirectory of the source (monorepos); "." for the root. */
  path: string;
  /** Static sites: served directory, relative to path. */
  static_root?: string;
  release_command?: string;
  public?: boolean;
  health_path?: string;
  volume?: string;
  /** Manifest env declarations, passed through for `up`. */
  env?: ManifestService["env"];
  /** Files that led to the choice. */
  evidence: string[];
}

export interface PlanQuestion {
  /** e.g. "services.web.start" — answer with "<path>=<value>". */
  path: string;
  question: string;
  options: string[];
  default: string | null;
}

export interface Plan {
  services: PlanService[];
  questions: PlanQuestion[];
  ready: boolean;
  /** Manifest file the plan read, if any. */
  manifest?: string;
}

const TEMPLATES: Record<Stack, string> = {
  bun: "bun-1",
  node: "node-22",
  python: "python-3.12",
  static: "empty",
  go: "ubuntu-24.04",
  procfile: "ubuntu-24.04",
  "dockerfile-unsupported": "ubuntu-24.04",
};

function readJson(p: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function readText(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

export function parseProcfile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.trim();
  }
  return out;
}

function startQuestion(name: string, options: string[], why: string): PlanQuestion {
  return {
    path: `services.${name}.start`,
    question: `${why} What command starts ${name}? It must listen on $PORT (0.0.0.0) for a web service.`,
    options,
    default: options[0] ?? null,
  };
}

/** Detect one directory. Returns the main service (named `name`) plus Procfile workers. */
function detectDir(dir: string, name: string): { services: PlanService[]; questions: PlanQuestion[] } {
  const has = (f: string) => existsSync(join(dir, f));
  const questions: PlanQuestion[] = [];
  const procfile = has("Procfile") ? parseProcfile(readText(join(dir, "Procfile"))) : {};
  const pkg = has("package.json") ? readJson(join(dir, "package.json")) : null;
  let svc: PlanService;

  if (pkg) {
    const scripts: Record<string, string> = pkg.scripts ?? {};
    const deps: Record<string, string> = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const pmField = String(pkg.packageManager ?? "");
    const pm = has("bun.lock") || has("bun.lockb") || pmField.startsWith("bun")
      ? "bun"
      : has("pnpm-lock.yaml") || pmField.startsWith("pnpm")
        ? "pnpm"
        : has("yarn.lock") || pmField.startsWith("yarn")
          ? "yarn"
          : "npm";
    const evidence = ["package.json"];
    const lock = { bun: has("bun.lock") ? "bun.lock" : "bun.lockb", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock", npm: "package-lock.json" }[pm];
    if (has(lock)) evidence.push(lock);
    const install =
      pm === "bun"
        ? has("bun.lock") || has("bun.lockb") ? "bun install --frozen-lockfile" : "bun install"
        : pm === "pnpm"
          ? has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : "pnpm install"
          : pm === "yarn"
            ? has("yarn.lock") ? "yarn install --frozen-lockfile" : "yarn install"
            : has("package-lock.json") || has("npm-shrinkwrap.json") ? "npm ci" : "npm install";
    const run = (s: string) => `${pm} run ${s}`;
    const build = scripts.build ? run("build") : undefined;
    const runner = pm === "bun" ? "bun run" : "node";
    let start: string | undefined;
    if (procfile.web) {
      start = procfile.web;
      evidence.push("Procfile");
    } else if (scripts.start) start = pm === "npm" ? "npm start" : run("start");
    else if (typeof pkg.main === "string" && has(pkg.main)) start = `${runner} ${pkg.main}`;
    else {
      const entries = pm === "bun" ? ["index.ts", "src/index.ts", "server.ts", "src/server.ts", "index.js", "server.js"] : ["server.js", "index.js", "src/index.js", "app.js"];
      const found = entries.find(has);
      if (found) start = `${runner} ${found}`;
    }
    const stack: Stack = pm === "bun" ? "bun" : "node";
    const isVite = !!deps.vite || ["vite.config.ts", "vite.config.js", "vite.config.mjs"].some(has);
    if (!start && build && (isVite || has("index.html"))) {
      svc = { name, stack: "static", install, build, kind: "static", template: TEMPLATES[stack], path: ".", static_root: "dist", evidence: [...evidence, isVite ? "vite" : "index.html"] };
    } else {
      svc = { name, stack, install, build, start, kind: "web", template: TEMPLATES[stack], path: ".", evidence };
      if (!start) {
        const opts = [scripts.dev ? run("dev") : null, pm === "bun" ? "bun run index.ts" : "node index.js"].filter((x): x is string => !!x);
        questions.push(startQuestion(name, opts, "package.json has no start script or main file."));
      }
    }
  } else if (has("requirements.txt") || has("pyproject.toml")) {
    const evidence = [has("requirements.txt") ? "requirements.txt" : "pyproject.toml"];
    const install = has("requirements.txt") ? "pip install -r requirements.txt" : "pip install .";
    const reqs = (readText(join(dir, "requirements.txt")) + readText(join(dir, "pyproject.toml"))).toLowerCase();
    let start = procfile.web;
    if (start) evidence.push("Procfile");
    const options: string[] = [];
    if (!start) {
      const mod = ["main.py", "app.py", "server.py", "api.py"].find(has)?.replace(/\.py$/, "");
      if (has("manage.py")) {
        const proj = readdirSync(dir).find((d) => {
          try {
            return statSync(join(dir, d)).isDirectory() && existsSync(join(dir, d, "wsgi.py"));
          } catch {
            return false;
          }
        });
        if (proj) options.push(`gunicorn ${proj}.wsgi --bind 0.0.0.0:$PORT`);
      }
      if (mod) {
        if (/fastapi|starlette/.test(reqs)) options.push(`uvicorn ${mod}:app --host 0.0.0.0 --port $PORT`);
        if (/flask/.test(reqs)) options.push(`gunicorn ${mod}:app --bind 0.0.0.0:$PORT`);
        options.push(`python ${mod}.py`);
      }
      const confident = options.length > 0 && (/gunicorn|uvicorn/.test(reqs) || /fastapi|flask|django|starlette/.test(reqs)) && !options[0]!.startsWith("python ");
      if (confident) start = options[0];
      else questions.push(startQuestion(name, options, "No Procfile web: line and no framework entry point was recognised."));
    }
    svc = { name, stack: "python", install, start, kind: "web", template: TEMPLATES.python, path: ".", evidence };
  } else if (has("go.mod")) {
    svc = { name, stack: "go", install: "go mod download", build: "go build -o app .", start: procfile.web ?? "./app", kind: "web", template: TEMPLATES.go, path: ".", evidence: ["go.mod"] };
  } else if (Object.keys(procfile).length) {
    svc = { name, stack: "procfile", start: procfile.web, kind: procfile.web ? "web" : "worker", template: TEMPLATES.procfile, path: ".", evidence: ["Procfile"] };
    if (!procfile.web) {
      const first = Object.entries(procfile).find(([k]) => k !== "release");
      if (first) svc.start = first[1];
    }
  } else if (has("index.html")) {
    svc = { name, stack: "static", kind: "static", template: TEMPLATES.static, path: ".", static_root: ".", evidence: ["index.html"] };
  } else if (has("Dockerfile")) {
    svc = { name, stack: "dockerfile-unsupported", kind: "web", template: TEMPLATES["dockerfile-unsupported"], path: ".", evidence: ["Dockerfile"] };
    const cmd = /^\s*CMD\s+(.+)$/im.exec(readText(join(dir, "Dockerfile")))?.[1];
    let opt: string | undefined;
    if (cmd) {
      try {
        const arr = JSON.parse(cmd);
        opt = Array.isArray(arr) ? arr.join(" ") : cmd;
      } catch {
        opt = cmd;
      }
    }
    questions.push(startQuestion(name, opt ? [opt] : [], "Only a Dockerfile was found; Dockerfile builds are not supported, so the app runs directly."));
  } else {
    svc = { name, stack: "procfile", kind: "web", template: TEMPLATES.procfile, path: ".", evidence: [] };
    questions.push(startQuestion(name, [], "Nothing Outpost knows how to start was found (no package.json, requirements.txt, go.mod, Procfile or index.html)."));
  }

  if (procfile.release && !svc.release_command) svc.release_command = procfile.release;
  const services = [svc];
  for (const [proc, cmd] of Object.entries(procfile)) {
    if (proc === "web" || proc === "release" || (svc.kind === "worker" && svc.start === cmd)) continue;
    services.push({ ...svc, name: proc === "worker" && name !== "web" ? `${name}-worker` : proc, start: cmd, kind: "worker", static_root: undefined, evidence: ["Procfile"] });
  }
  return { services, questions };
}

const FIELDS = new Set(["install", "build", "start", "kind", "port", "public", "health_path", "static_root", "path", "release_command", "template", "volume"]);

function setField(s: PlanService, field: string, value: unknown): void {
  if (!FIELDS.has(field) || value === undefined) return;
  let v = value;
  if (field === "port") v = Number(value);
  if (field === "public") v = value === true || value === "true";
  if (field === "kind" && v === "static" && !s.static_root) s.static_root = "dist";
  if (field === "kind" && v === "static") s.stack = "static";
  (s as unknown as Record<string, unknown>)[field] = v;
}

/** Parse "services.web.start=bun run x" answers into a map. */
export function parseAnswers(list: string[] | Record<string, string> | undefined): Record<string, string> {
  if (!list) return {};
  if (!Array.isArray(list)) return { ...list };
  const out: Record<string, string> = {};
  for (const a of list) {
    const i = a.indexOf("=");
    if (i > 0) out[a.slice(0, i).trim()] = a.slice(i + 1).trim();
  }
  return out;
}

/**
 * Inspect a source tree and say how to build and run it. Manifest values (outpost.toml / ample.toml) override
 * detection; answers ("services.web.start" → value) override both. Pure: reads files, changes nothing.
 */
export async function detect(dir: string, opts: { answers?: Record<string, string>; manifest?: Manifest | null } = {}): Promise<Plan> {
  const loaded = opts.manifest === undefined ? loadManifest(dir) : opts.manifest ? { file: "manifest", manifest: opts.manifest } : null;
  const m = loaded?.manifest;
  let services: PlanService[] = [];
  let questions: PlanQuestion[] = [];

  if (m && Object.keys(m.services).length) {
    for (const [name, ms] of Object.entries(m.services)) {
      const sub = ms.path && ms.path !== "." ? ms.path.replace(/\/+$/, "") : ".";
      const d = detectDir(join(dir, sub), name);
      const base = d.services.find((s) => s.name === name) ?? d.services[0]!;
      const s: PlanService = { ...base, name, path: sub };
      if (ms.kind === "worker" && base.kind !== "worker") {
        const w = d.services.find((x) => x.kind === "worker");
        if (w) s.start = w.start;
      }
      for (const [k, v] of Object.entries(ms)) setField(s, k, v);
      if (ms.runtime) s.template = ms.runtime;
      if (ms.env) s.env = ms.env;
      s.evidence = [...s.evidence, loaded!.file];
      services.push(s);
      questions.push(...d.questions.filter((q) => q.path === `services.${name}.start` && !ms.start && s.kind !== "static" && !s.start));
    }
  } else {
    const d = detectDir(dir, "web");
    services = d.services;
    questions = d.questions;
  }

  for (const [path, value] of Object.entries(opts.answers ?? {})) {
    const m2 = /^services\.([^.]+)\.([a-z_]+)$/.exec(path);
    if (!m2) continue;
    const s = services.find((x) => x.name === m2[1]);
    if (s) setField(s, m2[2]!, value);
  }
  questions = questions.filter((q) => {
    const [, sname, field] = q.path.split(".");
    const s = services.find((x) => x.name === sname);
    if (!s) return false;
    if (field === "start") return !s.start && s.kind !== "static";
    return (s as unknown as Record<string, unknown>)[field!] === undefined;
  });
  return { services, questions, ready: questions.length === 0, ...(loaded ? { manifest: loaded.file } : {}) };
}
