import { createHash } from "node:crypto";
import { z } from "zod";
import type { Ctx, ToolDef } from "../core/context.ts";
import { newId, newSecret } from "../core/ids.ts";
import { OutpostError, needsInput, notFound, toEnvelope } from "../core/result.ts";
import type { EmailRec, ServiceRec } from "../core/types.ts";

/**
 * App email. email_enable gives an app (a service) a sender and a bearer token and puts OUTPOST_EMAIL_URL/TOKEN/FROM
 * (plus AMPLE_EMAIL_* aliases) in its env; the app POSTs to <apiBase>/v1/email/send. Real delivery goes through
 * Resend when RESEND_API_KEY and OUTPOST_EMAIL_DOMAIN (a domain verified in Resend) are set; otherwise, and for
 * test:true or previews, the message is captured in the store. Templates are stored per app; rendering is plain
 * {{var}} / {{{var}}} substitution. There is no MJML compiler: a template's mjml is used verbatim as its HTML.
 *
 * Records (store "emails"): kind "config" (one per app), "template" (one per app+slug), "message".
 */

const ADDR = z.string().regex(/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/, "must be an email address");
const RESEND_URL = "https://api.resend.com/emails";
const ENV_KEYS = ["OUTPOST_EMAIL_URL", "OUTPOST_EMAIL_TOKEN", "OUTPOST_EMAIL_FROM", "AMPLE_EMAIL_URL", "AMPLE_EMAIL_TOKEN", "AMPLE_EMAIL_FROM"];

interface EmailConfig {
  enabled: boolean;
  sender: string;
  display_name: string;
  reply_to: string;
  domain: string;
  from: string;
  token: string;
}

interface TemplateData {
  slug: string;
  name: string;
  draft: TemplateBody;
  published: TemplateBody | null;
  published_at: string | null;
}

interface TemplateBody {
  subject: string;
  mjml: string;
  html: string;
  text: string;
  preheader: string;
  variables_schema: VariableSpec[];
}

interface VariableSpec {
  name: string;
  type?: string;
  required?: boolean;
  example?: unknown;
}

interface MessageData {
  to: string[];
  from: string;
  reply_to: string;
  subject: string;
  text: string;
  html: string;
  template: string | null;
  variables: Record<string, unknown>;
  test: boolean;
  preview: boolean;
  idempotency_key: string | null;
  payload_hash: string;
  status: "captured" | "accepted" | "failed" | "sending";
  provider_id: string | null;
  error: string | null;
  events: { ts: string; type: string; detail?: string }[];
}

function emailDomain(ctx: Ctx): string {
  return (process.env.OUTPOST_EMAIL_DOMAIN || ctx.config.domain || "localhost").trim();
}

function mustService(ctx: Ctx, ref: string): ServiceRec {
  const s = ctx.services.resolve(ref);
  if (!s) throw notFound("app", ref);
  return s;
}

function configRec(ctx: Ctx, appId: string): EmailRec | undefined {
  return ctx.store.all("emails").find((e) => e.app_id === appId && e.kind === "config");
}

function cfgOf(r: EmailRec): EmailConfig {
  return r.data as unknown as EmailConfig;
}

function formatFrom(display: string, addr: string): string {
  return display ? `${display.replace(/["<>]/g, "")} <${addr}>` : addr;
}

function envFor(ctx: Ctx, c: EmailConfig): Record<string, string> {
  const url = `${ctx.config.apiBase}/v1/email/send`;
  return {
    OUTPOST_EMAIL_URL: url,
    OUTPOST_EMAIL_TOKEN: c.token,
    OUTPOST_EMAIL_FROM: c.from,
    AMPLE_EMAIL_URL: url,
    AMPLE_EMAIL_TOKEN: c.token,
    AMPLE_EMAIL_FROM: c.from,
  };
}

