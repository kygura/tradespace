import { describe as group, expect, test } from "bun:test";
import { checkSetup, gate, MIN_RR, rrAfterFees, type PlanSetup, type Registry } from "../src/plan/gate.ts";
const registry = await Bun.file(new URL("../radar/setups.json", import.meta.url)).json();

const NOW = Date.parse("2026-12-09T11:30:00Z");
const base: PlanSetup = {
  id: "t1", asset: "BTC", side: "short", name: "test", entries: [49350, 49550], stop: 50300, targets: [47050, 46000],
  expiresAt: "2026-12-09T18:30:00Z", invalidation: "", note: "", src: "test",
  accounts: [{ id: "breakout-10k-pro", platform: "breakout", qty: [0.026, 0.026], unit: "BTC", riskUsd: 48.35 }], rr: 2.5,
};
const plan = (id: string, at: string, setups: PlanSetup[]) => ({ id, publishedAt: at, doc: "x", setups });

group("rrAfterFees", () => {
  test("matches the desk sizer's maths (fees on both legs, on entry+stop and entry+tp)", () => {
    // short 100 -> stop 110, tp 80, 0.1% a side: risk 10 + 0.21 = 10.21, reward 20 - 0.18 = 19.82
    expect(rrAfterFees("short", 100, 110, 80, 0.001)).toBeCloseTo(19.82 / 10.21, 6);
    expect(rrAfterFees("long", 100, 90, 120, 0.001)).toBeCloseTo(19.78 / 10.19, 6);
  });
});

group("checkSetup", () => {
  test("passes a sound ladder", () => {
    const c = checkSetup(base, NOW);
    expect(c.reasons).toEqual([]);
    expect(c.ok).toBe(true);
    expect(c.rr).toBeGreaterThanOrEqual(MIN_RR);
  });
  test("rejects a setup whose TP1 pays under 2:1 after fees, even if it is 2:1 before fees", () => {
    // 2.0 before fees: risk 500, reward 1000
    const s = { ...base, entries: [49500], stop: 50000, targets: [48500], accounts: [{ ...base.accounts[0]!, qty: [0.05], riskUsd: 28.96 }], rr: 1.82 };
    const c = checkSetup(s, NOW);
    expect(c.ok).toBe(false);
    expect(c.reasons.join(" ")).toContain("under 2");
  });
  test("rejects a ladder that only pays 2:1 when every rung fills", () => {
    const s = { ...base, entries: [49100, 49500, 50900], stop: 51800, targets: [46900], accounts: [{ ...base.accounts[0]!, qty: [0.01, 0.01, 0.05], riskUsd: 0 }] };
    const c = checkSetup(s, NOW);
    expect(c.ok).toBe(false);
    expect(c.reasons.some((r) => r.includes("if only rung 1 fills"))).toBe(true);
  });
  test("checks every account at its own fee: Propr's 0.09% can fail where Breakout's 0.08% passes", () => {
    const propr = { ...base.accounts[0]!, id: "propr-10k-pro", platform: "propr" as const };
    const s = { ...base, entries: [49300, 49550], accounts: [base.accounts[0]!, propr] };
    const c = checkSetup(s, NOW);
    expect(c.accounts.find((a) => a.id === "breakout-10k-pro")!.worst).toBeGreaterThanOrEqual(2);
    expect(c.accounts.find((a) => a.id === "propr-10k-pro")!.worst).toBeLessThan(2);
    expect(c.ok).toBe(false);
  });
  test("a setup's own lower min R:R cannot lower the floor", () => {
    const s = { ...base, targets: [48500], rr: 0 };
    expect(checkSetup(s, NOW, 1.2).ok).toBe(false);
  });
  test("rejects expired, untargeted, unsized and badly ordered setups", () => {
    expect(checkSetup({ ...base, expiresAt: "2026-12-09T11:00:00Z" }, NOW).reasons.join()).toContain("expired");
    expect(checkSetup({ ...base, targets: [] }, NOW).reasons.join()).toContain("no target");
    expect(checkSetup({ ...base, accounts: [] }, NOW).reasons.join()).toContain("not sized");
    expect(checkSetup({ ...base, entries: [49550, 49350] }, NOW).reasons.join()).toContain("fill order");
    expect(checkSetup({ ...base, stop: 49400 }, NOW).reasons.join()).toContain("beyond the stop");
  });
  test("flags a stated R:R or risk that the sizes do not give", () => {
    expect(checkSetup({ ...base, rr: 3 }, NOW).reasons.join()).toContain("stated R:R");
    expect(checkSetup({ ...base, accounts: [{ ...base.accounts[0]!, riskUsd: 30 }] }, NOW).reasons.join()).toContain("stated risk");
  });
});

