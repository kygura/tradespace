import { randomBytes } from "node:crypto";

/** Prefixed random ids, same shape as Ample's (srv_..., dep_...), so logs and prompts read the same. */
export type IdKind = "srv" | "dep" | "ws" | "bkt" | "db" | "job" | "run" | "exe" | "upl" | "eml" | "vol" | "rel";

export function newId(kind: IdKind): string {
  return `${kind}_${randomBytes(6).toString("hex")}`;
}

export function newSecret(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

/** Lowercase letters, digits, hyphens; 1-63 chars; starts with a letter or digit. Used for every user-facing name. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function slugify(s: string): string {
  const out = s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
  return out || "app";
}
