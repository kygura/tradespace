// The journal on several Propr accounts: each one's rows, balance and closes are its own.
import { describe, expect, test } from "bun:test";
import { createApp, type AppDeps } from "../src/journal/app.ts";
import { computeRows, computeStats, gateCheck, type ProprLive, type Trade } from "../src/journal/engine.ts";
import { ACCOUNT_DEFAULT } from "../src/journal/firms.ts";
import { LIMITS_DEFAULT as G } from "../src/journal/limits.ts";
import { readPropr, type LivePosition, type ProprRead, type ProprReads } from "../src/journal/propr-sync.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

/** No network: the desk's account list is not what these tests read. */
const noAccounts = () => ({ accounts: [], error: null });

const A = "urn:prp-account:AAAA1111";
const B = "urn:prp-account:BBBB2222";
const now = () => Date.now();
const iso = (t: number) => new Date(t).toISOString();
const live = (id: string, size: number, o: Partial<ProprLive> = {}): ProprLive => ({ readAt: iso(now()), accountId: id, startingBalance: size, balance: size, equity: size, dayStartBalance: size, openRiskUsd: 0, unprotected: [], firmLeverage: null, ...o });
// The same key on both accounts: Propr's fallback key is coin:side, so the key alone must never match a row.
const pos = (o: Partial<LivePosition> = {}): LivePosition => ({ key: "ETH:long", coin: "ETH", side: "long", qty: 1, entry: 2_000, mark: 2_000, stop: 1_950, target: 2_200, opened: iso(now() - 3_600_000), ...o });
const read = (id: string, size: number, positions: LivePosition[] = [], fills: ProprRead["fills"] = []): ProprRead => ({ live: live(id, size), positions, fills });
const reads = (accounts: ProprRead[], o: Partial<ProprReads> = {}): ProprReads => ({ accounts, errors: [], gone: [], ...o });
const row = (o: Partial<Trade> = {}): Trade => ({ id: "t1", account: "propr", pair: "ETH", side: "long", order: null, entry: 2_000, stop: 1_950, target: 2_200, risk_pct: 0.5, leverage: null, status: "open", exit: null, result_pct: null, opened: iso(now() - 3_600_000), closed: null, source: "propr", propr_key: "ETH:long", line: "", note: "", gate: null, ...o });
const loss = [{ base: "ETH", price: "1950", quantity: "1", realizedPnl: "-50", fee: "0", executedAt: iso(now() - 1_000) }];