group("gate", () => {
  test("a newer plan supersedes every older setup on the same asset, whatever its R:R", () => {
    const reg: Registry = { plans: [plan("old", "2026-12-07T00:00:00Z", [{ ...base, id: "old-btc" }, { ...base, id: "old-eth", asset: "ETH" }]), plan("new", "2026-12-09T00:00:00Z", [{ ...base, id: "new-btc" }])] };
    const r = gate(reg, NOW);
    expect(r.live.map((s) => s.id).sort()).toEqual(["new-btc", "old-eth"]);
    expect(r.rejected.find((s) => s.id === "old-btc")!.reasons[0]).toContain("superseded by new");
  });
  test("a newer plan's failing setup does not revive the older one", () => {
    const reg: Registry = { plans: [plan("old", "2026-12-07T00:00:00Z", [{ ...base, id: "old-btc" }]), plan("new", "2026-12-09T00:00:00Z", [{ ...base, id: "new-btc", targets: [48500], rr: 0 }])] };
    expect(gate(reg, NOW).live).toEqual([]);
  });
  test("long and short live on one asset are both pulled (hedge ban)", () => {
    const long: PlanSetup = { ...base, id: "l", side: "long", entries: [47000], stop: 46500, targets: [48500], accounts: [{ ...base.accounts[0]!, qty: [0.05], riskUsd: 28.74 }], rr: 2.48 };
    const r = gate({ plans: [plan("p", "2026-12-09T00:00:00Z", [base, long])] }, NOW);
    expect(r.live).toEqual([]);
    expect(r.rejected.every((s) => s.reasons.join().includes("hedge ban"))).toBe(true);
  });
});

group("radar/setups.json", () => {
  const reg = registry as unknown as Registry;
  test("on 9 Dec 11:30 UTC exactly one BTC plan is live and it passes 2:1 at every partial fill", () => {
    const r = gate(reg, NOW);
    expect(r.live.map((s) => s.id)).toEqual(["btc-short-c-20261209"]);
    for (const s of r.live) expect(s.check.worst).toBeGreaterThanOrEqual(MIN_RR);
  });
  test("every retired 7-8 Dec setup stays out, for the stated reason", () => {
    const out = Object.fromEntries(gate(reg, NOW).rejected.map((s) => [s.id, s.reasons.join(" | ")]));
    for (const id of ["fed-btc-short-10k", "fed-btc-short-25k", "btc-short-a-20261208", "btc-short-b-20261208"]) expect(out[id]).toContain("superseded");
    expect(out["fed-spx-fade"]).toContain("under 2");
    expect(out["fed-spx-breakdown"]).toContain("under 2");
    expect(out["fed-eth-short"]).toContain("under 2");
    expect(out["fed-ndx-short"]).toContain("no target");
  });
  test("at any time, nothing the gate lets through is under 2:1 or superseded", () => {
    for (const at of [NOW, Date.now(), Date.parse("2026-12-09T18:31:00Z")]) {
      const r = gate(reg, at);
      for (const s of r.live) expect(checkSetup(s, at).ok).toBe(true);
      expect(new Set(r.live.map((s) => s.asset)).size).toBe(r.live.length);
    }
  });
  test("every stated R:R and risk in the file matches the maths", () => {
    for (const p of reg.plans) for (const s of p.setups) {
      const c = checkSetup(s, NOW);
      expect(c.reasons.filter((r) => r.includes("stated"))).toEqual([]);
    }
  });
});
