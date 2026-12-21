// Sizing inside the lock: two entries at once on one account, the same intent twice, a failing last read, the entry lock
// across accounts. A mutable venue: what the client sends is what the next read of the account shows.
import { describe, expect, test } from "bun:test";
import { evaluate } from "./engine.ts";
import { executeDecision } from "./executor.ts";
import { resolveAccounts } from "./fresh.ts";
import { redecider } from "./redecide.ts";
import { runIntent } from "./run.ts";
import type { Intent } from "./index.ts";
import { A, B, BTC, ETH, LIVE, NOW, PA, PB, setup } from "./venue.fixture.ts";

const CAP = 100; // the journal's open-risk cap: 1% of the 10K account

describe("sizing inside the lock", () => {
  // SOL rests with $30 of risk: $70 of room is left, BTC alone ($44.67) and ETH alone ($47.47) each fit, both do not.
  const withRoom = async (o: { delay?: number; accounts?: Array<[string, string]> } = {}) => {
    const t = await setup({ delay: 5, ...o });
    t.v.seed(PA, "SOL", 100, 90, 3);
    return t;
  };
  const sentRisk = (t: Awaited<ReturnType<typeof setup>>) => t.v.riskOf(PA);

  test("two coins at once on one account, each fits alone and not together: one sends, the other is resized or refused", async () => {
    const t = await withRoom();
    const [x, y] = await Promise.all([runIntent(BTC(), t.deps), runIntent(ETH(), t.deps)]);
    const both = [x[0]!, y[0]!];
    expect(both.filter((o) => o.result?.status === "placed").length).toBeGreaterThanOrEqual(1);
    expect(sentRisk(t)).toBeLessThanOrEqual(CAP + 0.01);
    // The one that did not get its full size says so: refused, or sent smaller than it was alone.
    const alone = { BTC: 44.67, ETH: 47.47 };
    for (const o of both) {
      const coin = o.decision!.coin as "BTC" | "ETH";
      if (o.result?.status === "placed") expect(o.decision!.accepted && o.decision!.riskUsd).toBeLessThanOrEqual(alone[coin] + 0.01);
    }
    expect(both.some((o) => o.result?.status !== "placed" || (o.decision!.accepted && o.decision!.riskUsd < alone[o.decision!.coin as "BTC" | "ETH"] - 0.01))).toBe(true);
  });

  test("the executor decides again inside the lock: two decisions made before either sent, run together, do not both pass on the same room", async () => {
    const t = await withRoom();
    const { resolved } = await resolveAccounts(t.state, NOW);
    const r = resolved[0]!;
    if (!r.ok) throw new Error("unreadable");
    const decide = (i: Intent) => {
      const d = evaluate(i, r.snapshot, r.profile, NOW);
      if (!d.accepted) throw new Error(d.reasons.join());
      return d;
    };
    const ctx = (i: Intent, withRecheck: boolean) => ({
      env: LIVE, kv: t.kv, now: () => NOW, intent: i, account: r.account, client: t.v.port,
      ...(withRecheck ? { redecide: redecider({ state: t.state, kv: t.kv, now: () => NOW }, { accountId: A, intent: async () => i, mode: (m) => m }) } : {}),
    });
    const [d1, d2] = [decide(BTC()), decide(ETH())];
    // Without it (the old way) both go out on the same room: over the cap.
    const old = await withRoom();
    await Promise.all([executeDecision(d1, { ...ctx(BTC(), false), kv: old.kv, client: old.v.port }), executeDecision(d2, { ...ctx(ETH(), false), kv: old.kv, client: old.v.port })]);
    expect(old.v.riskOf(PA)).toBeGreaterThan(CAP);
    // With it, the second is decided on what the first left.
    const [r1, r2] = await Promise.all([executeDecision(d1, ctx(BTC(), true)), executeDecision(d2, ctx(ETH(), true))]);
    expect(sentRisk(t)).toBeLessThanOrEqual(CAP + 0.01);
    expect([r1.status, r2.status]).toContain("placed");
    // The result carries the decision that was sent: its quantity is the one on the venue.
    for (const [res, coin] of [[r1, "BTC"], [r2, "ETH"]] as const) {
      if (res.status === "placed") {
        const sent = t.v.entries(PA).filter((e) => e.base === coin).reduce((q, e) => q + Number(e.quantity), 0);
        expect(res.decision?.accepted && res.decision.qty).toBeCloseTo(sent, 8);
      } else {
        expect(res.status).toBe("refused");
        expect(res.reasons.join()).toContain("checks now failing");
        expect(res.decision?.accepted).toBe(false);
        expect(t.v.entries(PA).some((e) => e.base === coin)).toBe(false);
      }
    }
  });

  test("the same decision twice, in the lock, sends once", async () => {
    const t = await withRoom();
    const { resolved } = await resolveAccounts(t.state, NOW);
    const r = resolved[0]!;
    if (!r.ok) throw new Error("unreadable");
    const d = evaluate(BTC(), r.snapshot, r.profile, NOW);
    if (!d.accepted) throw new Error("not accepted");
    const go = () => executeDecision(d, { env: LIVE, kv: t.kv, now: () => NOW, intent: BTC(), account: r.account, client: t.v.port, redecide: redecider({ state: t.state, kv: t.kv, now: () => NOW }, { accountId: A, intent: async () => BTC(), mode: (m) => m }) });
    const out = await Promise.all([go(), go()]);
    expect(out.map((x) => x.status).sort()).toEqual(["placed", "refused"]);
    expect(t.v.entries(PA).filter((e) => e.base === "BTC")).toHaveLength(1);
  });

  test("the same intent twice at once sends once", async () => {
    const t = await withRoom();
    const [x, y] = await Promise.all([runIntent(BTC(), t.deps), runIntent(BTC(), t.deps)]);
    // The second is refused where it is first evaluated (the first one's order rests on the coin by then), sending nothing.
    expect([x[0]!.result?.status ?? "refused", y[0]!.result?.status ?? "refused"].sort()).toEqual(["placed", "refused"]);
    expect([x[0]!, y[0]!].filter((o) => !o.result).every((o) => o.rejected?.join().includes("same_coin"))).toBe(true);
    expect(t.v.entries(PA).filter((e) => e.base === "BTC")).toHaveLength(1);
  });

  test("a failing read does not hide what this process just sent: the last good snapshot is counted up", async () => {
    const t = await withRoom();
    await resolveAccounts(t.state, NOW); // the last good snapshot, before anything of ours is out
    const first = await runIntent(BTC(), t.deps);
    expect(first[0]!.result?.status).toBe("placed");
    t.v.down.add(PA);
    const second = await runIntent(ETH(), t.deps);
    // On the plain old snapshot ETH would have had the full $70 room; BTC's order is counted, so it is resized or refused.
    expect(t.v.riskOf(PA)).toBeLessThanOrEqual(CAP + 0.01);
    if (second[0]!.result?.status === "placed") {
      expect(second[0]!.result.staleSnapshotAgeMs).toBe(0);
      expect((second[0]!.decision as { riskUsd: number }).riskUsd).toBeLessThan(47.47);
    } else expect(second[0]!.result?.status ?? "refused").toBe("refused");
  });

  test("one entry at a time across accounts: two intents on two accounts never send together", async () => {
    const t = await setup({ delay: 8, accounts: [[A, PA], [B, PB]] });
    const [x, y] = await Promise.all([runIntent(BTC({ accounts: [A] }), t.deps), runIntent(ETH({ accounts: [B] }), t.deps)]);
    expect([x[0]!.result?.status, y[0]!.result?.status]).toEqual(["placed", "placed"]);
    expect(t.v.maxInflight()).toBe(1);
  });
});
