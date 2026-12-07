import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Ctx, ToolDef } from "../core/context.ts";
import { newId, newSecret } from "../core/ids.ts";
import { needsInput, notFound, toEnvelope } from "../core/result.ts";
import type { UploadRec, WorkspaceRec } from "../core/types.ts";
import { callTool, getTool } from "./registry.ts";
import { createWorkspace, extractTarGz, getWorkspace, MAX_ARCHIVE, safeJoin } from "./workspaces.ts";

const TTL_MS = 60 * 60 * 1000;

function urls(ctx: Ctx, token: string) {
  const u = `${ctx.config.apiBase}/u/${token}`;
  return { upload_url: u, page_url: u };
}

function view(ctx: Ctx, u: UploadRec): Record<string, unknown> {
  return {
    id: u.id,
    state: u.state,
    ...urls(ctx, u.token),
    expires_at: u.expires_at,
    target: u.target,
    ...(u.bytes !== undefined ? { bytes: u.bytes } : {}),
    ...(u.result ? { result: u.result } : {}),
    ...(u.target.archive ? { command: `tar czf - . | curl -sS -T - ${urls(ctx, u.token).upload_url}` } : {}),
  };
}

function terminal(u: UploadRec): boolean {
  if (u.state === "failed" || u.state === "deployed") return true;
  return u.state === "received" && !u.target.deploy;
}

function page(u: UploadRec, url: string): string {
  const what = u.target.archive ? "a .tar.gz of the app folder" : u.target.path ? `the file for ${u.target.path}` : "a file";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Upload</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}#s{margin-top:1rem}</style></head>
