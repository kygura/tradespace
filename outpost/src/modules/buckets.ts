import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import { paths } from "../core/config.ts";
import type { Ctx, ToolDef } from "../core/context.ts";
import { NAME_RE, newId, newSecret } from "../core/ids.ts";
import { fail, needsInput, notFound } from "../core/result.ts";
import type { BucketRec } from "../core/types.ts";

/**
 * Buckets: a directory per bucket (<home>/buckets/<id>) holding objects at their key paths, with metadata sidecars
 * (content type, etag) at <dir>/.meta/<key>.meta.json. Exposed as tools and as a path-style S3 subset under
 * /s3/<bucket>/<key>: GET/PUT/HEAD/DELETE object (PUT with x-amz-copy-source copies within a bucket), HEAD bucket,
 * GET bucket (ListObjectsV2 with prefix, delimiter, max-keys, continuation-token, start-after). Auth: AWS SigV4
 * (Authorization header or presigned query). Payloads: UNSIGNED-PAYLOAD, a hex sha256 (verified), and aws-chunked
 * STREAMING-* bodies (decoded; per-chunk signatures are not verified). Not implemented: multipart uploads (501),
 * DeleteObjects (POST ?delete), ListBuckets, versioning, ACLs.
 */

const META_DIR = ".meta";
const MAX_SOURCE_BYTES = 95 * 1024 * 1024;
const S3_REGION = "outpost";

// ---------------------------------------------------------------- helpers

function bucketsDir(ctx: Ctx): string {
  return paths(ctx.config).buckets;
}

export function findBucket(ctx: Ctx, ref: string): BucketRec | undefined {
  return ctx.store.find("buckets", ref);
}

function mustBucket(ctx: Ctx, ref: string): BucketRec {
  const b = findBucket(ctx, ref);
  if (!b) throw notFound("bucket", ref);
  return b;
}

/** Validate an object key and return its path segments. Refuses traversal, empty segments and the meta dir. */
export function safeKey(key: string): string[] {
  if (typeof key !== "string" || key.length === 0) throw needsInput("invalid_key", "Object key is empty.");
  if (Buffer.byteLength(key) > 1024) throw needsInput("invalid_key", "Object key is longer than 1024 bytes.");
  if (key.includes("\0") || key.includes("\\")) throw needsInput("invalid_key", "Object key has a NUL byte or backslash.");
  if (key.startsWith("/")) throw needsInput("invalid_key", "Object key must not start with /.");
  const segs = key.split("/");
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") throw needsInput("invalid_key", `Object key "${key}" has an empty, "." or ".." segment.`);
  }
  if (segs[0] === META_DIR) throw needsInput("invalid_key", `Object keys under ${META_DIR}/ are reserved.`);
  return segs;
}

function objectPath(b: BucketRec, key: string): string {
  return join(b.dir, ...safeKey(key));
}

function metaPath(b: BucketRec, key: string): string {
  const segs = safeKey(key);
  return join(b.dir, META_DIR, ...segs.slice(0, -1), `${segs[segs.length - 1]}.meta.json`);
}

interface ObjMeta {
  content_type: string;
  etag: string;
  size: number;
  last_modified: string;
}

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json",
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8",
  xml: "application/xml", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", ico: "image/x-icon", pdf: "application/pdf", zip: "application/zip",
  gz: "application/gzip", tar: "application/x-tar", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg",
  wav: "audio/wav", wasm: "application/wasm", woff: "font/woff", woff2: "font/woff2",
};

export function guessType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return MIME[ext] ?? "application/octet-stream";
}

function readMeta(b: BucketRec, key: string): ObjMeta | null {
  const p = objectPath(b, key);
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  const st = statSync(p);
  let m: Partial<ObjMeta> = {};
  try {
    m = JSON.parse(readFileSync(metaPath(b, key), "utf8"));
  } catch {
    /* no sidecar: derive */
  }
  return {
    content_type: m.content_type || guessType(key),
    etag: m.etag && m.size === st.size ? m.etag : createHash("md5").update(readFileSync(p)).digest("hex"),
    size: st.size,
    last_modified: st.mtime.toISOString(),
  };
}

/** Bytes stored in a bucket (objects only, not sidecars). */
export function bucketUsage(b: BucketRec): { bytes: number; objects: number } {
  let bytes = 0;
  let objects = 0;
  const walk = (d: string, top: boolean) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (top && e.name === META_DIR) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, false);
      else if (e.isFile()) {
        bytes += statSync(p).size;
        objects++;
      }
    }
  };
  walk(b.dir, true);
  return { bytes, objects };
}

