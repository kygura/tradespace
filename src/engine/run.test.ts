// runIntent's request shape (src/engine/run.ts): which accounts, preview, the mode cap, the requested caps, and the
// decision every outcome carries. Stubs only: no network, no env, no disk.
import { describe, expect, test } from "bun:test";
import type { AccountsRead, ManualEntry } from "../desk/accounts.ts";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
import { rulesFor } from "../desk/rules.ts";
import type { DeskAccount } from "../desk/types.ts";
import { ProposalStore } from "../exec/approvals.ts";
import { MemoryKv } from "../journal/store.ts";
import { engineRequests } from "./orders.ts";
import { ENGINE_LOG_KEY } from "./executor.ts";
import { lastKey } from "./fresh.ts";
import { setMode } from "./modes.ts";
import type { StateDeps } from "./readers/accounts.ts";
import type { ProprSource } from "./readers/index.ts";
import { runIntent } from "./run.ts";
import type { Intent } from "./index.ts";
import type { OrderPort } from "./executor.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const LIVE = { TRADING_ENABLED: "true" };
const PA = "urn:prp-account:aaaa0001";
const PB = "urn:prp-account:bbbb0002";
const A = "propr-aaaa0001";
const B = "propr-bbbb0002";
const M = "breakout-10k-pro";

const proprAcct = (id: string, pid: string, o: Partial<DeskAccount> = {}): DeskAccount => ({
  id, label: `Propr 10K Classic (${id.slice(-8)})`, platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval",
  rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: pid, ...o,
});
const manualAcct = (o: Partial<DeskAccount> = {}): DeskAccount => ({
  id: M, label: "Breakout 10K Pro", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval",
  rules: rulesFor("breakout", "pro", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, ...o,
});
const intent = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });

type Row = Record<string, unknown>;
/** Two Propr accounts; `aShort` gives A an open, stopped BTC short. */
function venue(o: { aShort?: boolean; down?: Set<string> } = {}) {
  const down = o.down ?? new Set<string>();
  const short: Row = { positionId: "p1", base: "BTC", positionSide: "short", quantity: "0.01", entryPrice: "100000", markPrice: "100000", status: "open" };
  const stop: Row = { orderId: "s1", base: "BTC", positionSide: "short", positionId: "p1", type: "stop_market", triggerPrice: "101000", quantity: "0.01", reduceOnly: true, status: "open" };
  const src: ProprSource = {
    activeAttempts: async () => [{ accountId: PA, status: "active", initialBalance: 10_000 }, { accountId: PB, status: "active", initialBalance: 10_000 }],
    account: async (id) => {
      if (down.has(id)) throw new Error("Propr is down");
      return { balance: 10_000, totalUnrealizedPnl: 0 };
    },
    positions: async (id) => ((o.aShort && id === PA ? [short] : []) as never),
    orders: async (id) => (o.aShort && id === PA ? [stop] : []),
    trades: async () => [] as never,
  };
  return src;
}
const listAccounts = (accounts: DeskAccount[], manual: ManualEntry[] = []) => async (): Promise<AccountsRead> => ({ accounts, manual, notes: [], error: null, at: new Date(NOW).toISOString() });
const entryOf = (a: DeskAccount): ManualEntry => ({ id: a.id, label: a.label, platform: a.platform, size: a.size, status: a.status });

function client() {
  const calls = { create: [] as Array<{ accountId: string; orders: Row[] }>, cancelled: [] as string[] };
  let seq = 0;
  const c = {
    createOrders: async (accountId: string, body: { orders: Row[] }) => {
      calls.create.push({ accountId, orders: body.orders });
      return body.orders.map((x) => ({ orderId: `o${++seq}`, intentId: x.intentId, type: x.type, status: "open" }));
    },
    orders: async () => [],
    marginConfig: async () => ({ configId: "cfg", leverage: "7", marginMode: "cross" }),
    setLeverage: async () => ({}),
    cancelOrder: async (_a: string, id: string) => (calls.cancelled.push(id), true),
  };
  return { port: c as unknown as OrderPort, calls };
}

