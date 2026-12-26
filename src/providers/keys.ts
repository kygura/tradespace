// Exchange keys: the keys Tradespace uses to reach a trading provider (Propr, Hyperliquid). Not agent keys (src/core/auth.ts),
// which Tradespace hands out so an agent can reach Tradespace.
//
//   GET  /api/exchange-keys                 the providers and whether each has a key. Never the key.
//   POST /api/exchange-keys/check  {key}    whose key it is and what it reaches. Reads only, stores nothing.
//   POST /api/exchange-keys        {key}    checks again, then stores it.
//   POST /api/exchange-keys/<id>/remove
//   POST /api/exchange-keys/<id>/floor  {pct?, reset?}   the loss at which nothing new opens there
//
// Owner's session only (src/journal/app.ts). A key goes into the encrypted secrets file (src/server/secrets.ts) and is
// never sent back, logged or put in an error. The server restarts after a change, so every part reads the same key.
// An account that is new to the desk starts in dry mode, whatever mode it had under an earlier key.
import { audit } from "../core/auth.ts";
import type { AccountsRead } from "../desk/accounts.ts";
import { modeOf, readModes, setMode } from "../engine/modes.ts";
import type { AccountMode } from "../engine/types.ts";
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { LOCKED_HELP, readSecrets, removeSecret, secretsLocked, storeSecret } from "../server/secrets.ts";
import { changeFloor, floorView, readFloor } from "../hyperliquid/floor.ts";
import { FLOOR_PCT } from "../hyperliquid/ids.ts";
import { hyperliquid } from "./hyperliquid.ts";
import { propr } from "./propr.ts";
import { CheckError, type Env, type Found, type Provider } from "./types.ts";

export const PROVIDERS: Provider[] = [propr, hyperliquid];
const KEY_MAX = 512;

export interface ProviderKeysDeps {
  env: Env;
  kv: Kv;
  /** The accounts the desk lists now. */
  accounts: () => Promise<Pick<AccountsRead, "accounts" | "error"> & Partial<AccountsRead>>;
  /** Names the host's own settings hold: they win over the file, so the page can't change them. */
  hostSet: ReadonlySet<string>;
  /** Called after a change. True when the server is about to restart itself. */
  onChange: () => boolean;
  log?: (m: string) => void;
  fetch?: Fetch;
  now?: () => number;
  providers?: Provider[];
}

/** Things people paste by mistake. Said before any provider is tried, so they are never sent anywhere. */
function notAnExchangeKey(key: string): string | null {
  if (/^tsk_/.test(key)) return "This is a Tradespace agent key. It goes into your agent, not here.";
  if (/^[a-z]+(\s+[a-z]+){11,23}$/i.test(key)) return "This looks like a wallet's recovery phrase. Never paste it into any site: it can move all your funds. It was not saved or sent anywhere.";
  return null;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string, status = 400) => json({ error }, status);