function quotaBytes(b: BucketRec): number {
  return b.quota_mb * 1024 * 1024;
}

/** Throw if writing `incoming` bytes (replacing `replacing` bytes) would exceed the quota. */
function checkQuota(b: BucketRec, incoming: number, replacing: number): void {
  const used = bucketUsage(b).bytes;
  if (used - replacing + incoming > quotaBytes(b)) {
    throw fail("quota_exceeded", `Bucket ${b.name} holds ${used} bytes; writing ${incoming} more would pass its ${b.quota_mb} MB quota. Delete objects or recreate it with a larger quota_mb.`, {
      used_bytes: used,
      quota_bytes: quotaBytes(b),
    });
  }
}

/** Write one object and its sidecar. Enforces quota. */
export function writeObject(b: BucketRec, key: string, data: Uint8Array, contentType?: string): ObjMeta {
  const p = objectPath(b, key);
  if (existsSync(p) && statSync(p).isDirectory()) throw needsInput("invalid_key", `"${key}" is a prefix of other objects; pick another key.`);
  const prior = existsSync(p) ? statSync(p).size : 0;
  checkQuota(b, data.byteLength, prior);
  // A parent segment that is already an object would make mkdir fail; say so plainly.
  const segs = safeKey(key);
  for (let i = 1; i < segs.length; i++) {
    const q = join(b.dir, ...segs.slice(0, i));
    if (existsSync(q) && statSync(q).isFile()) throw needsInput("invalid_key", `"${segs.slice(0, i).join("/")}" is an object, so "${key}" can't be stored under it.`);
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
  const meta: ObjMeta = {
    content_type: contentType || guessType(key),
    etag: createHash("md5").update(data).digest("hex"),
    size: data.byteLength,
    last_modified: new Date().toISOString(),
  };
  const mp = metaPath(b, key);
  mkdirSync(dirname(mp), { recursive: true });
  writeFileSync(mp, JSON.stringify(meta));
  return meta;
}

function deleteObject(b: BucketRec, key: string): boolean {
  const p = objectPath(b, key);
  if (!existsSync(p) || !statSync(p).isFile()) return false;
  unlinkSync(p);
  try {
    unlinkSync(metaPath(b, key));
  } catch {
    /* no sidecar */
  }
  // Prune now-empty parent dirs (both trees) so prefixes disappear with their last object.
  for (const root of [b.dir, join(b.dir, META_DIR)]) {
    let d = dirname(root === b.dir ? p : metaPath(b, key));
    while (d.startsWith(root + sep) && d !== root) {
      try {
        if (readdirSync(d).length) break;
        rmSync(d, { recursive: false, force: true });
      } catch {
        break;
      }
      d = dirname(d);
    }
  }
  return true;
}

/** Every object key in a bucket, sorted (byte order like S3). */
export function listKeys(b: BucketRec, prefix = ""): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string[]) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (rel.length === 0 && e.name === META_DIR) continue;
      const next = [...rel, e.name];
      if (e.isDirectory()) walk(join(d, e.name), next);
      else if (e.isFile()) out.push(next.join("/"));
    }
  };
  walk(b.dir, []);
  return out.filter((k) => k.startsWith(prefix)).sort((a, z2) => (a < z2 ? -1 : a > z2 ? 1 : 0));
}

function view(ctx: Ctx, b: BucketRec) {
  const u = bucketUsage(b);
  return {
    id: b.id,
    name: b.name,
    region: b.region,
    quota_mb: b.quota_mb,
    usage_bytes: u.bytes,
    objects: u.objects,
    over_quota: u.bytes > quotaBytes(b),
    public: b.public,
    public_url: b.public ? publicUrl(ctx, b) : null,
    endpoint: `${ctx.config.apiBase}/s3`,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

function publicUrl(ctx: Ctx, b: BucketRec): string {
  return `${ctx.config.publicBase}/b/${b.name}/`;
}

function credentials(ctx: Ctx, b: BucketRec) {
  const endpoint = `${ctx.config.apiBase}/s3`;
  return {
    endpoint,
    bucket: b.name,
    access_key_id: b.access_key,
    secret_access_key: b.secret_key,
    region: S3_REGION,
    path_style: true,
    env: {
      AWS_ACCESS_KEY_ID: b.access_key,
      AWS_SECRET_ACCESS_KEY: b.secret_key,
      AWS_REGION: S3_REGION,
      AWS_ENDPOINT_URL_S3: endpoint,
      S3_BUCKET: b.name,
      S3_FORCE_PATH_STYLE: "true",
    },
  };
}

async function download(url: string): Promise<{ data: Uint8Array; contentType: string | null }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw needsInput("invalid_source_url", `source_url "${url}" is not a URL.`);
  }
  if (u.protocol !== "https:") throw needsInput("invalid_source_url", "source_url must be a public https URL.");
  const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!res.ok || !res.body) throw fail("download_failed", `GET ${url} answered ${res.status}.`);
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > MAX_SOURCE_BYTES) throw needsInput("too_large", `source_url is ${len} bytes; the limit is 95 MiB. Use upload_create for bigger files.`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += c.byteLength;
    if (total > MAX_SOURCE_BYTES) throw needsInput("too_large", "source_url is over 95 MiB. Use upload_create for bigger files.");
    chunks.push(c);
  }
  return { data: Buffer.concat(chunks), contentType: res.headers.get("content-type") };
}