async function setup(o: { modes?: Record<string, "approve" | "auto">; accounts?: DeskAccount[]; manual?: ManualEntry[]; aShort?: boolean; down?: string[] } = {}) {
  const kv = new MemoryKv();
  for (const [id, m] of Object.entries((o.modes ?? { [A]: "auto", [B]: "auto", [M]: "auto" }) as Record<string, "approve" | "auto">)) await setMode(kv, NOW, id, m);
  const accounts = o.accounts ?? [proprAcct(A, PA), proprAcct(B, PB)];
  const state: StateDeps = { accounts: listAccounts(accounts, o.manual ?? []), propr: venue({ aShort: o.aShort, down: new Set(o.down ?? []) }), kv, switches: { tradingEnabled: true, killed: false } };
  const c = client();
  const sent: string[] = [];
  const manual = async (t: { id: string }) => (sent.push(t.id), { status: "sent", detail: `${t.id}: sent` });
  return { kv, state, c, sent, deps: { state, env: LIVE, kv, client: c.port, manual, now: () => NOW } };
}

describe("which accounts", () => {
  test("absent: every active account; named: only those, and the others are not touched", async () => {
    const t = await setup();
    const all = await runIntent(intent(), t.deps);
    expect(all.map((x) => [x.accountId, x.result?.status])).toEqual([[A, "placed"], [B, "placed"]]);
    const t3 = await setup();
    const named = await runIntent(intent({ accounts: [B] }), t3.deps);
    expect(named.map((x) => [x.accountId, x.result?.status])).toEqual([[B, "placed"]]);
    expect(t3.c.calls.create.every((x) => x.accountId === PB)).toBe(true);
    expect(t3.c.calls.create.length).toBeGreaterThan(0);
  });
  test("an unknown id, an inactive one, a breached one and an unreadable one are each reported with a reason, never dropped", async () => {
    const off = proprAcct("propr-cccc0003", "urn:prp-account:cccc0003", { enabled: false });
    const breached = manualAcct({ status: "breached" });
    const t = await setup({ accounts: [proprAcct(A, PA), proprAcct(B, PB), off], manual: [entryOf(breached)], down: [PB] });
    const out = await runIntent(intent({ accounts: ["nope", "propr-cccc0003", M, B, A] }), t.deps);
    expect(out.map((x) => x.accountId)).toEqual(["nope", "propr-cccc0003", M, B, A]);
    expect(out[0]!.skipped).toContain("unknown account id");
    expect(out[1]!.skipped).toContain("not tradable (not active)");
    expect(out[2]!.skipped).toContain("breached");
    expect(out[3]!.unreadable).toContain("no last good snapshot");
    expect(out[4]!.result?.status).toBe("placed");
    // Only A was sent to.
    expect(new Set(t.c.calls.create.map((x) => x.accountId))).toEqual(new Set([PA]));
  });
  test("a breached hand-listed account named by id says it is breached", async () => {
    const t = await setup({ manual: [entryOf(manualAcct({ status: "breached" }))] });
    const out = await runIntent(intent({ accounts: [M] }), t.deps);
    expect(out[0]).toMatchObject({ accountId: M, skipped: expect.stringContaining("breached") });
  });
  test("a listed account that is not tradable is never decided on its old snapshot", async () => {
    const t = await setup();
    await runIntent(intent({ accounts: [A] }), t.deps, { preview: true });
    // A is disabled now, and its mode is still stored: it must not come back from the last-good cache.
    const t2 = { ...t.deps, state: { ...t.state, accounts: listAccounts([proprAcct(A, PA, { enabled: false }), proprAcct(B, PB)]) } };
    const out = await runIntent(intent({ accounts: [A] }), t2);
    expect(out[0]).toMatchObject({ accountId: A, skipped: expect.stringContaining("not tradable") });
    expect(t.c.calls.create).toHaveLength(0);
  });
  test("an empty accounts list is an error, not 'all': nothing is read as a send, nothing is sent", async () => {
    const t = await setup();
    const out = await runIntent(intent({ accounts: [] }), t.deps);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ accountId: "*", rejected: [expect.stringContaining("empty list")] });
    expect(t.c.calls.create).toHaveLength(0);
    expect(await t.kv.get(ENGINE_LOG_KEY)).toBeNull();
  });
  test("the cross-account checks still see every account when the intent names one: a hedge on an unnamed account refuses", async () => {
    const t = await setup({ aShort: true });
    const out = await runIntent(intent({ accounts: [B] }), t.deps);
    expect(out).toHaveLength(1);
    expect(out[0]!.rejected!.join()).toContain(`hedge_ban: hedge ban: ${A} holds short BTC`);
    expect(t.c.calls.create).toHaveLength(0);
  });
});