function status(ctx: Ctx, svc: ServiceRec) {
  const rec = configRec(ctx, svc.id);
  const c = rec ? cfgOf(rec) : null;
  const hasKey = !!ctx.config.resendApiKey;
  const hasDomain = !!process.env.OUTPOST_EMAIL_DOMAIN;
  let blocked_by: string | null = null;
  let next_action: string | null = null;
  if (!c || !c.enabled) {
    blocked_by = "not_enabled";
    next_action = "Call email_enable with the app and a sender prefix (e.g. hello).";
  } else if (!hasKey) {
    blocked_by = "resend_api_key_missing";
    next_action = "Set RESEND_API_KEY in the Outpost daemon's environment and restart it. Until then every send is captured as a test.";
  } else if (!hasDomain) {
    blocked_by = "email_domain_missing";
    next_action = "Verify a sending domain in Resend and set OUTPOST_EMAIL_DOMAIN to it in the daemon's environment, then email_enable again so the sender uses it.";
  }
  const bound = !!c?.enabled && svc.env?.OUTPOST_EMAIL_TOKEN === c.token;
  const live = bound && !!svc.started_at && !!rec && svc.started_at >= rec.updated_at;
  return {
    app: { id: svc.id, name: svc.name },
    enabled: !!c?.enabled,
    can_send: !!c?.enabled && hasKey && hasDomain,
    blocked_by,
    next_action,
    sender: c ? { address: `${c.sender}@${c.domain}`, from: c.from, display_name: c.display_name, reply_to: c.reply_to || null } : null,
    credential: { in_service_env: bound, running_process_has_it: live, ...(bound && !live ? { restart_needed: "Restart or redeploy the app (service_restart, or deploy with force) so its process gets the email env." } : {}) },
    provider: hasKey ? "resend" : "capture",
  };
}

// ---------------------------------------------------------------- rendering

function lookup(vars: Record<string, unknown>, path: string): unknown {
  let cur: unknown = vars;
  for (const p of path.split(".")) {
    if (cur && typeof cur === "object" && p in (cur as object)) cur = (cur as Record<string, unknown>)[p];
    else return undefined;
  }
  return cur;
}

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** {{{var}}} raw, {{var}} escaped when html is true; dotted paths; missing → empty. */
export function renderVars(tpl: string, vars: Record<string, unknown>, html: boolean): string {
  return tpl
    .replace(/\{\{\{\s*([\w.-]+)\s*\}\}\}/g, (_m, k: string) => String(lookup(vars, k) ?? ""))
    .replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, k: string) => {
      const v = String(lookup(vars, k) ?? "");
      return html ? escHtml(v) : v;
    });
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|mj-style|mj-head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h\d|li|tr|mj-text|mj-section)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function templateRec(ctx: Ctx, appId: string, slug: string): EmailRec | undefined {
  return ctx.store.all("emails").find((e) => e.app_id === appId && e.kind === "template" && (e.data as { slug?: string }).slug === slug);
}