const def = <S extends z.ZodObject>(t: ToolDef<S>): ToolDef => t as unknown as ToolDef;
const idArg = { id: z.string().min(1).describe("Bucket ID or name") };

// ---------------------------------------------------------------- tools

export const tools: ToolDef[] = [
  def({
    name: "bucket_create",
    description: "Create an object-storage bucket (returns S3 credentials). Same name again returns the existing bucket.",
    input: z.object({
      name: z.string().regex(NAME_RE).describe("Bucket name (lowercase letters, digits, hyphens)"),
      quota_mb: z.number().int().min(1).max(10_000_000).default(1024).describe("Size quota in MB (defaults to 1024); writes are refused past it"),
      region: z.string().optional().describe("Accepted for Ample compatibility; recorded only (data lives on this host)"),
    }),
    async run(a, ctx) {
      const existing = ctx.store.all("buckets").find((b) => b.name === a.name);
      if (existing) return { created: false, bucket: view(ctx, existing), credentials: credentials(ctx, existing) };
      const id = newId("bkt");
      const now = ctx.now();
      const dir = join(bucketsDir(ctx), id);
      mkdirSync(join(dir, META_DIR), { recursive: true });
      const rec: BucketRec = {
        id,
        name: a.name,
        dir,
        quota_mb: a.quota_mb,
        public: false,
        access_key: `OPK${newSecret(12).replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 17).padEnd(17, "X")}`,
        secret_key: newSecret(30),
        region: a.region || S3_REGION,
        created_at: now,
        updated_at: now,
      };
      ctx.store.put("buckets", rec);
      return { created: true, bucket: view(ctx, rec), credentials: credentials(ctx, rec) };
    },
  }),
  def({
    name: "bucket_get",
    description: "Get bucket details (including live usage and over_quota)",
    input: z.object(idArg),
    untracked: true,
    async run(a, ctx) {
      return { bucket: view(ctx, mustBucket(ctx, a.id)) };
    },
  }),
  def({
    name: "bucket_list",
    description: "List buckets",
    input: z.object({}),
    untracked: true,
    async run(_a, ctx) {
      return { buckets: ctx.store.all("buckets").map((b) => view(ctx, b)), endpoint: `${ctx.config.apiBase}/s3` };
    },
  }),
  def({
    name: "bucket_delete",
    description: "Delete a bucket and all objects in it",
    destructive: true,
    input: z.object({ ...idArg, yes: z.boolean().default(false).describe("Confirm deleting the bucket and its objects") }),
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      if (!a.yes) {
        const u = bucketUsage(b);
        throw needsInput("confirmation_required", `Deleting bucket ${b.name} removes ${u.objects} objects (${u.bytes} bytes). Call again with yes: true.`, { objects: u.objects, bytes: u.bytes });
      }
      rmSync(b.dir, { recursive: true, force: true });
      ctx.store.delete("buckets", b.id);
      return { deleted: true, id: b.id, name: b.name };
    },
  }),
  def({
    name: "bucket_credentials",
    description: "Show the bucket's S3 credentials and endpoint (path-style)",
    input: z.object(idArg),
    untracked: true,
    async run(a, ctx) {
      return credentials(ctx, mustBucket(ctx, a.id));
    },
  }),
  def({
    name: "bucket_publish",
    description: "Serve the bucket's objects publicly (the response has public_url)",
    input: z.object(idArg),
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      const rec = b.public ? b : ctx.store.patch("buckets", b.id, { public: true });
      return { public_url: publicUrl(ctx, rec), bucket: view(ctx, rec) };
    },
  }),
  def({
    name: "bucket_unpublish",
    description: "Stop serving the bucket publicly",
    input: z.object(idArg),
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      const rec = b.public ? ctx.store.patch("buckets", b.id, { public: false }) : b;
      return { bucket: view(ctx, rec) };
    },
  }),
  def({
    name: "bucket_put",
    description: "Write one object: text, base64 data or a public https URL Outpost downloads (up to 95 MiB)",
    input: z.object({
      ...idArg,
      key: z.string().min(1).describe("Object key, for example videos/launch.mp4"),
      text: z.string().optional().describe("The object's content as text"),
      data_base64: z.string().optional().describe("The object's content, base64-encoded"),
      source_url: z.string().optional().describe("A public https URL to download the object from (up to 95 MiB)"),
      content_type: z.string().optional().describe("Content-Type to store (guessed from the key's extension otherwise)"),
    }),
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      safeKey(a.key);
      const given = [a.text !== undefined, a.data_base64 !== undefined, a.source_url !== undefined].filter(Boolean).length;
      if (given !== 1) throw needsInput("one_source", "Give exactly one of text, data_base64 or source_url.");
      let data: Uint8Array;
      let ct = a.content_type;
      if (a.text !== undefined) data = Buffer.from(a.text, "utf8");
      else if (a.data_base64 !== undefined) data = Buffer.from(a.data_base64, "base64");
      else {
        const d = await download(a.source_url!);
        data = d.data;
        ct = ct || d.contentType || undefined;
      }
      const meta = writeObject(b, a.key, data, ct);
      return {
        bucket: b.name,
        key: a.key,
        size: meta.size,
        etag: meta.etag,
        content_type: meta.content_type,
        url: b.public ? `${publicUrl(ctx, b)}${encodeKey(a.key)}` : null,
      };
    },
  }),
  def({
    name: "bucket_list_objects",
    description: "List objects in a bucket (Outpost extra)",
    input: z.object({ ...idArg, prefix: z.string().default("").describe("Only keys starting with this"), limit: z.number().int().min(1).max(10000).default(1000) }),
    untracked: true,
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      const keys = listKeys(b, a.prefix);
      const objects = keys.slice(0, a.limit).map((k) => {
        const m = readMeta(b, k)!;
        return { key: k, size: m.size, content_type: m.content_type, etag: m.etag, last_modified: m.last_modified };
      });
      return { bucket: b.name, prefix: a.prefix, objects, truncated: keys.length > a.limit };
    },
  }),
  def({
    name: "bucket_get_object",
    description: "Read one object: text for text types, base64 otherwise (Outpost extra; up to 10 MiB)",
    input: z.object({ ...idArg, key: z.string().min(1) }),
    untracked: true,
    async run(a, ctx) {
      const b = mustBucket(ctx, a.id);
      const m = readMeta(b, a.key);
      if (!m) throw needsInput("not_found", `No object "${a.key}" in bucket ${b.name}.`);
      if (m.size > 10 * 1024 * 1024) throw needsInput("too_large", `Object is ${m.size} bytes; read it over S3 instead.`);
      const buf = readFileSync(objectPath(b, a.key));
      const isText = /^text\/|json|xml|javascript|svg/.test(m.content_type) && isUtf8(buf);
      return {
        key: a.key,
        size: m.size,
        content_type: m.content_type,
        etag: m.etag,
        ...(isText ? { text: buf.toString("utf8") } : { data_base64: buf.toString("base64") }),
      };
    },
  }),
];

function isUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- SigV4

/** RFC 3986 encoding as SigV4 wants it (unreserved kept; '/' kept only when encodeSlash is false). */
export function awsEncode(s: string, encodeSlash = true): string {
  let out = "";
  for (const ch of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(ch);
    if (/[A-Za-z0-9\-._~]/.test(c) || (c === "/" && !encodeSlash)) out += c;
    else out += `%${ch.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function encodeKey(key: string): string {
  return awsEncode(key, false);
}

const sha256hex = (d: string | Uint8Array) => createHash("sha256").update(d).digest("hex");
const hmac = (k: string | Uint8Array, d: string) => createHmac("sha256", k).update(d).digest();

export function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request");
}

/** Canonical URI from a raw (encoded) path: decode each segment, re-encode the SigV4 way (S3: no double encoding). */
export function canonicalUri(rawPath: string): string {
  return rawPath
    .split("/")
    .map((seg) => {
      try {
        return awsEncode(decodeURIComponent(seg));
      } catch {
        return awsEncode(seg);
      }
    })
    .join("/");
}

export function canonicalQuery(params: [string, string][]): string {
  return params
    .map(([k, v]) => [awsEncode(k), awsEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

/** Raw query pairs, decoded (URLSearchParams turns '+' into space; S3 clients encode spaces as %20, so that's safe). */
function queryPairs(url: URL): [string, string][] {
  const out: [string, string][] = [];
  const q = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (!q) return out;
  for (const part of q.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? "" : part.slice(i + 1);
    const dec = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, "%20"));
      } catch {
        return s;
      }
    };
    out.push([dec(k), dec(v)]);
  }
  return out;
}

export interface SignInput {
  method: string;
  /** Raw encoded path, e.g. /s3/my-bucket/a%20b.txt */
  path: string;
  query: [string, string][];
  headers: Record<string, string>;
  signedHeaders: string[];
  payloadHash: string;
  amzDate: string;
  scope: string;
  secret: string;
}

/** The SigV4 signature for a request (shared by header auth, presigned auth and the tests). */
export function sigV4(i: SignInput): { signature: string; canonicalRequest: string; stringToSign: string } {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.headers)) lower[k.toLowerCase()] = v;
  const signed = [...i.signedHeaders].map((h) => h.toLowerCase()).sort();
  const canonHeaders = signed.map((h) => `${h}:${(lower[h] ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
  const canonicalRequest = [i.method.toUpperCase(), canonicalUri(i.path), canonicalQuery(i.query), canonHeaders, signed.join(";"), i.payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", i.amzDate, i.scope, sha256hex(canonicalRequest)].join("\n");
  const [date, region, service] = i.scope.split("/");
  const signature = createHmac("sha256", signingKey(i.secret, date ?? "", region ?? "", service ?? "")).update(stringToSign).digest("hex");
  return { signature, canonicalRequest, stringToSign };
}

function parseAmzDate(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) return NaN;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type AuthResult = { ok: true; payloadHash: string; presigned: boolean } | { ok: false; code: string; message: string; status: number };

function authenticate(req: Request, url: URL, b: BucketRec, nowMs: number): AuthResult {
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  if (!headers.host) headers.host = url.host;
  const authz = headers.authorization;
  const q = queryPairs(url);
  const qget = (k: string) => q.find(([n]) => n === k)?.[1];

  if (authz) {
    const m = /^AWS4-HMAC-SHA256\s+Credential=([^,\s]+)\s*,\s*SignedHeaders=([^,\s]+)\s*,\s*Signature=([0-9a-f]{64})\s*$/i.exec(authz.trim());
    if (!m) return { ok: false, code: "AuthorizationHeaderMalformed", message: "Only AWS4-HMAC-SHA256 is supported.", status: 400 };
    const [ak, ...scopeParts] = m[1]!.split("/");
    const scope = scopeParts.join("/");
    if (ak !== b.access_key) return { ok: false, code: "InvalidAccessKeyId", message: "The access key does not belong to this bucket.", status: 403 };
    const amzDate = headers["x-amz-date"] ?? "";
    const t = parseAmzDate(amzDate);
    if (!Number.isFinite(t) || Math.abs(nowMs - t) > 15 * 60_000) return { ok: false, code: "RequestTimeTooSkewed", message: "x-amz-date is missing or more than 15 minutes off.", status: 403 };
    if (!scope.startsWith(amzDate.slice(0, 8)) || !scope.endsWith("/s3/aws4_request")) return { ok: false, code: "AuthorizationHeaderMalformed", message: "Credential scope must be <date>/<region>/s3/aws4_request.", status: 400 };
    const payloadHash = headers["x-amz-content-sha256"] ?? "UNSIGNED-PAYLOAD";
    const signedHeaders = m[2]!.split(";");
    if (!signedHeaders.includes("host")) return { ok: false, code: "AccessDenied", message: "host must be a signed header.", status: 403 };
    const { signature } = sigV4({ method: req.method, path: url.pathname, query: q, headers, signedHeaders, payloadHash, amzDate, scope, secret: b.secret_key });
    if (!safeEq(signature, m[3]!.toLowerCase())) return { ok: false, code: "SignatureDoesNotMatch", message: "The request signature we calculated does not match the signature you provided.", status: 403 };
    return { ok: true, payloadHash, presigned: false };
  }

  const sig = qget("X-Amz-Signature");
  if (sig) {
    if (qget("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") return { ok: false, code: "AuthorizationQueryParametersError", message: "X-Amz-Algorithm must be AWS4-HMAC-SHA256.", status: 400 };
    const cred = qget("X-Amz-Credential") ?? "";
    const [ak, ...scopeParts] = cred.split("/");
    const scope = scopeParts.join("/");
    if (ak !== b.access_key) return { ok: false, code: "InvalidAccessKeyId", message: "The access key does not belong to this bucket.", status: 403 };
    const amzDate = qget("X-Amz-Date") ?? "";
    const t = parseAmzDate(amzDate);
    const expires = Number(qget("X-Amz-Expires") ?? "0");
    if (!Number.isFinite(t) || !(expires > 0) || expires > 7 * 86400) return { ok: false, code: "AuthorizationQueryParametersError", message: "X-Amz-Date or X-Amz-Expires is invalid.", status: 400 };
    if (nowMs > t + expires * 1000) return { ok: false, code: "AccessDenied", message: "Request has expired.", status: 403 };
    if (t - nowMs > 15 * 60_000) return { ok: false, code: "AccessDenied", message: "Request is not valid yet.", status: 403 };
    const signedHeaders = (qget("X-Amz-SignedHeaders") ?? "host").split(";");
    const query = q.filter(([k]) => k !== "X-Amz-Signature");
    const payloadHash = headers["x-amz-content-sha256"] ?? "UNSIGNED-PAYLOAD";
    const { signature } = sigV4({ method: req.method, path: url.pathname, query, headers, signedHeaders, payloadHash, amzDate, scope, secret: b.secret_key });
    if (!safeEq(signature, sig.toLowerCase())) return { ok: false, code: "SignatureDoesNotMatch", message: "The request signature we calculated does not match the signature you provided.", status: 403 };
    return { ok: true, payloadHash, presigned: true };
  }

  return { ok: false, code: "AccessDenied", message: "Missing AWS SigV4 authentication.", status: 403 };
}

/** Decode an aws-chunked body: "<hex>[;chunk-signature=...]\r\n<data>\r\n ... 0\r\n[trailers]\r\n". */
export function decodeAwsChunked(buf: Uint8Array): Uint8Array {
  const b = Buffer.from(buf);
  const parts: Buffer[] = [];
  let i = 0;
  while (i < b.length) {
    const eol = b.indexOf("\r\n", i);
    if (eol < 0) throw new Error("bad chunk header");
    const header = b.subarray(i, eol).toString("latin1");
    const size = parseInt(header.split(";")[0]!, 16);
    if (!Number.isFinite(size)) throw new Error("bad chunk size");
    i = eol + 2;
    if (size === 0) break;
    parts.push(b.subarray(i, i + size));
    i += size + 2;
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- S3 HTTP

const XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";

function xmlEsc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function s3Error(status: number, code: string, message: string, resource = ""): Response {
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${xmlEsc(message)}</Message><Resource>${xmlEsc(resource)}</Resource><RequestId>${newId("exe")}</RequestId></Error>`;
  return new Response(body, { status, headers: { "content-type": "application/xml" } });
}

function objectHeaders(m: ObjMeta): Record<string, string> {
  return {
    "content-type": m.content_type,
    etag: `"${m.etag}"`,
    "last-modified": new Date(m.last_modified).toUTCString(),
    "accept-ranges": "bytes",
  };
}

function parseRange(h: string | null, size: number): [number, number] | null | "invalid" {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return [start, end];
}

/** Path-style S3 subset at /s3/<bucket>/<key>. */
export async function handleS3(ctx: Ctx, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const rest = url.pathname.replace(/^\/s3\/?/, "");
  if (!rest) return s3Error(501, "NotImplemented", "ListBuckets is not supported; use bucket_list.");
  const slash = rest.indexOf("/");
  const bucketName = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
  let key = "";
  try {
    key = slash < 0 ? "" : decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return s3Error(400, "InvalidURI", "Could not decode the object key.");
  }
  const b = ctx.store.all("buckets").find((x) => x.name === bucketName);
  if (!b) return s3Error(404, "NoSuchBucket", "The specified bucket does not exist.", `/${bucketName}`);
  const method = req.method.toUpperCase();
  const params = url.searchParams;

  const anonymousRead = b.public && (method === "GET" || method === "HEAD") && key !== "" && !req.headers.get("authorization") && !params.get("X-Amz-Signature");
  let payloadHash = "UNSIGNED-PAYLOAD";
  if (!anonymousRead) {
    const auth = authenticate(req, url, b, Date.now());
    if (!auth.ok) return s3Error(auth.status, auth.code, auth.message, url.pathname);
    payloadHash = auth.payloadHash;
  }

  if (params.has("uploads") || params.has("uploadId")) {
    return s3Error(501, "NotImplemented", "Multipart uploads are not supported by Outpost; send objects with a single PUT (any size up to the quota).");
  }

  // Bucket-level
  if (key === "") {
    if (method === "HEAD") return new Response(null, { status: 200, headers: { "x-amz-bucket-region": S3_REGION } });
    if (method === "GET") {
      if (params.has("location")) return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<LocationConstraint xmlns="${XMLNS}">${S3_REGION}</LocationConstraint>`, { headers: { "content-type": "application/xml" } });
      return listObjectsV2(b, params);
    }
    if (method === "PUT") return new Response(null, { status: 200 }); // CreateBucket on an existing bucket: no-op
    return s3Error(405, "MethodNotAllowed", `${method} on a bucket is not supported.`);
  }

  try {
    safeKey(key);
  } catch {
    return s3Error(400, "InvalidArgument", "Invalid object key.", key);
  }

  if (method === "GET" || method === "HEAD") {
    const m = readMeta(b, key);
    if (!m) return s3Error(404, "NoSuchKey", "The specified key does not exist.", key);
    const inm = req.headers.get("if-none-match");
    if (inm && inm.replace(/"/g, "") === m.etag) return new Response(null, { status: 304, headers: objectHeaders(m) });
    const range = parseRange(req.headers.get("range"), m.size);
    if (range === "invalid") return s3Error(416, "InvalidRange", "The requested range is not satisfiable.", key);
    const file = Bun.file(objectPath(b, key));
    if (range) {
      const [s, e] = range;
      const h = { ...objectHeaders(m), "content-length": String(e - s + 1), "content-range": `bytes ${s}-${e}/${m.size}` };
      return new Response(method === "HEAD" ? null : file.slice(s, e + 1), { status: 206, headers: h });
    }
    return new Response(method === "HEAD" ? null : file, { status: 200, headers: { ...objectHeaders(m), "content-length": String(m.size) } });
  }

  if (method === "PUT") {
    const copySrc = req.headers.get("x-amz-copy-source");
    if (copySrc) {
      const src = decodeURIComponent(copySrc.split("?")[0]!).replace(/^\//, "");
      const i = src.indexOf("/");
      const srcBucket = src.slice(0, i);
      const srcKey = src.slice(i + 1);
      if (srcBucket !== b.name) return s3Error(403, "AccessDenied", "Copying between buckets is not supported.", key);
      const sm = (() => {
        try {
          return readMeta(b, srcKey);
        } catch {
          return null;
        }
      })();
      if (!sm) return s3Error(404, "NoSuchKey", "The copy source does not exist.", srcKey);
      try {
        const data = readFileSync(objectPath(b, srcKey));
        const directive = req.headers.get("x-amz-metadata-directive");
        const meta = writeObject(b, key, data, directive === "REPLACE" ? req.headers.get("content-type") || undefined : sm.content_type);
        return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<CopyObjectResult xmlns="${XMLNS}"><LastModified>${meta.last_modified}</LastModified><ETag>"${meta.etag}"</ETag></CopyObjectResult>`, { headers: { "content-type": "application/xml" } });
      } catch (e) {
        return putError(e, key);
      }
    }
    let body: Uint8Array = new Uint8Array(await req.arrayBuffer());
    const encoding = req.headers.get("content-encoding") ?? "";
    if (payloadHash.startsWith("STREAMING-") || encoding.split(",").map((s) => s.trim()).includes("aws-chunked")) {
      try {
        body = decodeAwsChunked(body);
      } catch {
        return s3Error(400, "IncompleteBody", "Could not decode the aws-chunked body.", key);
      }
      const decoded = req.headers.get("x-amz-decoded-content-length");
      if (decoded && Number(decoded) !== body.byteLength) return s3Error(400, "IncompleteBody", "Body length does not match x-amz-decoded-content-length.", key);
    } else if (/^[0-9a-f]{64}$/i.test(payloadHash) && sha256hex(body) !== payloadHash.toLowerCase()) {
      return s3Error(400, "XAmzContentSHA256Mismatch", "The provided x-amz-content-sha256 does not match the body.", key);
    }
    const md5 = req.headers.get("content-md5");
    if (md5 && createHash("md5").update(body).digest("base64") !== md5) return s3Error(400, "BadDigest", "Content-MD5 does not match the body.", key);
    try {
      const meta = writeObject(b, key, body, req.headers.get("content-type") || undefined);
      return new Response(null, { status: 200, headers: { etag: `"${meta.etag}"` } });
    } catch (e) {
      return putError(e, key);
    }
  }

  if (method === "DELETE") {
    deleteObject(b, key);
    return new Response(null, { status: 204 });
  }

  return s3Error(405, "MethodNotAllowed", `${method} is not supported on objects.`, key);
}

function putError(e: unknown, key: string): Response {
  const code = (e as { code?: string }).code;
  if (code === "quota_exceeded") return s3Error(403, "QuotaExceeded", (e as Error).message, key);
  if (code === "invalid_key") return s3Error(400, "InvalidArgument", (e as Error).message, key);
  return s3Error(500, "InternalError", (e as Error).message, key);
}

function listObjectsV2(b: BucketRec, params: URLSearchParams): Response {
  const prefix = params.get("prefix") ?? "";
  const delimiter = params.get("delimiter") ?? "";
  const maxKeys = Math.max(0, Math.min(1000, Number(params.get("max-keys") ?? "1000") || 0));
  const token = params.get("continuation-token");
  const startAfter = params.get("start-after") ?? "";
  const v1Marker = params.get("marker");
  let after = startAfter;
  if (token) {
    try {
      after = Buffer.from(token, "base64url").toString("utf8");
    } catch {
      return s3Error(400, "InvalidArgument", "Invalid continuation-token.");
    }
  } else if (v1Marker) after = v1Marker;

  const keys = listKeys(b, prefix).filter((k) => k > after);
  const contents: string[] = [];
  const prefixes = new Set<string>();
  let last = "";
  let truncated = false;
  for (const k of keys) {
    let entry: string | null = null;
    if (delimiter) {
      const i = k.indexOf(delimiter, prefix.length);
      if (i >= 0) {
        const cp = k.slice(0, i + delimiter.length);
        if (prefixes.has(cp)) {
          last = k;
          continue;
        }
        if (contents.length + prefixes.size >= maxKeys) {
          truncated = true;
          break;
        }
        prefixes.add(cp);
        last = k;
        continue;
      }
    }
    if (contents.length + prefixes.size >= maxKeys) {
      truncated = true;
      break;
    }
    const m = readMeta(b, k)!;
    entry = `<Contents><Key>${xmlEsc(k)}</Key><LastModified>${m.last_modified}</LastModified><ETag>&quot;${m.etag}&quot;</ETag><Size>${m.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
    contents.push(entry);
    last = k;
  }
  // A common prefix swallows all its keys: continue after the last one.
  if (truncated && delimiter && last) {
    const i = last.indexOf(delimiter, prefix.length);
    if (i >= 0) last = keys.filter((k) => k.startsWith(last.slice(0, i + delimiter.length))).pop() ?? last;
  }
  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<ListBucketResult xmlns="${XMLNS}">`,
    `<Name>${xmlEsc(b.name)}</Name><Prefix>${xmlEsc(prefix)}</Prefix>`,
    delimiter ? `<Delimiter>${xmlEsc(delimiter)}</Delimiter>` : "",
    `<KeyCount>${contents.length + prefixes.size}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>`,
    token ? `<ContinuationToken>${xmlEsc(token)}</ContinuationToken>` : "",
    startAfter ? `<StartAfter>${xmlEsc(startAfter)}</StartAfter>` : "",
    truncated ? `<NextContinuationToken>${Buffer.from(last, "utf8").toString("base64url")}</NextContinuationToken>` : "",
    ...contents,
    ...[...prefixes].map((p) => `<CommonPrefixes><Prefix>${xmlEsc(p)}</Prefix></CommonPrefixes>`),
    `</ListBucketResult>`,
  ].join("");
  return new Response(xml, { headers: { "content-type": "application/xml" } });
}

/**
 * Public read of a published bucket: GET/HEAD /b/<name>/<key> on the proxy. "/" or a trailing slash serves
 * index.html under that prefix if present. Returns null when the path isn't a /b/ path (so the proxy can go on).
 */
export async function handlePublicBucket(ctx: Ctx, req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  const m = /^\/b\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  if (!m) return null;
  const b = ctx.store.all("buckets").find((x) => x.name === decodeURIComponent(m[1]!));
  if (!b || !b.public) return new Response("Not found\n", { status: 404 });
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed\n", { status: 405 });
  let key: string;
  try {
    key = decodeURIComponent(m[2] ?? "");
  } catch {
    return new Response("Bad request\n", { status: 400 });
  }
  if (key === "" || key.endsWith("/")) key += "index.html";
  let meta: ObjMeta | null = null;
  try {
    meta = readMeta(b, key);
  } catch {
    return new Response("Not found\n", { status: 404 });
  }
  if (!meta) return new Response("Not found\n", { status: 404 });
  return new Response(req.method === "HEAD" ? null : Bun.file(objectPath(b, key)), {
    headers: { ...objectHeaders(meta), "content-length": String(meta.size), "cache-control": "public, max-age=60" },
  });
}
