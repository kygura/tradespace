// The browsers signed in to the desk (docs/server.md, "Devices and fingerprints"): one record per id in the signed
// session cookie (src/journal/app.ts), so one of them can be signed out alone. A phone's record holds the public half of
// its fingerprint key; a computer's says whether a phone let it approve.
import type { Kv } from "../journal/store.ts";

export const DEVICES_KEY = "desk:devices";
const DEVICES_MAX = 50;
const DAY = 86_400_000;
/** Longer than any cookie lives, so a removed id can never come back. */
const REMOVED_KEPT_MS = 400 * DAY;

/** The public key a phone's fingerprint unlocks the private half of. The private half never leaves the phone. */
export type Print = { id: string; publicKey: string; counter: number; transports?: string[]; rpId: string; origin: string; at: string };
export type Device = {
  /** "Chrome on Android". */
  name: string;
  /** What the browser said of itself at sign-in. Shown to the owner and nothing more: no permission follows from it. */
  phone: boolean;
  /** When it signed in, and when that sign-in runs out (unix seconds). */
  since: string;
  exp: number;
  print?: Print;
  /** A phone's fingerprint let this one approve with the two presses. */
  allowed?: string;
};
export type Devices = {
  /** When the first fingerprint was set up. From then on approving takes a fingerprint, or a computer one has allowed.
   * It is never cleared, so removing the phone doesn't open the desk up again. */
  strict?: string;
  list: Record<string, Device>;
  removed: Record<string, { at: string; exp?: number }>;
  /** When each device last signed out, in unix seconds. Its cookies from then or before are dead; unlike `removed` it
   * keeps its fingerprint or its OK and can sign in again. */
  signedOut: Record<string, number>;
};

const asDevices = (v: unknown): Devices => {
  const d = (v ?? {}) as Partial<Devices>;
  return { ...(d.strict ? { strict: d.strict } : {}), list: { ...d.list }, removed: { ...d.removed }, signedOut: { ...d.signedOut } };
};

export async function readDevices(kv: Kv): Promise<Devices> {
  return asDevices((await kv.getVersioned(DEVICES_KEY)).value);
}

/** Drops the sign-ins that ran out, but keeps a phone's fingerprint and an allowed computer for their next one. */
function prune(d: Devices, now: number): Devices {
  const all = Object.entries(d.list);
  const spare = all.filter(([, x]) => !x.print && !x.allowed && x.exp * 1000 > now).sort((a, b) => b[1].exp - a[1].exp).slice(0, DEVICES_MAX);
  const removed = Object.entries(d.removed).filter(([, r]) => Date.parse(r.at) + REMOVED_KEPT_MS > now);
  const signedOut = Object.fromEntries(Object.entries(d.signedOut).filter(([, at]) => at * 1000 + REMOVED_KEPT_MS > now));
  return { ...d, signedOut, list: Object.fromEntries([...all.filter(([, x]) => x.print || x.allowed), ...spare]), removed: Object.fromEntries(removed) };
}

/** Read, change, compare-and-set; gives what was stored. `fn` changes the record it is given, or returns false to leave it. */
export async function updateDevices(kv: Kv, now: number, fn: (d: Devices) => void | false): Promise<Devices> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(DEVICES_KEY);
    const d = asDevices(value);
    if (fn(d) === false) return d;
    const next = prune(d, now);
    if (await kv.setIfVersion(DEVICES_KEY, version, next)) return next;
  }
  throw new Error("the list of devices kept changing; try again");
}

/** Whether a session was ended by Remove. `exp` is given for a cookie from before they named their device: dropping the
 * device cookie beside it doesn't bring it back. */
export const isRemoved = (d: Devices, id: string | null, exp?: number) => (!!id && !!d.removed[id]) || (exp != null && Object.values(d.removed).some((r) => r.exp === exp));

/** Whether a cookie was issued at or before its device's last Sign out. One from before cookies named their device (`old`)
 * ends with any later Sign out, since nothing says for sure whose it is. */
export const isSignedOut = (d: Devices, id: string | null, issued: number, old = false) => (!!id && issued <= (d.signedOut[id] ?? 0)) || (old && Object.values(d.signedOut).some((at) => issued <= at));

/** What a browser says of itself. */
export const looksLikePhone = (h: Headers) => h.get("sec-ch-ua-mobile") === "?1" || /Android|iPhone|iPad/.test(h.get("user-agent") ?? "");

/** "Chrome on Android". Only a name to tell devices apart by. */
export function deviceName(ua: string): string {
  const browser = /EdgA?\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const on = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac OS X/.test(ua) ? "a Mac" : /Windows/.test(ua) ? "Windows" : /Linux|CrOS/.test(ua) ? "Linux" : null;
  return on ? `${browser} on ${on}` : browser;
}
