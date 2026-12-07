# Outpost

A self-hosted stand-in for [Ample Computer](https://ample.run): one Bun daemon on any Linux box (a VPS, a home
server, a Fly machine) that gives your apps servers, `exec`, supervised services with public URLs, content-addressed
deploys, scheduled jobs, buckets, databases, email and logs — exposed as tools with **Ample's names and argument
shapes** over MCP, REST and a CLI. Prompts written for Ample work unchanged. Outpost never sleeps anything.

See [DESIGN.md](DESIGN.md) for the architecture.

## Quick start (local)

```sh
cd outpost && bun install
OUTPOST_TOKEN=dev bun run daemon          # API on 127.0.0.1:7070, proxy on :8080, state in ./.outpost
```

In another shell:

```sh
export OUTPOST_TOKEN=dev                   # OUTPOST_URL defaults to http://localhost:7070
bun src/cli.ts info
bun src/cli.ts server-create --name sandbox --template bun-1
# commands start in the server's root; /srv, /data, /app, /workspace and volume mounts map into it on the local driver
bun src/cli.ts server-exec --id sandbox -- sh -c 'mkdir -p app && echo "Bun.serve({port:+process.env.PORT,fetch:()=>new Response(\"hi\")})" > app/index.ts'
bun src/cli.ts service-start --server sandbox --name hello --dir /app --command "bun index.ts" --public
curl http://localhost:8080/s/hello/
bun src/cli.ts up .                        # deploy this folder, or apply its outpost.toml
```

`outpost` is the CLI (`bun link` or the `/usr/local/bin/outpost` wrapper from the installer). Flags are kebab-case
versions of the tool's arguments; repeat a flag for arrays (`--env A=1 --env B=2`), pass anything with
`--json '{...}'`, and put argv after `--`. Exit codes: 0 ok, 1 failed, 2 needs input/person, 3 still running.

For a loopback-only toy daemon you may skip auth with `OUTPOST_INSECURE_NO_AUTH=1`; the daemon refuses to start
without `OUTPOST_TOKEN` otherwise.

## VPS install (Debian/Ubuntu)

```sh
git clone <this repo> && cd tradespace/outpost
sudo OUTPOST_DOMAIN=apps.example.com bash deploy/install.sh
```

It installs Bun, copies Outpost to `/opt/outpost`, keeps state in `/var/lib/outpost`, writes `/etc/outpost.env`
with a generated token, enables `outpost.service`, and (with a domain) Caddy with on-demand TLS:
`api.apps.example.com` → API (7070), `*.apps.example.com` → services (8080). Point `apps.example.com` and
`*.apps.example.com` at the box first. It ends by printing the MCP config. Add `INSTALL_DOCKER=1` (or
`OUTPOST_DRIVER=docker`) for container isolation and non-sqlite databases. A container image: `deploy/Dockerfile`.

| Env | Default | |
| --- | --- | --- |
| `OUTPOST_TOKEN` | — | API bearer token(s), comma-separated. Required. |
| `OUTPOST_HOME` | `./.outpost` | State, workspaces, releases, buckets, logs |
| `OUTPOST_API_HOST` / `_PORT` | `127.0.0.1` / `7070` | Control plane |
| `OUTPOST_PROXY_PORT` | `8080` | Public service proxy (Host `<name>.<domain>` or `/s/<name>/`) |
| `OUTPOST_DOMAIN` | — | Base domain for service URLs |
| `OUTPOST_PUBLIC_BASE` / `OUTPOST_API_BASE` | derived | External URLs for services / upload links |
| `OUTPOST_DRIVER` | `local` | `local` (directories) or `docker` (container per server) |
| `OUTPOST_TOOL_PREFIX` | `outpost` | `ample` makes tools answer as `ample_*` |
| `OUTPOST_SOFT_TIMEOUT_SECS` | `45` | After this a call answers `running` + `execution_id` |
| `RESEND_API_KEY` | — | Real email sends (otherwise captured as tests) |

## Connect Claude Code

