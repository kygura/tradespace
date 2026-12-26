// The phones that ring (docs/server.md, "Phone alerts"): one record per browser that turned alerts on, by the id in its
// signed device cookie (src/journal/app.ts). A subscription's address is as good as a key to that phone, so it is never
// logged or sent back to a page.
import type { Kv } from "../journal/store.ts";
import { storeSecret } from "../server/secrets.ts";

type Env = Record<string, string | undefined>;

export const PHONES_KEY = "push:phones";
export const PHONES_MAX = 10;

export type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type Phone = {
  id: string;
  /** "Chrome on Android". */
  name: string;
  /** When alerts were turned on: nothing older rings. */
  since: string;
  /** The server's public key the subscription was made with. Under any other key the push service refuses it. */
  key: string;
  sub: Subscription;
};
export type Phones = Record<string, Phone>;

export async function readPhones(kv: Kv): Promise<Phones> {
  return ((await kv.getVersioned(PHONES_KEY)).value ?? {}) as Phones;
}

/** Read, change, compare-and-set. `fn` gives the new record, or null to leave it. */
export async function updatePhones(kv: Kv, fn: (p: Phones) => Phones | null): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(PHONES_KEY);
    const next = fn({ ...((value ?? {}) as Phones) });
    if (!next || (await kv.setIfVersion(PHONES_KEY, version, next))) return;
  }
  throw new Error("the list of phones kept changing; try again");
}

export const removePhone = (kv: Kv, id: string) =>
  updatePhones(kv, (p) => {
    if (!p[id]) return null;
    delete p[id];
    return p;
  });

// ---------- where a subscription may point ----------

/** The browsers' own push services. The server posts to whatever address a phone gives it, so only these are taken. */
const SERVICES = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/];

export function knownService(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && !u.username && !u.password && SERVICES.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

/** The subscription as the browser gives it, or why it isn't taken. */
export function parseSubscription(x: unknown): Subscription | string {
  const s = (x ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof s.endpoint !== "string" || s.endpoint.length > 2048 || !knownService(s.endpoint)) return "This browser’s push service isn’t one Tradespace sends to.";
  const bytes = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_-]+=*$/.test(v) ? Buffer.from(v, "base64url").length : 0);
  if (bytes(s.keys?.p256dh) !== 65 || bytes(s.keys?.auth) !== 16) return "The browser sent an incomplete registration. Try again.";
  return { endpoint: s.endpoint, keys: { p256dh: s.keys!.p256dh as string, auth: s.keys!.auth as string } };
}

// ---------- the server's sending keys ----------

export type PushKeys = { publicKey: string; privateKey: string };

/** The keys as the secrets file filled them into the env at boot, "<public>.<private>"; null before the first phone. */
export function pushKeys(env: Env): PushKeys | null {
  const [publicKey, privateKey] = (env.PUSH_KEYS?.trim() ?? "").split(".");
  return publicKey && privateKey ? { publicKey, privateKey } : null;
}

/** The keys, made and stored with the server's other secrets the first time. Throws when the file can't be written. */
export async function ensurePushKeys(env: Env): Promise<PushKeys> {
  const have = pushKeys(env);
  if (have) return have;
  const made = (await import("web-push")).generateVAPIDKeys();
  // Another request may have made them meanwhile.
  const now = pushKeys(env);
  if (now) return now;
  const text = `${made.publicKey}.${made.privateKey}`;
  storeSecret(env, "PUSH_KEYS", text);
  env.PUSH_KEYS = text;
  return made;
}

/** Turned on, and under the keys the server has now. */
export const rings = (p: Phone | undefined, keys: PushKeys | null): p is Phone => !!p && !!keys && p.key === keys.publicKey;
