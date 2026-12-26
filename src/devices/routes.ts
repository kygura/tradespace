// The signed-in devices, on Accounts: set up this phone's fingerprint, allow a computer, remove one. For the page's own
// sign-in only (src/journal/app.ts): not a script's password, not an agent key.
//
//   GET  /api/devices                        who is signed in, and what each may do
//   POST /api/devices/fingerprint/options    what the phone needs to make its key
//   POST /api/devices/fingerprint            {response}: the key it made
//   POST /api/devices/:id/allow              a computer may approve with its two presses; takes a phone's fingerprint
//   POST /api/devices/:id/remove             ends its sign-in, alerts and fingerprint
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Kv } from "../journal/store.ts";
import { removePhone } from "../push/phones.ts";
import { parseTimeframe } from "../timeframe.ts";
import { allowAct, type Fingerprints } from "./fingerprint.ts";
import { readDevices, updateDevices, type Devices } from "./store.ts";

/** Once a fingerprint exists, another is set up only this soon after the password was typed: a stolen sign-in alone
 * can't add its own. */
export const SET_UP_WITHIN = "10m";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string, status = 400) => json({ error }, status);

export type DeviceCtx = {
  id: string;
  /** When its password was typed. */
  signedInAt: number;
  /** The page's address, checked against the ones this server answers for; null when the browser sent none. */
  origin: string | null;
};

export function deviceRoutes(d: { kv: Kv; prints: Fingerprints; now?: () => number }): (req: Request, path: string, me: DeviceCtx) => Promise<Response> {
  const now = d.now ?? Date.now;
  const view = (x: Devices, id: string) => ({
    /** Whether approving takes a fingerprint, or a computer one allowed. */
    strict: !!x.strict,
    items: Object.entries(x.list)
      .map(([k, v]) => ({ id: k, name: v.name, phone: v.phone, since: v.since, here: k === id, fingerprint: !!v.print, allowed: !!v.allowed }))
      .sort((a, b) => Number(b.here) - Number(a.here) || b.since.localeCompare(a.since)),
  });
  return async (req, path, me) => {
    const sub = path.slice("/api/devices".length).replace(/^\//, "");
    if (req.method === "GET" && !sub) return json(view(await readDevices(d.kv), me.id));
    if (req.method !== "POST") return bad("Not found", 404);
    const body = async () => ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

    if (sub === "fingerprint/options" || sub === "fingerprint") {
      if (!me.origin) return bad("Open Tradespace in the browser to do this.", 403);
      const x = await readDevices(d.kv);
      if (x.list[me.id]?.print) return bad("The fingerprint is set up already. To change it, remove this phone and sign in again.", 409);
      if (x.strict && now() - me.signedInAt > parseTimeframe(SET_UP_WITHIN)! * 60_000) return bad("Sign out and in again first, then set up the fingerprint within ten minutes.", 403);
      if (sub === "fingerprint/options") return json({ options: await d.prints.setUpOptions(me.id, me.origin) });
      const done = await d.prints.setUp(me.id, me.origin, (await body()).response as RegistrationResponseJSON);
      return done ? json(view(done, me.id), 201) : bad("The phone’s answer didn’t check out, so no fingerprint was set up. Try again.");
    }

    const m = /^([A-Za-z0-9_-]+)\/(allow|remove)$/.exec(sub);
    if (!m) return bad("Not found", 404);
    const [, id, what] = m as unknown as [string, string, "allow" | "remove"];
    const known = (await readDevices(d.kv)).list[id];
    if (!known) return bad("That device isn’t signed in any more.", 404);
    if (what === "allow") {
      if (known.phone || known.print) return bad("A phone approves with its own fingerprint.", 409);
      const no = await d.prints.check(req, me.id, allowAct(id), (await body()).fingerprint, true);
      if (no) return no;
      return json(view(await updateDevices(d.kv, now(), (x) => void (x.list[id] && (x.list[id]!.allowed = new Date(now()).toISOString()))), me.id));
    }
    await removePhone(d.kv, id);
    const after = await updateDevices(d.kv, now(), (x) => {
      x.removed[id] = { at: new Date(now()).toISOString(), ...(x.list[id] ? { exp: x.list[id]!.exp } : {}) };
      delete x.list[id];
    });
    return json(view(after, me.id));
  };
}
