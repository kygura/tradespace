// Propr accounts come from Propr's API, not from radar/desk-accounts.json: every challenge or funded account the key can
// see (GET /challenge-attempts, then GET /accounts/{id} for its balance). Read only: this module makes GET calls and
// nothing else, so it cannot place, change or cancel an order whatever the broker or TRADING_ENABLED say. The key is the
// PROPR_API_KEY secret, sent only in the X-API-Key header by ProprClient and scrubbed from every error.
import { highWaterOf, limitsOf, wordsOf, type ProprLimits } from "../exec/propr-limits.ts";
import { firmDayStart, keptDayStart } from "../exec/day-start.ts";
import type { Kv } from "../journal/store.ts";
import type { Fetch } from "../http.ts";
import { tradeClient } from "../exec/client.ts";
import { hlDeskId, isHlAccount } from "../hyperliquid/ids.ts";
import { accountShut, proprFigures, scrub, type ProprClient } from "../exec/propr.ts";
import { DD } from "../journal/firms.ts";
import { rulesFor } from "./rules.ts";
import type { DeskAccount, OwnLimits, Stage } from "./types.ts";

type Env = Record<string, string | undefined>;
type Policy = DeskAccount["policy"];
/** What the desk reads from Propr. Only GETs, so the type itself keeps order calls out of reach. */
export type ProprReader = Pick<ProprClient, "activeAttempts" | "account"> & Partial<Pick<ProprClient, "dailyMetrics">>;

/** Defaults for every Propr account the API returns (radar/desk-accounts.json's "propr" block can override them). */
export const PROPR_POLICY: Policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2, eventBlackout: false };

const n = (v: unknown): number | null => {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(x) ? x : null;
};
const first = (o: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = n(o[k]);
    if (v != null) return v;
  }
  return null;
};

/** The plan (classic | pro | turbo) from the attempt's own words (challenge name, type, slug...). Unknown → null. */
export function planOf(attempt: Record<string, unknown>): string | null {
  const text = wordsOf(attempt);
  const hits = Object.keys(DD).filter((p) => new RegExp(`\\b${p}\\b`).test(text));
  return hits.length === 1 ? hits[0]! : null;
}

/** With the plan unknown, the strictest floor of the plans Propr sells, so the desk never sizes against a floor lower
 * than the real one. */
const STRICTEST = Object.entries(DD).sort((a, b) => a[1] - b[1])[0]![0];

const stageOf = (status: unknown): Stage => (status === "active" ? "eval" : "funded");
const short = (id: string) => id.replace(/^urn:prp-account:/, "").slice(-8).toLowerCase();
/** The desk's id for a Propr account. */
export const deskIdOf = (proprAccountId: string) => (isHlAccount(proprAccountId) ? hlDeskId(proprAccountId) : `propr-${short(proprAccountId)}`);
const k = (usd: number) => (usd >= 1000 ? `${Math.round(usd / 1000)}K` : `$${usd}`);

export interface ProprDiscovery {
  accounts: DeskAccount[];
  /** Accounts whose floor cannot be worked out (no starting balance from Propr), and those Propr refuses to open: not sized, never traded in, but cancel, close, positions,
   * orders and the session sweep still reach them (src/core/propr.ts). */
  exitOnly: DeskAccount[];
  /** Plain-language notes for the journal (plan unknown, a balance unreadable...). Never holds the key. */
  notes: string[];
}

/** The plan's rules with the limits Propr itself sets on the account. */
const withLimits = (r: DeskAccount["rules"], l: ProprLimits, stage: Stage): DeskAccount["rules"] =>
  l.trailing ? { ...r, dailyLossPct: l.dailyPct, maxDdPct: l.ddPct, ddType: "trailing", targetPct: stage === "eval" ? (l.targetPct ?? r.targetPct) : null } : { ...r, dailyLossPct: l.dailyPct, maxDdPct: l.ddPct };

/** Every tradable Propr account as a DeskAccount, its balance as `lastRead` (read now). `env.PROPR_PLAN` overrides the
 * plan for accounts whose plan the API does not name. */
