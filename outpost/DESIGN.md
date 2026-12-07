# Outpost design

Outpost is a self-hosted stand-in for Ample Computer: one Bun daemon on any Linux box (a Hetzner VPS, a home server,
a Fly machine) that gives an app the same things Ample does — servers, `exec`, supervised services with public URLs,
content-addressed deploys from a workspace, scheduled jobs, buckets, databases, email, logs — and exposes them as
tools with Ample's names and argument shapes over MCP, REST and a CLI.

Two goals:

1. **Fallback for tradespace.** When Ample's free tier ends or costs pass the budget, point the same deploy steps
   (and the same model prompts) at Outpost. `OUTPOST_TOOL_PREFIX=ample` makes the tools answer to `ample_*` names.
2. **A wrapper for any app.** `outpost up` in any repo reads `outpost.toml` (or `ample.toml`) and brings up its
   services, jobs, volumes and databases on whatever box runs the daemon.

## Layout

```
src/
  core/          config, ids, store (state.json), types (records), result envelope, context (module contracts),
                 dispatch (execution_key idempotency, 45 s soft timeout → status running)
  modules/       one file per resource family; each exports `tools: ToolDef[]` and, where needed, a factory
    drivers.ts     local + docker server drivers               (builder A)
    logs.ts        ring buffer + JSONL files                   (builder A)
    services.ts    supervisor, health checks, ports            (builder A)
    servers.ts     server_create/destroy/exec/keep_awake tools (builder A)
    proxy.ts       public reverse proxy by Host or /s/<name>/  (builder A)
    workspaces.ts  workspace create/read/write/edit/upload/import  (builder B)
    detect.ts      stack detection + plan questions            (builder B)
    deploy.ts      plan, deploy, app list/get/delete/rename, logs tool, file_put  (builder B)
    uploads.ts     upload links (PUT /u/<token>), upload_get   (builder B)
    manifest.ts    outpost.toml / ample.toml parsing + `up`    (builder B)
    buckets.ts     bucket tools + S3-subset HTTP handler       (builder C)
    databases.ts   sqlite native; postgres/mysql/redis/mongo via docker  (builder C)
    jobs.ts        cron/every scheduler, job tools             (builder C)
    email.ts       email tools; capture outbox; Resend for real sends  (builder C)
  tools.ts       collects every module's tools + core tools (execution_get, operation)   (builder D)
  runtime.ts     builds Ctx from config (wires modules together)                         (builder D)
  api.ts         REST: GET /v1/tools, POST /v1/tools/<name>, /mcp (streamable HTTP), /u/<token> uploads, /s3/*  (D)
  mcp.ts         MCP server built from the tool registry; mcp-stdio.ts entry             (builder D)
  daemon.ts      boot: load store, restore services, start scheduler, serve API + proxy  (builder D)
  cli.ts         `outpost <tool> --flag value`, `outpost up`, `outpost mcp`, `outpost daemon`  (builder D)
  client.ts      typed fetch client for the REST API                                     (builder D)
```

## Contracts

- `src/core/context.ts` is the contract. Modules talk to each other only through `Ctx` (`ctx.services`,
  `ctx.driver()`, `ctx.logs`, `ctx.deployer`, `ctx.store`). Don't import another module's internals.
- Tool `name` is the base name (`server_exec`); the prefix is added on exposure. Input is a zod v4 object **without**
  `execution_key`/`workspace_id` (dispatch adds them). `run` returns a plain object (merged into
  `{status:"ok", ...}`) or throws `OutpostError` from `core/result.ts` (`needsInput`, `fail`, `notFound`, `limit`).
- Tool names and arguments follow Ample's MCP catalog (see "Ample surface" below) so prompts carry over.
- Records live in `ctx.store` collections (`core/store.ts`); blobs on disk under `paths(config)`.
- Never pause or sleep anything. Outpost is always-on; `server_keep_awake` records holds only for parity.

## Ample surface to mirror (from the live tool catalog)

