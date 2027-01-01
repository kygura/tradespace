// The execution engine: one intent, sized and checked per account. Pure: `now` is an input, nothing is read or sent.
import { runChecks } from "./checks.ts";
import { sizeIntent } from "./size.ts";
import type { AccountSnapshot, Action, CheckResult, Decision, Intent, RiskProfile, Sizing } from "./types.ts";

const ACTION: Record<AccountSnapshot["mode"], Action> = { dry: "dry_run", approve: "propose", auto: "send" };

/** The account with every coin that is the intent's own, whatever its case, spelled as the intent spells it. The readers
 * give coins in capitals, an intent can carry a dex prefix (xyz:TSLA): a check that compares them must not miss one. */
function inWordsOf(coin: string, a: AccountSnapshot): AccountSnapshot {
  const c = coin.toUpperCase();
  const as = (x: string) => (x.toUpperCase() === c ? coin : x);
  const all = <T extends { coin: string }>(xs: T[]): T[] => xs.map((x) => ({ ...x, coin: as(x.coin) }));
  return { ...a, positions: all(a.positions), working: a.working.map(as), losses: all(a.losses), ...(a.resting ? { resting: all(a.resting) } : {}) };
}

const line = (c: CheckResult) => `${c.name}: ${c.detail}`;

/** Size `intent` for one account under its profile and run every check. Accepted only when no check fails.
 * `peers` are the desk's other accounts (hedge ban, one alt at a time, coin cooldown across accounts). */
export function evaluate(asked: Intent, read: AccountSnapshot, profile: RiskProfile, now: number, others: AccountSnapshot[] = []): Decision {
  const account = inWordsOf(asked.coin, read);
  const peers = others.map((x) => inWordsOf(asked.coin, x));
  // An algo that waits for a price is judged at that price: it is checked again, at the market, when it gets there.
  const at = asked.algo?.trigger?.px;
  const intent: Intent = at == null ? asked : { ...asked, market: { ...asked.market, mid: at } };
  const sizing: Sizing = sizeIntent(intent, account, profile);
  const checks = runChecks({ intent, account, profile, now, sizing, peers: peers.filter((x) => x.id !== account.id) });
  const failed = checks.filter((c) => !c.ok);
  if (failed.length || !sizing.ok) {
    return { accepted: false, accountId: account.id, mode: account.mode, coin: intent.coin, side: intent.side, skipped: false, reasons: failed.map(line), failed, checks, sizing: sizing.legs.length ? sizing : null };
  }
  const room = checks.find((c) => c.name === "daily_loss_room");
  const floor = checks.find((c) => c.name === "drawdown_floor_room");
  return {
    accepted: true,
    accountId: account.id,
    mode: account.mode,
    action: ACTION[account.mode],
    coin: intent.coin,
    side: intent.side,
    legs: sizing.legs,
    qty: sizing.qty,
    avgEntry: sizing.avgEntry,
    stop: sizing.stop,
    targets: sizing.targets,
    notionalUsd: sizing.notionalUsd,
    riskUsd: sizing.riskUsd,
    riskPct: sizing.riskPct,
    worstLossUsd: sizing.worstLossUsd,
    leverage: sizing.leverage,
    setLeverage: sizing.setLeverage,
    rr: sizing.rr,
    sizedBy: sizing.sizedBy,
    budgetUsd: sizing.budgetUsd,
    budgetSource: sizing.budgetSource,
    roomAfter: { dailyUsd: Math.round(room?.value ?? 0), floorUsd: Math.round(floor?.value ?? 0) },
    shrink: sizing.shrink,
    checks,
    warnings: [...sizing.warnings, ...checks.flatMap((c) => (c.note ? [c.note] : []))],
  };
}

/** One decision per account, in the accounts' order. An account that is not active is skipped and says why. Profiles
 * come as a map by account id (a "*" entry is the fallback) or a function; an account with none is refused, never
 * sized on a guess. */
export function evaluateAll(intent: Intent, accounts: AccountSnapshot[], profiles: Record<string, RiskProfile> | ((a: AccountSnapshot) => RiskProfile | undefined), now: number): Decision[] {
  const pick = (a: AccountSnapshot) => (typeof profiles === "function" ? profiles(a) : (profiles[a.id] ?? profiles["*"]));
  return accounts.map((a): Decision => {
    const rejected = (name: string, detail: string): Decision => {
      const c: CheckResult = { name, ok: false, detail, limit: null, value: null };
      return { accepted: false, accountId: a.id, mode: a.mode, coin: intent.coin, side: intent.side, skipped: true, reasons: [`${name}: ${detail}`], failed: [c], checks: [c], sizing: null };
    };
    if (!a.active) return rejected("account_active", `${a.id} is not active: it is not sized`);
    const p = pick(a);
    if (!p) return rejected("risk_profile", `no risk profile for ${a.id}: not sized`);
    return evaluate(intent, a, p, now, accounts);
  });
}