<body><h1>Upload</h1><p>Choose ${what}. The link expires ${u.expires_at}.</p>
<input type="file" id="f"><div id="s"></div>
<script>
document.getElementById('f').onchange=async e=>{const f=e.target.files[0];if(!f)return;const s=document.getElementById('s');s.textContent='Uploading '+f.name+'…';
try{const r=await fetch(${JSON.stringify(url)},{method:'PUT',body:f,headers:{'X-File-Name':encodeURIComponent(f.name)}});const j=await r.json();
s.textContent=r.ok?'Done. You can close this page.':'Failed: '+((j.error&&j.error.message)||r.status);}catch(err){s.textContent='Failed: '+err}};
</script></body></html>`;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readCapped(req: Request, max: number): Promise<Uint8Array> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > max) throw needsInput("too_large", `Uploads are limited to ${max} bytes.`);
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) throw needsInput("too_large", `Uploads are limited to ${max} bytes.`);
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** PUT/GET /u/<token>. GET serves a drop page; PUT stores the body where upload_create said. */
export async function handleUpload(ctx: Ctx, req: Request, token: string): Promise<Response> {
  const u = ctx.store.all("uploads").find((x) => x.token === token);
  if (!u) return json(404, { status: "needs_input", error: { code: "not_found", message: "Unknown upload link." } });
  const url = urls(ctx, token).upload_url;
  if (Date.parse(u.expires_at) < Date.now() && u.state === "waiting") return json(410, { status: "needs_input", error: { code: "expired", message: "This upload link expired; create a new one." } });
  if (req.method === "GET" || req.method === "HEAD") {
    return new Response(req.method === "HEAD" ? null : page(u, url), { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (req.method !== "PUT" && req.method !== "POST") return json(405, { status: "failed", error: { code: "method", message: "Use PUT." } });
  if (u.state !== "waiting") return json(409, { status: "needs_input", error: { code: "already_used", message: `This link already received a file (${u.state}).` } });

  try {
    const data = await readCapped(req, MAX_ARCHIVE);
    const t = u.target;
    let result: Record<string, unknown>;
    let wsForDeploy: WorkspaceRec | undefined;
    if (t.bucket_id) {
      const key = (t.path ?? req.headers.get("x-file-name") ?? "upload").replace(/^\/+/, "");
      if (getTool("bucket_put")) {
        result = { bucket_id: t.bucket_id, key, ...(await callTool(ctx, "bucket_put", { id: t.bucket_id, key, data_base64: Buffer.from(data).toString("base64") })) };
      } else {
        const b = ctx.store.find("buckets", t.bucket_id);
        if (!b) throw notFound("bucket", t.bucket_id);
        const full = safeJoin(b.dir, key);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, data);
        result = { bucket_id: b.id, key };
      }
    } else if (t.archive) {
      let ws = t.workspace_id ? ctx.store.get("workspaces", t.workspace_id) : undefined;
      if (!ws) {
        ws = createWorkspace(ctx, t.name ?? "upload", t.name ? { deploy_name: t.name } : {});
        ctx.store.patch("uploads", u.id, { target: { ...t, workspace_id: ws.id } });
      }
      const r = await extractTarGz(data, ws.dir, { preserve: true, dropEnv: true });
      ctx.store.patch("workspaces", ws.id, {});
      result = { workspace_id: ws.id, files: r.files, ...(r.dropped.length ? { dropped_env_files: r.dropped } : {}) };
      wsForDeploy = ws;
    } else {
      const ws = getWorkspace(ctx, t.workspace_id!);
      const path = t.path ?? decodeURIComponent(req.headers.get("x-file-name") ?? "upload");
      const full = safeJoin(ws.dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
      ctx.store.patch("workspaces", ws.id, {});
      result = { workspace_id: ws.id, path };
      wsForDeploy = ws;
    }
    ctx.store.patch("uploads", u.id, { state: "received", bytes: data.byteLength, result });
    if (t.deploy && wsForDeploy) {
      const ws = wsForDeploy;
      // Deploy in the background; upload_get with wait reports the outcome.
      void ctx.deployer
        .deploy({ path: ws.id, ...(t.name ? { name: t.name } : {}) })
        .then((d) => ctx.store.patch("uploads", u.id, { state: d.status === "ok" ? "deployed" : "failed", result: { ...result, deploy: d } }))
        .catch((e) => ctx.store.patch("uploads", u.id, { state: "failed", result: { ...result, deploy: toEnvelope(e) } }));
      return json(200, { status: "ok", state: "received", bytes: data.byteLength, deploying: true, ...result });
    }
    return json(200, { status: "ok", state: "received", bytes: data.byteLength, ...result });
  } catch (e) {
    const env = toEnvelope(e);
    ctx.store.patch("uploads", u.id, { state: "failed", result: env });
    return json(env.status === "needs_input" ? 400 : 500, env);
  }
}

function def<S extends z.ZodObject>(t: ToolDef<S>): ToolDef {
  return t as unknown as ToolDef;
}

export const tools: ToolDef[] = [
  def({
    name: "upload_create",
    description:
      "Make a one-hour upload link. archive: a tar.gz of an app folder becomes a workspace (env files dropped), deployed under name when deploy is set — run the returned command from the folder. Otherwise path names the file in workspace or the key in bucket; give the person page_url.",
    input: z.object({
      archive: z.boolean().optional(),
      bucket: z.string().optional(),
      deploy: z.boolean().optional(),
      name: z.string().optional().describe("App/workspace name for archive uploads"),
      path: z.string().optional(),
      workspace: z.string().optional().describe("Workspace id or name"),
    }),
    async run(a, ctx) {
      if (a.bucket && (a.workspace || a.archive)) throw needsInput("invalid_arguments", "Give bucket, or workspace/archive, not both.");
      const target: UploadRec["target"] = {};
      if (a.bucket) {
        const b = ctx.store.find("buckets", a.bucket);
        if (!b) throw notFound("bucket", a.bucket);
        target.bucket_id = b.id;
        if (a.path) target.path = a.path;
      } else {
        if (a.workspace) {
          const ws = getWorkspace(ctx, a.workspace);
          target.workspace_id = ws.id;
          if (a.path) safeJoin(ws.dir, a.path);
        }
        if (a.archive) target.archive = true;
        else if (!target.workspace_id) throw needsInput("invalid_arguments", "Give archive, workspace (with path) or bucket.");
        if (a.path && !a.archive) target.path = a.path;
        if (a.name) target.name = a.name;
        if (a.deploy) target.deploy = true;
      }
      const now = ctx.now();
      const rec: UploadRec = {
        id: newId("upl"),
        token: newSecret(18),
        target,
        expires_at: new Date(Date.now() + TTL_MS).toISOString(),
        state: "waiting",
        created_at: now,
        updated_at: now,
      };
      ctx.store.put("uploads", rec);
      return view(ctx, rec);
    },
  }),
  def({
    name: "upload_get",
    description: "State of an upload link; wait (≤50 s) returns as soon as the file arrived (and its deploy finished).",
    untracked: true,
    input: z.object({ id: z.string(), wait: z.number().min(0).max(50).optional() }),
    async run(a, ctx) {
      const find = () => ctx.store.get("uploads", a.id) ?? ctx.store.all("uploads").find((u) => u.token === a.id);
      let u = find();
      if (!u) throw notFound("upload", a.id);
      const deadline = Date.now() + (a.wait ?? 0) * 1000;
      while (!terminal(u) && Date.now() < deadline && Date.parse(u.expires_at) > Date.now()) {
        await Bun.sleep(250);
        u = find()!;
      }
      return view(ctx, u);
    },
  }),
];