export function providerKeys(d: ProviderKeysDeps): (req: Request, path: string) => Promise<Response> {
  const providers = d.providers ?? PROVIDERS;
  const now = d.now ?? Date.now;
  const stored = (p: Provider) => readSecrets(d.env)[p.secret];
  const byHost = (p: Provider) => d.hostSet.has(p.secret);

  const keyOf = (p: Provider) => (byHost(p) ? d.env[p.secret]?.trim() : stored(p));
  const floorId = async (p: Provider) => {
    const key = keyOf(p);
    return key && p.floorOf ? await p.floorOf(key, { env: d.env, kv: d.kv }).catch(() => null) : null;
  };
  const floor = async (p: Provider) => {
    const id = await floorId(p);
    const f = id ? await readFloor(d.kv, id) : null;
    return id && f ? { floor: floorView(id, f) } : {};
  };

  const list = () =>
    Promise.all(providers.map(async (p) => {
      const saved = stored(p);
      return { id: p.id, name: p.name, steps: p.steps, link: p.link, set: byHost(p) || !!saved, by_host: byHost(p), pending: !byHost(p) && (saved ?? "") !== (d.env[p.secret]?.trim() ?? ""), ...(await floor(p)) };
    }));

  /** The desk's accounts on this provider now. `known` is false when they can't be read, so nothing counts as new. */
  async function current(p: Provider): Promise<{ known: boolean; accounts: Array<{ id: string; label: string }> }> {
    if (!byHost(p) && !stored(p)) return { known: true, accounts: [] };
    const r = await d.accounts();
    return { known: !r.error, accounts: [...r.accounts, ...(r.exitOnly ?? [])].filter((a) => a.platform === p.id) };
  }

  /** Whose key this is, proved by a read. `ask` when more than one provider fits. */
  async function look(key: string, wanted: string | undefined): Promise<{ provider: Provider; found: Found } | { ask: Provider[] }> {
    const no = notAnExchangeKey(key);
    if (no) throw new CheckError(no);
    const fits = providers.filter((p) => p.recognise(key) && (!wanted || p.id === wanted));
    if (!fits.length) throw new CheckError(`Tradespace doesn't recognise this key. It takes keys from ${providers.map((p) => p.name).join(", ")}. Check that you copied all of it.`);
    const opts = { env: d.env, fetch: d.fetch ?? fetch, now: now() };
    if (fits.length === 1) return { provider: fits[0]!, found: await fits[0]!.check(key, opts) };
    // Several share the shape. Trying each would hand one provider's key to another, so the owner says which.
    return { ask: fits };
  }

  /** What saving would change, as the page shows it before the owner confirms. */
  async function preview(provider: Provider, found: Found) {
    const have = await current(provider);
    const modes = await readModes(d.kv);
    const fresh = (id: string) => have.known && !have.accounts.some((a) => a.id === id);
    return {
      provider: { id: provider.id, name: provider.name },
      accounts: found.accounts.map((a) => ({ ...a, is_new: fresh(a.id), mode: (fresh(a.id) ? "dry" : modeOf(modes, a.id)) as AccountMode })),
      can: found.can,
      notes: found.notes,
      replaces: !!stored(provider),
      dropped: have.accounts.filter((a) => !found.accounts.some((b) => b.id === a.id)).map((a) => ({ id: a.id, label: a.label })),
    };
  }

  const record = (tool: string, p: Provider, accounts: string[], more: Record<string, unknown> = {}) =>
    audit(d.kv, { at: new Date(now()).toISOString(), key_id: "owner", key_name: null, via: "web", tool, args: { provider: p.id, ...more }, ok: true, status: 200, result: { accounts }, ms: 0 });

  return async (req, path) => {
    const sub = path.slice("/api/exchange-keys".length).replace(/^\//, "");
    if (req.method === "GET" && !sub) return json({ providers: await list(), locked: secretsLocked(d.env) });
    if (req.method !== "POST") return bad("Not found", 404);
    const set = /^([a-z0-9-]+)\/floor$/.exec(sub);
    if (set) {
      const p = providers.find((x) => x.id === set[1]);
      const b = ((await req.json().catch(() => null)) ?? {}) as { pct?: unknown; reset?: unknown };
      const pct = b.pct == null ? undefined : Number(b.pct);
      if (pct === undefined && b.reset !== true) return bad("Give a new floor, or reset it.");
      if (pct !== undefined && !(pct >= FLOOR_PCT.min && pct <= FLOOR_PCT.max)) return bad(`The floor can be ${FLOOR_PCT.min}% to ${FLOOR_PCT.max}%.`);
      const id = p ? await floorId(p) : null;
      const f = id ? await changeFloor(d.kv, id, { pct, reset: b.reset === true }, now()) : null;
      if (!p || !id || !f) return bad("There is no account with a floor here yet.", 404);
      d.log?.(`exchange keys: ${id} floor ${b.reset === true ? "reset" : "changed"}, ${f.pct}%`);
      await record("exchange_floor_set", p, [id], { ...(pct !== undefined ? { pct } : {}), ...(b.reset === true ? { reset: true } : {}) });
      return json({ providers: await list() });
    }
    if (secretsLocked(d.env)) return bad(`The secrets file on the server is ${LOCKED_HELP}. Nothing was changed.`, 409);

    const remove = /^([a-z0-9-]+)\/remove$/.exec(sub);
    if (remove) {
      const p = providers.find((x) => x.id === remove[1]);
      if (!p) return bad("No such provider.", 404);
      if (byHost(p)) return bad(`The ${p.name} key is set on the host (${p.secret}), so it can only be removed there.`, 409);
      if (!stored(p)) return bad(`There is no ${p.name} key to remove.`, 404);
      removeSecret(d.env, p.secret);
      d.log?.(`exchange keys: ${p.name} key removed from the page`);
      await record("exchange_key_remove", p, []);
      const restarting = d.onChange();
      return json({ providers: await list(), restarting });
    }
    if (sub && sub !== "check") return bad("Not found", 404);

    const b = ((await req.json().catch(() => null)) ?? {}) as { key?: unknown; provider?: unknown };
    const key = typeof b.key === "string" ? b.key.trim() : "";
    if (!key) return bad("Paste a key first.");
    if (key.length > KEY_MAX) return bad("That is too long to be a key.");
    try {
      const r = await look(key, typeof b.provider === "string" && b.provider ? b.provider : undefined);
      if ("ask" in r) return json({ choose: r.ask.map((p) => ({ id: p.id, name: p.name })) }, sub ? 200 : 409);
      if (byHost(r.provider)) return bad(`The ${r.provider.name} key is set on the host (${r.provider.secret}), which wins over a key saved here. Remove it there first.`, 409);
      const seen = await preview(r.provider, r.found);
      if (sub === "check") return json(seen);
      // Before the key is stored: a failure here leaves the old key in place and the new accounts in dry.
      for (const a of seen.accounts) if (a.is_new) await setMode(d.kv, now(), a.id, "dry");
      await r.provider.begin?.(key, { env: d.env, kv: d.kv, fetch: d.fetch ?? fetch, now: now() });
      storeSecret(d.env, r.provider.secret, key);
      d.log?.(`exchange keys: ${r.provider.name} key ${seen.replaces ? "replaced" : "saved"} from the page`);
      await record("exchange_key_save", r.provider, seen.accounts.map((a) => a.id));
      const restarting = d.onChange();
      return json({ ...seen, providers: await list(), restarting }, 201);
    } catch (e) {
      if (e instanceof CheckError) return bad(e.message);
      // Anything unexpected may carry the key in its text, so only its kind is said.
      d.log?.(`exchange keys: ${sub || "save"} failed (${e instanceof Error ? e.name : "error"})`);
      return bad("Something went wrong on the server. The key was not saved.", 500);
    }
  };
}
