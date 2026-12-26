// "This phone" on Accounts: turn alerts on, send a test, remove. For the browser that asks, by its signed device cookie.
//
//   GET  /api/phone          whether alerts are on here
//   POST /api/phone/key      the server's public key to subscribe with, made the first time
//   POST /api/phone          {subscription}: ring this phone from now on
//   POST /api/phone/test     one alert now
//   POST /api/phone/remove
//
// The page's own sign-in only (src/journal/app.ts): not a script's password, not an agent key.
import type { Kv } from "../journal/store.ts";
import { ensurePushKeys, parseSubscription, PHONES_MAX, pushKeys, readPhones, removePhone, rings, updatePhones } from "./phones.ts";
import { sendPush, type Send } from "./send.ts";

type Env = Record<string, string | undefined>;

export interface PhoneDeps {
  env: Env;
  kv: Kv;
  /** Called when a phone was added: starts the loop that rings it. */
  onPhone: () => void;
  send?: Send;
  now?: () => number;
  log?: (m: string) => void;
}

const TEST_TTL_SEC = 60;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string, status = 400) => json({ error }, status);

/** "Chrome on Android", from what the browser says of itself. Only a name to tell phones apart by. */
export function deviceName(ua: string): string {
  const browser = /EdgA?\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const on = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac OS X/.test(ua) ? "a Mac" : /Windows/.test(ua) ? "Windows" : /Linux|CrOS/.test(ua) ? "Linux" : null;
  return on ? `${browser} on ${on}` : browser;
}

/** `device`: the id in this browser's signed cookie. */
export function phoneRoutes(d: PhoneDeps): (req: Request, path: string, device: string) => Promise<Response> {
  const now = d.now ?? Date.now;
  const send = d.send ?? sendPush;
  return async (req, path, device) => {
    const sub = path.slice("/api/phone".length).replace(/^\//, "");
    const mine = async () => (await readPhones(d.kv))[device];
    if (req.method === "GET" && !sub) return json({ on: rings(await mine(), pushKeys(d.env)) });
    if (req.method !== "POST") return bad("Not found", 404);

    if (sub === "key") {
      try {
        return json({ key: (await ensurePushKeys(d.env)).publicKey });
      } catch (e) {
        d.log?.(`phone alerts: no sending keys (${e instanceof Error ? e.message : String(e)})`);
        return bad("The server couldn’t store its sending keys, so alerts can’t be turned on.", 503);
      }
    }
    if (!sub) {
      const b = ((await req.json().catch(() => null)) ?? {}) as { subscription?: unknown };
      const s = parseSubscription(b.subscription);
      if (typeof s === "string") return bad(s);
      const keys = pushKeys(d.env);
      if (!keys) return bad("Turn alerts on again: the server has new sending keys.", 409);
      let full = false;
      await updatePhones(d.kv, (p) => {
        // The same browser under an older cookie is one phone, not two.
        for (const [id, x] of Object.entries(p)) if (id !== device && x.sub.endpoint === s.endpoint) delete p[id];
        full = !p[device] && Object.keys(p).length >= PHONES_MAX;
        if (full) return null;
        const was = p[device];
        p[device] = { id: device, name: deviceName(req.headers.get("user-agent") ?? ""), since: rings(was, keys) ? was.since : new Date(now()).toISOString(), key: keys.publicKey, sub: s };
        return p;
      });
      if (full) return bad(`${PHONES_MAX} phones have alerts on already. Remove one first.`, 409);
      d.log?.("phone alerts: a phone was added");
      d.onPhone();
      return json({ on: true }, 201);
    }
    if (sub === "test") {
      const keys = pushKeys(d.env);
      const p = await mine();
      if (!rings(p, keys)) return bad("Alerts are off on this phone. Turn them on first.", 409);
      const out = await send(p, { title: "Alerts work on this phone.", tag: "test" }, TEST_TTL_SEC, keys!);
      if (out.ok) return json({ sent: true });
      if (out.gone) await removePhone(d.kv, device);
      return bad(out.gone ? "This phone no longer takes alerts from here. Turn them on again." : "The test didn’t go through. Try again in a minute.", 502);
    }
    if (sub === "remove") {
      await removePhone(d.kv, device);
      return json({ on: false });
    }
    return bad("Not found", 404);
  };
}