function parseVariables(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null || v === "") return {};
  if (typeof v === "string") {
    try {
      const o = JSON.parse(v);
      if (o && typeof o === "object" && !Array.isArray(o)) return o as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw needsInput("invalid_variables", "variables must be a JSON object.");
  }
  if (typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  throw needsInput("invalid_variables", "variables must be a JSON object.");
}

// ---------------------------------------------------------------- send

export const sendInput = z.object({
  to: z.array(ADDR).min(1).max(50).describe("Recipient addresses"),
  from: z.string().optional().describe("Defaults to the configured sender"),
  reply_to: z.string().optional(),
  subject: z.string().optional().describe("Required without template"),
  text: z.string().optional().describe("Plain-text body; text or html is required without template"),
  html: z.string().optional().describe("Rendered email HTML"),
  template: z.string().optional().describe("Template slug (published version unless draft)"),
  variables: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe("JSON object of template variables"),
  draft: z.boolean().default(false).describe("Render the unpublished draft (preview or test only)"),
  test: z.boolean().default(false).describe("Capture without delivering"),
  idempotency_key: z.string().max(256).optional().describe("Stable unique ID for this logical email; a repeat returns the first result"),
});
type SendArgs = z.infer<typeof sendInput>;

function messageView(r: EmailRec, withBody: boolean) {
  const d = r.data as unknown as MessageData;
  return {
    id: r.id,
    app_id: r.app_id,
    status: d.status,
    test: d.test,
    preview: d.preview,
    to: d.to,
    from: d.from,
    reply_to: d.reply_to || null,
    subject: d.subject,
    template: d.template,
    idempotency_key: d.idempotency_key,
    provider_id: d.provider_id,
    error: d.error,
    events: d.events,
    created_at: r.created_at,
    ...(withBody ? { text: d.text, html: d.html } : {}),
  };
}

/** Shared by email_send, email_preview and the HTTP API. */
export async function sendEmail(ctx: Ctx, svc: ServiceRec, a: SendArgs, mode: "send" | "preview"): Promise<Record<string, unknown>> {
  const rec = configRec(ctx, svc.id);
  const cfg = rec ? cfgOf(rec) : null;
  if (mode === "send" && (!cfg || !cfg.enabled)) throw needsInput("email_not_enabled", `Email isn't enabled for ${svc.name}. Call email_enable first.`);
  if (a.draft && mode === "send" && !a.test) throw needsInput("draft_needs_test", "draft renders unpublished changes; use it with email_preview or test: true.");

  // Render
  const vars = parseVariables(a.variables);
  let subject = a.subject ?? "";
  let text = a.text ?? "";
  let html = a.html ?? "";
  if (a.template) {
    const t = templateRec(ctx, svc.id, a.template);
    if (!t) throw needsInput("template_not_found", `No template "${a.template}" for ${svc.name}. List them with email_template action list.`);
    const td = t.data as unknown as TemplateData;
    const body = a.draft ? td.draft : td.published;
    if (!body) throw needsInput("template_unpublished", `Template "${a.template}" has no published version. Publish it (email_template action publish) or preview with draft: true.`);
    const missing = body.variables_schema.filter((v) => v.required && lookup(vars, v.name) === undefined).map((v) => v.name);
    if (missing.length) throw needsInput("missing_variables", `Template "${a.template}" needs: ${missing.join(", ")}.`, { missing });
    subject = a.subject ?? renderVars(body.subject, vars, false);
    html = a.html ?? renderVars(body.html || body.mjml, vars, true);
    text = a.text ?? (body.text ? renderVars(body.text, vars, false) : htmlToText(html));
  } else {
    if (!subject) throw needsInput("subject_required", "subject is required without template.");
    if (!text && !html) throw needsInput("body_required", "text or html is required without template.");
    if (!text) text = htmlToText(html);
  }

  const from = a.from ?? cfg?.from ?? formatFrom("", `hello@${emailDomain(ctx)}`);
  const reply_to = a.reply_to ?? cfg?.reply_to ?? "";
  const preview = mode === "preview";
  const deliver = !preview && !a.test && !!ctx.config.resendApiKey;
  const payload_hash = createHash("sha256").update(JSON.stringify({ to: a.to, from, reply_to, subject, text, html, test: a.test, preview })).digest("hex");

  // Idempotency per app + key
  if (a.idempotency_key) {
    const prior = ctx.store.all("emails").find((e) => e.kind === "message" && e.app_id === svc.id && (e.data as unknown as MessageData).idempotency_key === a.idempotency_key);
    if (prior) {
      const pd = prior.data as unknown as MessageData;
      if (pd.payload_hash !== payload_hash) {
        throw new OutpostError("needs_input", "idempotency_conflict", `idempotency_key "${a.idempotency_key}" was used for a different message (${prior.id}). Inspect it with email_get; use a new key only for a new logical email.`, { id: prior.id });
      }
      return { replayed: true, ...resultOf(prior) };
    }
  }

  if (deliver && !process.env.OUTPOST_EMAIL_DOMAIN) {
    throw needsInput("email_domain_missing", "Real sends need OUTPOST_EMAIL_DOMAIN (a domain verified in Resend) in the daemon's environment. Send with test: true meanwhile.");
  }

  const now = ctx.now();
  const data: MessageData = {
    to: a.to, from, reply_to, subject, text, html,
    template: a.template ?? null, variables: vars, test: a.test || !deliver, preview,
    idempotency_key: a.idempotency_key ?? null, payload_hash,
    status: deliver ? "sending" : "captured", provider_id: null, error: null,
    events: [{ ts: now, type: deliver ? "submitted" : "captured", ...(!deliver && !preview && !a.test ? { detail: "No RESEND_API_KEY on this daemon: captured, not delivered." } : {}) }],
  };
  const msg: EmailRec = { id: newId("eml"), app_id: svc.id, kind: "message", data: data as unknown as Record<string, unknown>, created_at: now, updated_at: now };
  ctx.store.put("emails", msg);

  if (deliver) {
    try {
      const res = await fetch(RESEND_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.config.resendApiKey}`, "Content-Type": "application/json", ...(a.idempotency_key ? { "Idempotency-Key": `${svc.id}:${a.idempotency_key}`.slice(0, 256) } : {}) },
        body: JSON.stringify({ from, to: a.to, subject, html: html || undefined, text: text || undefined, ...(reply_to ? { reply_to } : {}) }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
      if (res.ok && body.id) {
        data.status = "accepted";
        data.provider_id = body.id;
        data.events.push({ ts: ctx.now(), type: "accepted" });
      } else {
        data.status = "failed";
        data.error = `Resend answered ${res.status}: ${body.message ?? body.name ?? "unknown error"}`;
        data.events.push({ ts: ctx.now(), type: "rejected", detail: data.error });
      }
    } catch (e) {
      // Unknown outcome: keep "sending" so the caller inspects rather than retrying with a new key.
      data.error = `Outcome unknown: ${(e as Error).message}`;
      data.events.push({ ts: ctx.now(), type: "unknown", detail: data.error });
    }
    ctx.store.patch("emails", msg.id, { data: data as unknown as Record<string, unknown> });
  }
  const fin = ctx.store.get("emails", msg.id)!;
  return resultOf(fin);
}

function resultOf(r: EmailRec): Record<string, unknown> {
  const d = r.data as unknown as MessageData;
  const base: Record<string, unknown> = { id: r.id, email_status: d.status, delivered: d.status === "accepted", test: d.test, to: d.to, subject: d.subject };
  if (d.preview) return { ...base, preview_html: d.html, preview_text: d.text, note: "Outpost returns the rendered preview inline instead of a 15-minute link." };
  if (d.error) base.error_detail = d.error;
  if (d.status === "captured") base.note = "Captured, not delivered. Read it with email_get.";
  return base;
}

// ---------------------------------------------------------------- tools

const def = <S extends z.ZodObject>(t: ToolDef<S>): ToolDef => t as unknown as ToolDef;
const appArg = { app: z.string().min(1).describe("App name or deployment ID") };

export const tools: ToolDef[] = [
  def({
    name: "email_enable",
    description:
      "Enable email for an app and return its status. No email is sent. Puts OUTPOST_EMAIL_URL/TOKEN/FROM (and AMPLE_EMAIL_*) in the app's env: restart or redeploy it afterwards. If can_send is false, tell the person next_action.",
    input: z.object({
      ...appArg,
      sender: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i).default("hello").describe("Address prefix, e.g. hello or receipts"),
      display_name: z.string().max(100).optional(),
      reply_to: z.string().optional().describe("Replies go here; empty clears it"),
    }),
    async run(a, ctx) {
      const svc = mustService(ctx, a.app);
      const existing = configRec(ctx, svc.id);
      const prev = existing ? cfgOf(existing) : null;
      const domain = emailDomain(ctx);
      const display_name = a.display_name ?? prev?.display_name ?? svc.title ?? "";
      const cfg: EmailConfig = {
        enabled: true,
        sender: a.sender.toLowerCase(),
        display_name,
        reply_to: a.reply_to ?? prev?.reply_to ?? "",
        domain,
        from: formatFrom(display_name, `${a.sender.toLowerCase()}@${domain}`),
        token: prev?.enabled && prev.token ? prev.token : `oe_${newSecret(24)}`,
      };
      const now = ctx.now();
      if (existing) ctx.store.patch("emails", existing.id, { data: cfg as unknown as Record<string, unknown> });
      else ctx.store.put("emails", { id: newId("eml"), app_id: svc.id, kind: "config", data: cfg as unknown as Record<string, unknown>, created_at: now, updated_at: now });
      const fresh = ctx.store.get("services", svc.id) ?? svc;
      ctx.store.patch("services", svc.id, { env: { ...fresh.env, ...envFor(ctx, cfg) } });
      return { ...status(ctx, ctx.store.get("services", svc.id) ?? svc), next_step: "Restart or redeploy the app (service_restart, or deploy with force) so it gets OUTPOST_EMAIL_* / AMPLE_EMAIL_*." };
    },
  }),
  def({
    name: "email_disable",
    description: "Disable new sends and revoke the app's email credential immediately",
    input: z.object(appArg),
    async run(a, ctx) {
      const svc = mustService(ctx, a.app);
      const rec = configRec(ctx, svc.id);
      if (rec) ctx.store.patch("emails", rec.id, { data: { ...rec.data, enabled: false, token: "" } });
      const env = { ...(ctx.store.get("services", svc.id)?.env ?? svc.env) };
      for (const k of ENV_KEYS) delete env[k];
      ctx.store.patch("services", svc.id, { env });
      return { disabled: true, ...status(ctx, ctx.store.get("services", svc.id) ?? svc) };
    },
  }),
  def({
    name: "email_status",
    description: "Whether the app can send now (can_send, blocked_by, next_action) and whether its process has the credential",
    input: z.object(appArg),
    untracked: true,
    async run(a, ctx) {
      return status(ctx, mustService(ctx, a.app));
    },
  }),
  def({
    name: "email_send",
    description: "Send email only when asked; use email_preview or test otherwise. Raw content or a published template. Without RESEND_API_KEY every send is captured, not delivered",
    input: sendInput.extend(appArg),
    async run(a, ctx) {
      const { app, ...rest } = a;
      return sendEmail(ctx, mustService(ctx, app), rest, "send");
    },
  }),
  def({
    name: "email_preview",
    description: "Render an email (raw or template, draft allowed) and capture it; returns preview_html inline. Sends nothing",
    input: sendInput.extend({ ...appArg, to: z.array(ADDR).max(50).default(["preview@example.com"]) }),
    async run(a, ctx) {
      const { app, ...rest } = a;
      return sendEmail(ctx, mustService(ctx, app), { ...rest, to: rest.to.length ? rest.to : ["preview@example.com"] }, "preview");
    },
  }),
  def({
    name: "email_get",
    description: "Inspect one email's status and events; bodies only for captured tests and previews",
    input: z.object({ id: z.string().min(1) }),
    untracked: true,
    async run(a, ctx) {
      const r = ctx.store.get("emails", a.id);
      if (!r || r.kind !== "message") throw notFound("email", a.id);
      const d = r.data as unknown as MessageData;
      return { email: messageView(r, d.test || d.preview) };
    },
  }),
  def({
    name: "email_list",
    description: "List the app's recent captured tests, previews and delivery outcomes (newest first)",
    input: z.object({ ...appArg, limit: z.number().int().min(1).max(200).default(50) }),
    untracked: true,
    async run(a, ctx) {
      const svc = mustService(ctx, a.app);
      const msgs = ctx.store.all("emails").filter((e) => e.kind === "message" && e.app_id === svc.id).sort((x, y) => y.created_at.localeCompare(x.created_at));
      return { emails: msgs.slice(0, a.limit).map((m) => messageView(m, false)) };
    },
  }),
  def({
    name: "email_template",
    description:
      "Manage an app's email templates: list, get, save (draft; publish: true publishes too), publish, delete. Variables use {{name}} (HTML-escaped) or {{{name}}} (raw). MJML is stored and used verbatim as HTML (Outpost has no MJML compiler): write plain HTML in mjml or html for best results",
    input: z.object({
      ...appArg,
      action: z.enum(["list", "get", "save", "publish", "delete"]),
      slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional().describe("Required except list"),
      name: z.string().optional(),
      subject: z.string().optional(),
      mjml: z.string().optional(),
      html: z.string().optional().describe("Outpost extra: HTML body used instead of mjml"),
      text: z.string().optional(),
      preheader: z.string().optional(),
      variables_schema: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).optional().describe("JSON array of {name,type,required,example}"),
      publish: z.boolean().default(false).describe("Publish on save"),
    }),
    async run(a, ctx) {
      const svc = mustService(ctx, a.app);
      const view = (r: EmailRec) => {
        const d = r.data as unknown as TemplateData;
        return { id: r.id, slug: d.slug, name: d.name, draft: d.draft, published: d.published, published_at: d.published_at, has_unpublished_changes: JSON.stringify(d.draft) !== JSON.stringify(d.published), edit_url: null, updated_at: r.updated_at };
      };
      if (a.action === "list") {
        return { templates: ctx.store.all("emails").filter((e) => e.kind === "template" && e.app_id === svc.id).map(view) };
      }
      if (!a.slug) throw needsInput("slug_required", `slug is required for ${a.action}.`);
      const rec = templateRec(ctx, svc.id, a.slug);
      if (a.action === "get") {
        if (!rec) throw notFound("template", a.slug);
        return { template: view(rec) };
      }
      if (a.action === "delete") {
        if (!rec) throw notFound("template", a.slug);
        ctx.store.delete("emails", rec.id);
        return { deleted: true, slug: a.slug };
      }
      if (a.action === "publish") {
        if (!rec) throw notFound("template", a.slug);
        const d = rec.data as unknown as TemplateData;
        const next = ctx.store.patch("emails", rec.id, { data: { ...d, published: d.draft, published_at: ctx.now() } as unknown as Record<string, unknown> });
        return { template: view(next) };
      }
      // save
      let schema: VariableSpec[] | undefined;
      if (a.variables_schema !== undefined) {
        const raw = typeof a.variables_schema === "string" ? (() => { try { return JSON.parse(a.variables_schema as string); } catch { return null; } })() : a.variables_schema;
        if (!Array.isArray(raw) || raw.some((v) => !v || typeof v !== "object" || typeof (v as VariableSpec).name !== "string")) {
          throw needsInput("invalid_variables_schema", "variables_schema must be a JSON array of {name, type, required, example}.");
        }
        schema = raw as VariableSpec[];
      }
      const prev = rec ? (rec.data as unknown as TemplateData) : null;
      const pd = prev?.draft;
      const draft: TemplateBody = {
        subject: a.subject ?? pd?.subject ?? "",
        mjml: a.mjml ?? pd?.mjml ?? "",
        html: a.html ?? pd?.html ?? "",
        text: a.text ?? pd?.text ?? "",
        preheader: a.preheader ?? pd?.preheader ?? "",
        variables_schema: schema ?? pd?.variables_schema ?? [],
      };
      if (!draft.subject) throw needsInput("subject_required", "A template needs a subject.");
      if (!draft.mjml && !draft.html && !draft.text) throw needsInput("body_required", "A template needs mjml, html or text.");
      const now = ctx.now();
      const data: TemplateData = {
        slug: a.slug,
        name: a.name ?? prev?.name ?? a.slug,
        draft,
        published: a.publish ? draft : (prev?.published ?? null),
        published_at: a.publish ? now : (prev?.published_at ?? null),
      };
      let out: EmailRec;
      if (rec) out = ctx.store.patch("emails", rec.id, { data: data as unknown as Record<string, unknown> });
      else out = ctx.store.put("emails", { id: newId("eml"), app_id: svc.id, kind: "template", data: data as unknown as Record<string, unknown>, created_at: now, updated_at: now });
      return { template: view(out), note: "MJML is not compiled; the stored markup is sent as the HTML body." };
    },
  }),
];

// ---------------------------------------------------------------- HTTP API

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** POST /v1/email/send with Authorization: Bearer <app email token>. Body: email_send's arguments without app. */
export async function handleEmailApi(ctx: Ctx, req: Request): Promise<Response> {
  if (req.method !== "POST") return json(405, { status: "failed", error: { code: "method_not_allowed", message: "POST only." } });
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  const token = m?.[1];
  const cfgRec = token ? ctx.store.all("emails").find((e) => e.kind === "config" && cfgOf(e).enabled && cfgOf(e).token === token) : undefined;
  if (!cfgRec) return json(401, { status: "failed", error: { code: "unauthorized", message: "Missing or revoked email token." } });
  const svc = ctx.store.get("services", cfgRec.app_id);
  if (!svc) return json(404, { status: "failed", error: { code: "not_found", message: "The app for this token no longer exists." } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { status: "needs_input", error: { code: "invalid_json", message: "Body must be JSON." } });
  }
  const parsed = sendInput.safeParse(body);
  if (!parsed.success) return json(400, { status: "needs_input", error: { code: "invalid_arguments", message: z.prettifyError(parsed.error) } });
  try {
    const out = await sendEmail(ctx, svc, parsed.data, "send");
    const st = (out as { email_status?: string }).email_status;
    return json(200, { status: st === "failed" ? "failed" : "ok", ...out });
  } catch (e) {
    const env = toEnvelope(e);
    const code = env.error?.code === "idempotency_conflict" ? 409 : env.status === "needs_input" ? 400 : 500;
    return json(code, env);
  }
}

