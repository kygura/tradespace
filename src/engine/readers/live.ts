// The live risk profile: what the old paths apply today, read where each of them reads it.
//   server env            the exec and agent limits (PROPR_* and MAX_RISK_PCT, MAX_LEVERAGE, RULE_BUFFER_PCT, SESSION_END...),
//                         parsed by riskConfigFromEnv / execConfigFromEnv; TRADING_ENABLED and PROPR_KILL.
//   desk settings         the desk page's values on top of the env, and its pause (= PROPR_KILL), exactly as the scan's
//                         executor and the agent path get them (src/feed.ts executorSettings / mergeSettings).
//   stored journal limits the gate doc (src/orders/gateway.ts readLimits), the same read the old gateway refuses on.
// What is NOT turned on from any of them: the count and time locks (maxEntriesPerDay, maxOpenPositions, cooldowns...).
// Only total-risk limits apply (the owner's decision), so `locks` stays undefined however the env or the page is set.
// The one exception is a live guard (PROPR_GUARD=live): it closes what breaks its limits, count and time ones included, so
// on Propr accounts the engine then applies the same ones before it opens (`locks` and `guard`). Dry or off: nothing changes.
//
// Read once per call (`liveProfiles`), then applied to each account by a plain function. A source that cannot be read
// does not throw and does not fall back to defaults: the profile comes back `blocked` with the reason, and the
// profile_ready check refuses every entry with it (the old gateway refuses the same way).
import { riskConfigFromEnv } from "../../core/risk.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { fetchDeskSettings, mergeSettings } from "../../feed.ts";
import type { Kv } from "../../journal/store.ts";
import { guardConfig } from "../../guard/propr-guard.ts";
import { readLimits } from "../../orders/gateway.ts";
import { switchesFromEnv } from "../../orders/state.ts";
import { scrub } from "../../exec/propr.ts";
import { apiLimitsOf, execLimitsOf } from "../profiles.ts";
import type { RiskProfile } from "../types.ts";
import { profileOf } from "./profile.ts";

type Env = Record<string, string | undefined>;

/** The profile for a desk account, built from what `liveProfiles` read. */
export type ProfileFor = (a: DeskAccount) => RiskProfile;

/** The desk's stop and entry-distance guards from DESK_MIN_STOP_ATR, DESK_MAX_STOP_PCT and DESK_MAX_ENTRY_AWAY_PCT (the
 * same bounds the desk's own loop config used), over the profile's own. */
const deskGuard = (e: Env, k: string, lo: number, hi: number): number | null => {
  const v = Number(e[k]?.trim());
  return e[k]?.trim() && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null;
};

const pct = (v: string | undefined) => {
  const x = Number(v?.trim());
  return v?.trim() && Number.isFinite(x) ? x : null;
};

/** The merged env (server env plus the desk's saved settings) and the stored limits, read now. Never throws. */
export async function liveProfiles(env: Env, kv: Kv | null, now: number): Promise<{ profileFor: ProfileFor; env: Env | null; blocked: string | null }> {
  const secrets = [env.KV_REST_API_TOKEN, env.UPSTASH_REDIS_REST_TOKEN];
  let merged: Env | null = null;
  let blocked: string | null = null;
  if (!kv) blocked = "no store to read the desk's settings and the journal limits from: no new entry";
  else {
    const desk = await fetchDeskSettings(kv, secrets);
    if (!desk.readable) blocked = `desk ${desk.note}: no new entry without knowing whether the desk is paused`;
    else merged = mergeSettings(env, desk.env);
  }
  // The server's own env stands in for the profile's figures when the desk's could not be read; the block refuses anyway.
  const e = merged ?? env;
  let limits: RiskProfile["journal"];
  if (kv) {
    try {
      limits = (await readLimits(kv, null, now)).limits;
    } catch (err) {
      blocked ??= `journal limits not readable (${scrub(err instanceof Error ? err.message : String(err))}): no new entry`;
    }
  }
  const rc = riskConfigFromEnv(e);
  const switches = switchesFromEnv(e);
  const gc = guardConfig(env);
  const envDaily = pct(e.PROPR_DAILY_LOSS_PCT) != null ? rc.dailyLossPct : null;
  const envDd = pct(e.PROPR_MAX_DRAWDOWN_PCT) != null ? rc.maxDrawdownPct : null;
  const profileFor: ProfileFor = (a) => {
    const base = profileOf(a, switches);
    const R = a.rules;
    // The account's own rules stand unless the env names a tighter figure.
    const daily = envDaily == null ? R.dailyLossPct : Math.min(R.dailyLossPct, envDaily);
    // PROPR_MAX_DRAWDOWN_PCT is a floor for Propr's accounts. Your own Hyperliquid account has none.
    const dd = envDd == null || a.platform === "hyperliquid" ? R.maxDdPct : Math.min(R.maxDdPct, envDd);
    // The defaults' journal block and locks are dropped: the stored limits stand, or nothing (blocked).
    const { locks: _off, journal: _default, ...rest } = base;
    const minStopAtr = deskGuard(e, "DESK_MIN_STOP_ATR", 0.5, 10);
    const maxStopPct = deskGuard(e, "DESK_MAX_STOP_PCT", 1, 30);
    const maxEntryAwayPct = deskGuard(e, "DESK_MAX_ENTRY_AWAY_PCT", 0.5, 20);
    const desk = rest.desk ? { ...rest.desk, ...(minStopAtr != null ? { minStopAtr } : {}), ...(maxStopPct != null ? { maxStopPct } : {}), ...(maxEntryAwayPct != null ? { maxEntryAwayPct } : {}) } : undefined;
    const guarded = gc.mode === "live" && a.platform === "propr" && limits ? limits : null;
    return {
      ...rest,
      ...(guarded
        ? {
            locks: { maxEntriesPerDay: gc.maxEntries, maxLossesPerDay: guarded.dayLosses, cooldownMin: guarded.cooldownMin, coinCooldownMin: guarded.coinCooldownHours * 60 },
            guard: { riskPct: guarded.riskPropr, roomLosses: gc.roomLosses, probation: gc.probationMin != null },
          }
        : {}),
      ...(desk ? { desk } : {}),
      exec: { ...execLimitsOf(rc.exec), dailyLossPct: daily, maxDrawdownPct: dd },
      api: { ...apiLimitsOf(rc), dailyLossPct: daily, maxDrawdownPct: dd },
      ...(limits ? { journal: limits } : {}),
      ...(blocked ? { blocked } : {}),
    };
  };
  return { profileFor, env: merged, blocked };
}