function desk() {
  const journal = new Journal(new MemoryKv());
  let next: ProprReads | Error = reads([]);
  const asked: Array<{ prefer: unknown; owners: unknown }> = [];
  const readProprFn = (async (_e: unknown, _n: number, _s: unknown, _f: unknown, prefer: unknown, owners: unknown) => {
    asked.push({ prefer, owners });
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as AppDeps["readProprFn"];
  const app = createApp({ env: { PROPR_API_KEY: "k" }, journal, deskAccounts: noAccounts, readRegimeFn: async (_e, n) => ({ at: n, m: null, error: "offline" }), waitMs: 2000, readProprFn });
  const sync = async (r: ProprReads | Error) => {
    next = r;
    const res = await app(new Request("https://j.example/api/propr/sync", { method: "POST", headers: { origin: "https://j.example" } }));
    return (await res.json()).state;
  };
  return { journal, sync, asked, trades: async () => (await journal.read()).trades };
}

describe("the sync over several Propr accounts", () => {
  test("the same coin and key on two accounts are two rows, each sized on its own account, and every balance is kept", async () => {
    const d = desk();
    const st = await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [pos()])]));
    const t = await d.trades();
    expect(t.map((x) => [x.propr_account, x.propr_size, x.risk_pct])).toEqual([[A, 10_000, 0.5], [B, 25_000, 0.2]]);
    expect(st.propr.accounts.map((a: any) => [a.accountId, a.primary, a.live.balance])).toEqual([[A, true, 10_000], [B, false, 25_000]]);
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [pos()])]));
    expect(await d.trades()).toHaveLength(2);
  });

  test("a close on one account closes that row only, with a result on its own size", async () => {
    const d = desk();
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [pos()])]));
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [], loss)]));
    const [a, b] = await d.trades();
    expect(a!.status).toBe("open");
    expect([b!.status, b!.result_pct]).toEqual(["closed", -0.2]);
    const rows = computeRows({ ...(await d.journal.read()) }, G);
    expect(rows.find((r) => r.propr_account === B)!.pnl_usd).toBe(-50);
  });

  test("an account that cannot be read keeps its rows and last balance; the others still sync", async () => {
    const d = desk();
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [pos()])]));
    const st = await d.sync(reads([read(B, 25_000, [], loss)], { errors: [{ accountId: A, error: "Propr is down" }] }));
    expect((await d.trades()).map((t) => t.status)).toEqual(["open", "closed"]);
    expect(st.propr.error).toBe("Propr is down");
    expect(st.propr.live.accountId).toBe(A); // the primary does not jump to the other account
    expect(st.propr.accounts.find((x: any) => x.accountId === A)).toMatchObject({ error: "Propr is down", live: { balance: 10_000 } });
    await d.sync(new Error("no active Propr account"));
    expect((await d.trades()).map((t) => t.status)).toEqual(["open", "closed"]);
  });

  test("rows from before the tags belong to the account mirrored so far, and get its tag", async () => {
    const d = desk();
    await d.sync(reads([read(A, 10_000)]));
    await d.journal.update((j) => void j.trades.push(row()));
    // B is listed first and holds the same key: the old row is A's all the same.
    await d.sync(reads([read(B, 25_000, [pos()]), read(A, 10_000, [pos()])]));
    expect(d.asked.at(-1)).toEqual({ prefer: A, owners: [A] });
    const t = await d.trades();
    expect(t.find((x) => x.id === "t1")!.propr_account).toBe(A);
    expect(t.map((x) => x.propr_account).sort()).toEqual([A, B]);
  });

  test("an account that is no longer active has its open rows closed from its own fills, and the next one becomes primary", async () => {
    const d = desk();
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000, [pos()])]));
    const st = await d.sync(reads([read(B, 25_000, [pos()])], { gone: [{ accountId: A, fills: loss }] }));
    const [a, b] = await d.trades();
    expect([a!.status, a!.result_pct, b!.status]).toEqual(["closed", -0.5, "open"]);
    expect(st.propr.live.accountId).toBe(B);
  });
  test("when those fills cannot be read, the rows wait for a read that has them", async () => {
    const d = desk();
    await d.sync(reads([read(A, 10_000, [pos()]), read(B, 25_000)]));
    await d.sync(reads([read(B, 25_000)], { gone: [{ accountId: A, fills: null }] }));
    expect((await d.trades())[0]!.status).toBe("open");
    await d.sync(reads([read(B, 25_000)], { gone: [{ accountId: A, fills: loss }] }));
    expect([(await d.trades())[0]!.status, (await d.trades())[0]!.result_pct]).toEqual(["closed", -0.5]);
  });
  test("readPropr tells a failed read of them from an account Propr no longer serves", async () => {
    for (const [status, want] of [[503, null], [404, []]] as const) {
      const f = (async (u: string) => {
        const p = new URL(u).pathname;
        if (p.includes("/old/")) return Response.json({}, { status });
        if (p.endsWith("/challenge-attempts")) return Response.json({ data: [{ accountId: "new", status: "active", initialBalance: 5_000 }] });
        if (p.endsWith("/accounts/new")) return Response.json({ balance: 5_000 });
        return Response.json({ data: [] });
      }) as unknown as typeof fetch;
      expect((await readPropr({ PROPR_API_KEY: "k" }, now(), undefined, f, null, ["old"])).gone).toEqual([{ accountId: "old", fills: want as never }]);
    }
  });
});

describe("the journal's figures over several Propr accounts", () => {
  const j = (trades: Trade[]) => ({ accounts: structuredClone(ACCOUNT_DEFAULT), trades, payouts: [] });
  test("another account's losses and open risk stay out of the primary's room, and count in the total", () => {
    const closed = { status: "closed" as const, exit: 1_950, closed: iso(now() - 1_000) };
    const d = j([row({ id: "a", propr_account: A, propr_size: 10_000 }), row({ id: "b", propr_account: B, propr_size: 25_000, result_pct: -1, ...closed })]);
    const rows = computeRows(d, G);
    const s = computeStats(d, rows, G, now(), live(A, 10_000));
    expect([s.propr.open_risk, s.propr.today_losses]).toEqual([0.5, 0]);
    expect(s.all.pnl_usd).toBe(-250);
    expect(computeStats(d, rows, G, now(), live(B, 25_000)).propr.today_losses).toBe(1);
  });
  test("opposite sides on two Propr accounts are blocked as they are across firms", () => {
    const d = j([row({ propr_account: A })]);
    const rows = computeRows(d, G);
    const gate = (proprId: string) => gateCheck({ account: "propr", pair: "ETH", side: "short", entry: 2_000, stop: 2_050, target: 1_800, risk_pct: null, leverage: null }, { rows, stats: computeStats(d, rows, G, now(), null, proprId), G, now: now(), regime: null, propr: null, proprId }).per.propr.blocks.join();
    expect(gate(B)).toContain("offsets your open ETH long");
    expect(gate(A)).not.toContain("offsets");
  });
});