server_create{name,size,template,volume,wait} · server_destroy{id,destroy_live_deployments,yes} ·
server_exec{id,command[],stream,timeout_secs} · server_keep_awake{id,duration,reason,release} ·
service_start{server,name,dir,command,env[],kind,port,public,health_path,wait_secs} · service_restart{id} ·
service_status{id} · service_delete{id,yes} · deploy{path|service_or_path,name,env[],kind,public,private,port,start,
build_command,install_command,release_command,health_path,health_timeout_secs,database[],link[],volume,runtime,
target_server,force,wait_secs} · plan{path,answers[],write} · app_list · app_get{id} · app_delete{id} ·
app_rename{id,title,link} · logs{deployment_id,kind,tail} · operation{id,wait_secs} · execution_get{id,wait_secs} ·
workspace_create{name,from_app} · workspace_read{id,path,start_line,end_line,pattern} ·
workspace_write{id,path,text|data_base64|source_url,executable,deploy} · workspace_edit{id,path,replace[[old,new]],deploy} ·
workspace_upload{id,data_base64 (tar.gz)} · workspace_import{id,url,reference} · upload_create{archive,bucket,deploy,name,
path,workspace} · upload_get{id,wait} · file_put{app|workspace_id|bucket,file{download_url},path,deploy} ·
bucket_create{name,quota_mb,region} · bucket_get · bucket_list · bucket_delete · bucket_credentials · bucket_publish ·
bucket_put{id,key,text|data_base64|source_url,content_type} · database_create{name,engine,size} · database_get ·
database_list · database_delete · job_create{name,service,schedule,timezone,every,command,request,retries,timeout} ·
job_get{name} · job_list{service} · job_run{name,wait,wait_secs} · job_runs{name,limit} · email_enable{app,sender,
display_name,reply_to} · email_disable · email_status · email_send / email_preview{app,to[],subject,text,html,template,
variables,test,idempotency_key} · email_get{id} · email_template{app,action,slug,mjml,subject,text,publish}.

Outpost-only extras: `up` (apply a manifest), `service_stop`, `bucket_get_object`/`bucket_list_objects`.

## Ample behaviours worth copying (research notes, Dec 2026)

- Health: any HTTP answer below 500 is healthy. Web services listen on `$PORT` on 0.0.0.0.
- Deploys are content-addressed: same source + same options = no-op reporting live, unless `force`.
  Blue/green: new release starts on a new port, health-checked, then the proxy switches; failed health → old stays.
  `release_command` runs before go-live; non-zero fails the deploy.
- Jobs: `command` runs in the service's dir with its env; `request` ("POST /path") hits the service with header
  `Ample-Job-Token` (Outpost also sends `Outpost-Job-Token`) equal to env `AMPLE_JOB_TOKEN`/`OUTPOST_JOB_TOKEN`.
  Same args = no-op, different args update. `every` (5m/1h) or cron + IANA timezone. retries 0-5, timeout default 10m.
- Injected env: PORT, DATABASE_URL (or bound key), `<NAME>_URL` for links, AWS_* + S3_BUCKET for bound buckets,
  email URL/TOKEN/FROM, job token. Outpost injects both `OUTPOST_*` and `AMPLE_*` spellings.
- Manifest: `[services.<name>]` start/build/install/kind/port/public/health_path, `[services.<name>.env]` with literal,
  `{secret=true}`, `{database="main"}`, `{link="api"}`; `[databases.<name>] engine`; `[volumes.<name>] mount`;
  `[buckets.<name>] service`; `[jobs.<name>] service, schedule|every, command|request`. Apply order: databases and
  volumes, services (links after their targets), jobs. Idempotent, never destructive.
- Errors: `{status, error:{code,message,details}}`; CLI exits 0 ok, 1 failed, 2 needs input.

## tradespace's needs (scout, Dec 2026)

Always-on Bun 1.4 processes with state on a volume: desk loop (`bun run desk`, `DESK_STATE_DIR`, optional `PORT`),
radar watch (`bun run watch`, `GET /healthz`, `state/`), scan scheduler (`bun run scheduler`, `state/`, `out/`), the
journal/API (`bun run journal`). Crons today on Vercel and GitHub Actions (research, intel, watch-replay, goals,
session-end). Secrets: KV_REST_API_URL/TOKEN, ANTHROPIC_API_KEY, PROPR_*, CLAUDE_ROUTINE_TOKEN, RADAR_GITHUB_TOKEN.
Needs a non-US egress IP (Binance/Bybit). No native deps.