describe("every outcome carries its decision", () => {
  test("accepted and rejected both: sizing, checks and warnings, for the caller to render", async () => {
    const t = await setup({ aShort: true });
    const out = await runIntent(intent(), t.deps, { preview: true });
    const [a, b] = out;
    expect(a!.decision).toMatchObject({ accepted: false, accountId: A });
    expect(a!.rejected).toEqual((a!.decision as { reasons: string[] }).reasons);
    expect(b!.decision).toMatchObject({ accepted: false, accountId: B });
    const ok = await setup();
    const o2 = await runIntent(intent(), ok.deps);
    const d = o2[0]!.decision!;
    expect(d.accepted).toBe(true);
    if (d.accepted) expect([d.qty > 0, d.checks.length > 10, Array.isArray(d.warnings), d.budgetSource]).toEqual([true, true, true, expect.any(String)]);
    expect(o2[0]).toMatchObject({ label: expect.stringContaining("Propr"), mode: "auto", figures: { source: "propr", equity: 10_000, balance: 10_000 } });
  });
});

describe("preview", () => {
  test("reads and evaluates only: no send, no engine:log, no proposal, the last-good cache aside; and returns the exact requests", async () => {
    const t = await setup({ modes: { [A]: "auto", [B]: "approve" } });
    const out = await runIntent(intent(), t.deps, { preview: true });
    expect(t.c.calls.create).toHaveLength(0);
    expect(await t.kv.get(ENGINE_LOG_KEY)).toBeNull();
    expect(await new ProposalStore(t.kv).list(NOW)).toEqual([]);
    expect(await t.kv.get(lastKey(A))).toMatchObject({ at: NOW }); // the normal last-good cache
    for (const x of out) {
      expect(x).toMatchObject({ preview: true });
      expect(x.result).toBeUndefined();
      const d = x.decision!;
      if (!d.accepted) throw new Error("expected accepted");
      const pid = x.accountId === A ? PA : PB;
      expect(x.requests).toEqual(engineRequests(d, intent(), pid, NOW));
      expect(x.requests![0]!.orders[0]!.accountId).toBe(pid);
    }
  });
  test("a hand-listed account gets its ticket, not Propr requests; a refused one has its decision and neither", async () => {
    const t = await setup({ accounts: [proprAcct(A, PA), manualAcct()] });
    const out = await runIntent(intent(), t.deps, { preview: true });
    expect(out[0]!.requests).toHaveLength(1);
    expect(out[1]!.requests).toBeUndefined();
    expect(out[1]!.ticket).toMatchObject({ accountId: M, qty: expect.any(Number) });
    expect(t.sent).toEqual([]);
    const hedged = await setup({ accounts: [proprAcct(A, PA), proprAcct(B, PB)], aShort: true });
    const [a, b] = await runIntent(intent(), hedged.deps, { preview: true });
    expect([a!.decision!.accepted, a!.requests, a!.ticket, a!.preview]).toEqual([false, undefined, undefined, true]);
    expect(b!.decision!.accepted).toBe(false);
  });
  test("the same run without preview does send (the control)", async () => {
    const t = await setup();
    await runIntent(intent(), t.deps);
    expect(t.c.calls.create.length).toBeGreaterThan(0);
    expect(await t.kv.get(ENGINE_LOG_KEY)).not.toBeNull();
  });
});

