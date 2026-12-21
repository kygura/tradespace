// The one place an account's mode lives: kv `desk:modes` = { v: 1, modes: { <desk account id>: "approve" | "auto" } }.
// An account not listed is dry. Every reader (the engine's readers, the setups inbox, the agent tools, the desk page, the
// scan executor, the agent ladder path) reads it here and every writer writes it here, by compare-and-set.
//
// Migration (once, the first read or write while `migrated` is not set): the two older homes are folded in so no live
// account changes mode on deploy.
//   desk:inbox     .modes           per desk account id: kept as is.
//   desk:settings  tradeMode "auto" bound to tradeModeAccount (a Propr account id): the desk account that Propr account
//                  is (`propr-<last 8 of the id>`, as src/desk/propr-accounts.ts names it) becomes "auto"; a bound
//                  "approval" becomes "approve".
//   Both set for one account: the lower one wins (approve over auto), so a path never gains autonomy it did not have.
// A source that cannot be read leaves the store unmigrated and every account dry for now; nothing is guessed.
import type { Kv } from "../journal/store.ts";
import type { AccountMode } from "./types.ts";

export const MODES_KEY = "desk:modes";
const INBOX_KEY = "desk:inbox";
const SETTINGS_KEY = "desk:settings";

export const ACCOUNT_MODES = ["dry", "approve", "auto"] as const;
export type { AccountMode };
export type StoredMode = Exclude<AccountMode, "dry">;
export type Modes = Record<string, StoredMode>;
export interface ModesDoc {
  v: 1;
  modes: Modes;
  migrated?: true;
}

type VKv = Pick<Kv, "get" | "getVersioned" | "setIfVersion">;

const isStored = (m: unknown): m is StoredMode => m === "approve" || m === "auto";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Only the approve and auto entries of an untrusted map. */
export function cleanModes(raw: unknown): Modes {
  const out: Modes = {};
  if (isObj(raw)) for (const [k, v] of Object.entries(raw)) if (isStored(v)) out[k] = v;
  return out;
}

/** The desk's id for a Propr account id (src/desk/propr-accounts.ts: `propr-` and the id's last eight characters). */
export const proprDeskId = (proprAccountId: string): string => `propr-${proprAccountId.replace(/^urn:prp-account:/, "").slice(-8).toLowerCase()}`;

export const modeOf = (modes: Record<string, AccountMode | string>, accountId: string): AccountMode => {
  const m = modes[accountId];
  return isStored(m) ? m : "dry";
};

/** What the two older homes say, as one map. `legacy` is the desk settings row's saved trade mode. */
export function foldLegacy(inboxModes: unknown, settings: unknown): Modes {
  const out = cleanModes(inboxModes);
  const s = isObj(settings) && isObj(settings.settings) ? settings.settings : {};
  const acct = typeof s.tradeModeAccount === "string" ? s.tradeModeAccount.trim() : "";
  if (acct) {
    const id = proprDeskId(acct);
    const legacy: StoredMode | null = s.tradeMode === "auto" ? "auto" : s.tradeMode === "approval" ? "approve" : null;
    if (legacy) {
      const have = out[id];
      out[id] = have === undefined ? legacy : have === "approve" || legacy === "approve" ? "approve" : "auto";
    }
  }
  return out;
}

/** The store's doc and the version to write against, migrated on the way (the write is a compare-and-set: a lost race
 * re-reads). Throws when a store read fails. */
async function load(kv: VKv): Promise<{ doc: ModesDoc; version: number; fresh: boolean }> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(MODES_KEY);
    const cur = isObj(value) ? value : null;
    if (cur?.migrated === true) return { doc: { v: 1, modes: cleanModes(cur.modes), migrated: true }, version, fresh: false };
    const [inbox, settings] = await Promise.all([kv.getVersioned(INBOX_KEY), kv.get(SETTINGS_KEY)]);
    const own = cleanModes(cur?.modes);
    const doc: ModesDoc = { v: 1, modes: { ...foldLegacy(isObj(inbox.value) ? inbox.value.modes : null, settings), ...own }, migrated: true };
    if (await kv.setIfVersion(MODES_KEY, version, doc)) return { doc, version: version + 1, fresh: true };
  }
  throw new Error("the modes store kept changing during its migration");
}

/** Every account's mode. Missing or unreadable: no account is above dry. */
export async function readModes(kv: VKv | null | undefined): Promise<Modes> {
  if (!kv) return {};
  try {
    return (await load(kv)).doc.modes;
  } catch {
    return {};
  }
}

const ID = /^[a-z0-9][a-z0-9:._-]{0,79}$/i;

/** Sets one account's mode and returns the whole map. dry removes the entry. Throws on a bad id or mode. */
export async function setMode(kv: VKv, _now: number, accountId: string, mode: AccountMode): Promise<Modes> {
  if (!(ACCOUNT_MODES as readonly string[]).includes(mode)) throw new Error(`mode must be one of ${ACCOUNT_MODES.join(", ")}`);
  const id = accountId.trim();
  if (!ID.test(id)) throw new Error("give a desk account id (desk_accounts lists them)");
  for (let i = 0; i < 8; i++) {
    const { doc, version } = await load(kv);
    const modes = { ...doc.modes };
    if (mode === "dry") delete modes[id];
    else modes[id] = mode;
    if (await kv.setIfVersion(MODES_KEY, version, { v: 1, modes, migrated: true } satisfies ModesDoc)) return modes;
  }
  throw new Error("the modes store kept changing; retry");
}

/** The mode of the Propr account `proprAccountId` ("approval" unless it is auto) as the legacy executor and ladder paths
 * ask: auto only when the store says auto for it. A store that cannot be read is approval. */
export async function proprTradeMode(kv: VKv | null | undefined, proprAccountId: string | null | undefined): Promise<"approval" | "auto"> {
  if (!kv || !proprAccountId?.trim()) return "approval";
  return modeOf(await readModes(kv), proprDeskId(proprAccountId.trim())) === "auto" ? "auto" : "approval";
}