HTTP (direct to the daemon's `/mcp`):

```sh
claude mcp add --transport http outpost https://api.apps.example.com/mcp --header "Authorization: Bearer $OUTPOST_TOKEN"
```

stdio, proxying to a remote daemon (works through SSH tunnels and anything that speaks the REST API):

```sh
claude mcp add outpost -e OUTPOST_TOKEN=$OUTPOST_TOKEN -- bun /path/to/outpost/src/mcp-stdio.ts --remote https://api.apps.example.com
```

stdio, embedded (runs the whole runtime in the MCP process, state in `OUTPOST_HOME`): `bun src/mcp-stdio.ts`.

REST: `GET /v1/tools`, `POST /v1/tools/<name>` with JSON arguments (HTTP 200 ok/running, 422 needs_input,
402 needs_person, 500 failed), `GET /v1/logs/<service>/stream` (SSE), `GET /healthz`. `src/client.ts` is a typed
client (`new OutpostClient({ baseUrl, token }).call("server_exec", {...})`).

## Tools

Every tool also takes `execution_key` (idempotency: a repeat returns the first call's result) and `workspace_id`
(ignored). Names below are without the prefix.

| Area | Tools |
| --- | --- |
| Servers | `server_create`, `server_destroy`, `server_exec`, `server_keep_awake` (records only) |
| Services | `service_start`, `service_restart`, `service_status`, `service_stop`, `service_delete` |
| Managed deploys | `plan`, `deploy`, `app_list`, `app_get`, `app_rename`, `app_delete`, `logs` |
| Workspaces | `workspace_create`, `workspace_read`, `workspace_write`, `workspace_edit`, `workspace_upload`, `workspace_import`, `workspace_list` |
| Uploads / files | `upload_create`, `upload_get`, `file_put` |
| Manifests | `up` (apply `outpost.toml` / `ample.toml`) |
| Buckets | `bucket_create`, `bucket_get`, `bucket_list`, `bucket_delete`, `bucket_credentials`, `bucket_publish`, `bucket_unpublish`, `bucket_put`, `bucket_get_object`, `bucket_list_objects` (S3 subset at `/s3/`) |
| Databases | `database_create`, `database_get`, `database_list`, `database_delete` (sqlite native; others via docker) |
| Jobs | `job_create`, `job_get`, `job_list`, `job_run`, `job_runs`, `job_pause`, `job_resume`, `job_delete` |
| Email | `email_enable`, `email_disable`, `email_status`, `email_send`, `email_preview`, `email_get`, `email_list`, `email_template` |
| Core | `execution_get`, `operation` (alias), `info` |

`outpost tools` prints the live list.

## Switching from Ample

| Ample | Outpost |
| --- | --- |
| `ample_*` MCP tools | `outpost_*`, or the same `ample_*` names with `OUTPOST_TOOL_PREFIX=ample` |
| `ample.toml` | read as-is (or `outpost.toml`) |
| `<link>.ample.run` | `<name>.<OUTPOST_DOMAIN>` or `<public base>/s/<name>/` |
| `ample up` | `outpost up` |
| `AMPLE_*` env (job token, email) | both `AMPLE_*` and `OUTPOST_*` are injected |
| sleeping / `ample-awake` / keep_awake | not needed: nothing ever sleeps |
| plan limits (`needs_person`) | only the box's own limits (disk, ports) |

To switch: install Outpost, add it as an MCP server (remove or keep Ample's), set `OUTPOST_TOOL_PREFIX=ample` if your
prompts name `ample_*` tools, then `outpost up` in each repo, passing secrets with `--env KEY=value`.

## Manifest

```toml
[volumes.data]
mount = "/data"

[databases.main]
engine = "sqlite"

[services.api]
kind = "web"
public = true
health_path = "/healthz"
install = "bun install --production"
start = "bun run server"

[services.api.env]
DATABASE_URL = { database = "main" }
API_KEY = { secret = true }       # pass with: outpost up --env API_KEY=...

[services.worker]
kind = "worker"
start = "bun run worker"
[services.worker.env]
API_URL = { link = "api" }

[jobs.nightly]
service = "api"
schedule = "0 3 * * *"
timezone = "Europe/Madrid"
request = "POST /tasks/nightly"
```

Apply order: databases and volumes, services (link targets first), buckets, jobs. Idempotent and never destructive.

## Security notes

- **The local driver is not a sandbox.** A "server" is a directory; commands run as the daemon's user with full
  access to the host. Use it only for code you trust (your own apps). For untrusted code use `OUTPOST_DRIVER=docker`
  (one container per server), and still treat the box as single-tenant.
- Path mapping on the local driver: `cd /abs`, a leading absolute program, and any path under `/srv`, `/data`, `/app`,
  `/workspace` or a volume mount (in the command and in env values) are rewritten into the server root, for exec,
  services, jobs and builds alike, so Ample-style commands work unchanged. Other absolute paths (`/etc`, `/tmp`) are
  the host's.
- The API token is equivalent to root on the box: keep `/etc/outpost.env` at mode 600, prefer HTTPS (Caddy) or an
  SSH tunnel, and rotate by editing the file (comma-separate old and new during rotation) and restarting.
- The API binds to 127.0.0.1 by default; only Caddy (or a tunnel) should reach it. Upload links (`/u/<token>`) and
  S3 (`/s3/`, SigV4) carry their own credentials and expire / can be rotated.
- Tokens are compared in constant time; `info` never returns secrets.