describe("maxMode", () => {
  test("auto becomes approve: the proposal is queued and nothing is sent; the decision shows the capped mode", async () => {
    const t = await setup({ modes: { [A]: "auto" }, accounts: [proprAcct(A, PA)] });
    const out = await runIntent(intent(), t.deps, { maxMode: "approve" });
    expect(out[0]).toMatchObject({ mode: "approve", result: { status: "proposed", mode: "approve" } });
    expect(out[0]!.decision).toMatchObject({ mode: "approve", action: "propose" });
    expect(t.c.calls.create).toHaveLength(0);
    expect(await new ProposalStore(t.kv).list(NOW)).toHaveLength(1);
  });
  test("it never raises a mode: dry stays dry under approve or auto, approve stays approve under auto", async () => {
    const t = await setup({ modes: { [B]: "approve" }, accounts: [proprAcct(A, PA), proprAcct(B, PB)] });
    for (const max of ["approve", "auto"] as const) {
      const out = await runIntent(intent(), t.deps, { maxMode: max, preview: true });
      expect(out.map((x) => x.mode)).toEqual(["dry", "approve"]);
    }
    const dry = await runIntent(intent({ accounts: [A] }), t.deps, { maxMode: "auto" });
    expect(dry[0]!.result).toMatchObject({ status: "dry_run", mode: "dry" });
    expect(t.c.calls.create).toHaveLength(0);
  });
  test("maxMode dry holds even an auto account to dry", async () => {
    const t = await setup({ accounts: [proprAcct(A, PA)] });
    const out = await runIntent(intent(), t.deps, { maxMode: "dry" });
    expect(out[0]!.result).toMatchObject({ status: "dry_run", mode: "dry" });
    expect(t.c.calls.create).toHaveLength(0);
  });
});

describe("requested caps only ever lower the size, and the tightest is named", () => {
  const sized = async (o: Partial<Intent>) => {
    const t = await setup({ accounts: [proprAcct(A, PA)] });
    const out = await runIntent(intent(o), t.deps, { preview: true });
    return out[0]!;
  };
  const base = async () => {
    const x = await sized({});
    const d = x.decision!;
    if (!d.accepted) throw new Error(d.reasons.join());
    return d;
  };
  test("a % cap tighter than every limit wins, and is the named source", async () => {
    const b = await base();
    const x = await sized({ riskCap: { pct: 0.1 } });
    const d = x.decision!;
    if (!d.accepted) throw new Error(d.reasons.join());
    expect(d.budgetSource).toBe("requested %");
    expect(d.riskUsd).toBeLessThan(b.riskUsd);
    expect(d.riskUsd).toBeLessThanOrEqual(10.01);
    expect(d.checks.find((c) => c.name === "max_risk_per_trade")!.source).toBe("requested %");
  });
  test("a $ cap likewise; with both the tighter wins", async () => {
    const x = await sized({ riskCap: { usd: 12 } });
    const d = x.decision!;
    if (!d.accepted) throw new Error(d.reasons.join());
    expect([d.budgetSource, d.riskUsd <= 12.01]).toEqual(["requested $", true]);
    const both = (await sized({ riskCap: { pct: 0.05, usd: 12 } })).decision!;
    if (!both.accepted) throw new Error(both.reasons.join());
    expect(both.budgetSource).toBe("requested %");
    const both2 = (await sized({ riskCap: { pct: 0.4, usd: 8 } })).decision!;
    if (!both2.accepted) throw new Error(both2.reasons.join());
    expect(both2.budgetSource).toBe("requested $");
  });
  test("a cap looser than the profile changes nothing: it can only lower", async () => {
    const b = await base();
    const d = (await sized({ riskCap: { pct: 2, usd: 5_000 } })).decision!;
    if (!d.accepted) throw new Error(d.reasons.join());
    expect([d.riskUsd, d.budgetSource]).toEqual([b.riskUsd, b.budgetSource]);
  });
  test("the same cap applies to every account (per account, not split)", async () => {
    const t = await setup();
    const out = await runIntent(intent({ riskCap: { usd: 12 } }), t.deps, { preview: true });
    const risks = out.map((x) => (x.decision!.accepted ? x.decision!.riskUsd : -1));
    expect(risks.every((r) => r > 0 && r <= 12.01)).toBe(true);
    expect(risks[0]).toBe(risks[1]!);
  });
  test("a requested leverage lowers the notional ceiling and is named", async () => {
    const x = await sized({ maxLeverage: 0.5, stop: 99_500, entry: 100_000, targets: [101_500], market: { mid: 100_200, atr1h: 50, szDecimals: 5 } });
    const d = x.decision!;
    if (!d.accepted) throw new Error(d.reasons.join());
    expect([d.sizedBy, d.leverage <= 0.5 + 1e-6]).toEqual(["ceiling", true]);
    expect(d.checks.find((c) => c.name === "leverage_cap")!.source).toBe("requested leverage");
  });
  test("a cap that is not a positive number is refused, not ignored", async () => {
    for (const o of [{ riskCap: { pct: 0 } }, { riskCap: { usd: -3 } }, { maxLeverage: 0 }] as Partial<Intent>[]) {
      const x = await sized(o);
      expect(x.decision!.accepted).toBe(false);
      expect(x.rejected!.join()).toMatch(/riskCap|maxLeverage/);
    }
  });
});