export async function discoverPropr(client: ProprReader, o: { env: Env; policy?: Partial<Policy>; own?: Record<string, OwnLimits>; now: number; kv?: Kv | null }): Promise<ProprDiscovery> {
  const notes: string[] = [];
  const policy = { ...PROPR_POLICY, ...(o.policy ?? {}) };
  const attempts = await client.activeAttempts();
  const accounts: DeskAccount[] = [];
  const exitOnly: DeskAccount[] = [];
  for (const at of attempts) {
    const proprAccountId = String(at.accountId ?? "");
    if (!proprAccountId) continue;
    const hl = at.venue === "hyperliquid";
    const firm = hl ? "Hyperliquid" : "Propr";
    const challenge = (at.challenge ?? {}) as Record<string, unknown>;
    const size = first(at, ["initialBalance", "startingBalance", "accountSize"]) ?? first(challenge, ["initialBalance", "startingBalance", "accountSize"]);
    const noStart = !size || size <= 0;
    if (hl && at.note) notes.push(`Hyperliquid account ${short(proprAccountId)}: not read now (${String(at.note).slice(0, 200)})`);
    if (noStart) notes.push(`${firm} account ${short(proprAccountId)}: starting balance not in ${firm}'s answer, no entry is sized on it (cancel, close, positions and orders still work)`);
    const named = planOf(at);
    const fallback = o.env.PROPR_PLAN?.trim().toLowerCase();
    const plan = named ?? (fallback && fallback in DD ? fallback : STRICTEST);
    if (!named && !hl) notes.push(`Propr account ${short(proprAccountId)}: plan not named by the API, using ${plan}${fallback && fallback in DD ? " (PROPR_PLAN)" : " (strictest floor)"}`);
    const stage: Stage = hl ? "funded" : stageOf(at.status);
    const limits = limitsOf(at, named ?? (fallback && fallback in DD ? fallback : null));
    let lastRead: DeskAccount["lastRead"];
    let shut = false;
    try {
      const a = await client.account(proprAccountId);
      const figures = proprFigures(a);
      if (figures && figures.balance > 0) {
        const { balance, equity } = figures;
        const dayStartBalance = first(a, ["dayStartBalance", "startOfDayBalance", "dailyStartBalance"]) ?? (await firmDayStart(client, proprAccountId, o.now)) ?? (await keptDayStart(o.kv, proprAccountId, o.now)) ?? balance;
        lastRead = { balance, equity, dayStartBalance, readAt: new Date(o.now).toISOString() };
        if (limits.trailing) {
          const h = highWaterOf(a, equity, size ?? 0);
          lastRead.highWater = h.high;
          if (!h.known) notes.push(`Propr account ${short(proprAccountId)}: highest equity not in Propr's answer, its floor is measured from today's equity`);
        }
      } else notes.push(`Propr account ${short(proprAccountId)}: balance missing from Propr's answer`);
    } catch (e) {
      shut = accountShut(e);
      notes.push(shut ? `Propr account ${short(proprAccountId)}: Propr refuses to open it (403), ended or the key lost its rights; no entry is sized on it` : `Propr account ${short(proprAccountId)}: balance unreadable (${scrub(e instanceof Error ? e.message : String(e))})`);
    }
    const label = hl ? `Hyperliquid (${short(proprAccountId)})` : `Propr ${noStart ? "?" : k(size)} ${plan[0]!.toUpperCase()}${plan.slice(1)}${limits.trailing ? " 2-Step" : ""}${stage === "funded" ? " funded" : ""} (${short(proprAccountId)})`;
    const id = deskIdOf(proprAccountId);
    const own = o.own?.[id];
    (noStart || shut ? exitOnly : accounts).push({
      id,
      label,
      platform: hl ? "hyperliquid" : "propr",
      broker: "propr",
      plan,
      size: noStart ? 0 : size,
      stage,
      rules: withLimits(rulesFor(hl ? "hyperliquid" : "propr", plan, stage), limits, stage),
      policy,
      ...(own ? { own } : {}),
      status: "active",
      enabled: !noStart && !shut,
      proprAccountId,
      ...(lastRead ? { lastRead } : {}),
    });
  }
  return { accounts, exitOnly, notes };
}

/** The reader from the environment, or null without a key. With `kv`, a Hyperliquid account is listed too. */
export function proprReader(env: Env, f: Fetch = fetch, kv?: Kv | null): ProprReader | null {
  return tradeClient(env, f, kv);
}

/** Put the discovered accounts into the desk's account list in place (the ledger and the tools hold the same array):
 * new ones are added, known ones get the fresh read and rules, Propr accounts the API no longer lists are disabled. */
export function mergePropr(list: DeskAccount[], found: DeskAccount[]): { added: string[]; dropped: string[] } {
  const added: string[] = [];
  const dropped: string[] = [];
  const ids = new Set(found.map((a) => a.id));
  for (const a of found) {
    const i = list.findIndex((x) => x.id === a.id);
    if (i < 0) {
      list.push(a);
      added.push(a.id);
    } else list[i] = a;
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i]!;
    if (a.proprAccountId && !ids.has(a.id) && a.enabled) {
      list[i] = { ...a, enabled: false };
      dropped.push(a.id);
    }
  }
  return { added, dropped };
}