describe("a stop at a cluster", () => {
  const WHY = "the sweep of this pocket is the trade";
  const c = { priceLo: 98_400, priceHi: 98_600, distancePct: 1.7, notionalUsd: 20e6 };
  const clustered = async (at = NOW) => {
    const t = await setup({ modes: { [A]: "auto", [B]: "approve" } });
    await t.kv.set("stops:latest", { coins: [], liq: [{ coin: "BTC", at: new Date(at).toISOString(), coverage: 0.5, positions: 9, trackedUsd: 1, long: c, biggestLong: c, short: null, biggestShort: null }] });
    return t;
  };
  test("auto refuses and sends nothing, approve still queues it with the warning", async () => {
    const t = await clustered();
    const [a, b] = await runIntent(intent(), t.deps);
    expect(a!.rejected!.join()).toMatch(/98400-98600.*clear of it is under 98340/);
    expect(t.c.calls.create).toHaveLength(0);
    expect(b!.result?.status).toBe("proposed");
    expect(b!.decision?.accepted && b!.decision.warnings.join()).toContain("clear of it is under 98340");
  });
  test("a preview says what auto would do; judged as sent, it is refused there too", async () => {
    const t = await clustered();
    const [a] = await runIntent(intent({ accounts: [A] }), t.deps, { preview: true });
    expect(a!.decision?.accepted && a!.decision.warnings.join()).toContain("an account on auto refuses this entry");
    expect((await runIntent(intent({ accounts: [A] }), t.deps, { preview: true, asSent: true }))[0]!.rejected!.join()).toContain("stop_and_entry_vs_clusters");
  });
  test("with its reason auto sends it, and the reason is on the decision", async () => {
    const t = await clustered();
    const [a] = await runIntent(intent({ accounts: [A], stopAtCluster: { at: 98_500, why: WHY } }), t.deps);
    expect(a!.result?.status).toBe("placed");
    expect(a!.decision?.accepted && a!.decision.warnings.join()).toContain(WHY);
  });
  test("a map that is too old does not block", async () => {
    const t = await clustered(NOW - 48 * 3_600_000);
    expect((await runIntent(intent({ accounts: [A] }), t.deps))[0]!.result?.status).toBe("placed");
  });
});
