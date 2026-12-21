// The per-account mode store (src/engine/modes.ts) and its one-time migration from the two older homes of the mode.
import { describe, expect, test } from "bun:test";
import { discoverPropr } from "../src/desk/propr-accounts.ts";
import { INBOX_KEY } from "../src/desk/inbox-store.ts";
import { MODES_KEY, foldLegacy, modeOf, proprDeskId, proprTradeMode, readModes, setMode } from "../src/engine/modes.ts";
import { MemoryKv } from "../src/journal/store.ts";

const T = 0;
const A = "urn:prp-account:aaaa1111";

/** The two older homes, as the desk wrote them. */
async function oldHomes(kv: MemoryKv, o: { inbox?: Record<string, string>; settings?: Record<string, unknown> }) {
  if (o.inbox) await kv.setIfVersion(INBOX_KEY, 0, { items: [], modes: o.inbox, updatedAt: null });
  if (o.settings) await kv.set("desk:settings", { settings: o.settings, updatedAt: "" });
}

describe("the store", () => {
  test("nothing stored, no store or an unreadable one: every account is dry", async () => {
    expect(await readModes(new MemoryKv())).toEqual({});
    expect(await readModes(null)).toEqual({});
    const broken = { get: async () => null, getVersioned: async () => { throw new Error("down"); }, setIfVersion: async () => false };
    expect(await readModes(broken)).toEqual({});
  });
  test("set writes approve and auto, dry removes; the doc is { v: 1, modes, migrated }", async () => {
    const kv = new MemoryKv();
    expect(await setMode(kv, T, "propr-a", "approve")).toEqual({ "propr-a": "approve" });
    expect(await setMode(kv, T, "breakout-10k-pro", "auto")).toEqual({ "propr-a": "approve", "breakout-10k-pro": "auto" });
    expect(await setMode(kv, T, "propr-a", "dry")).toEqual({ "breakout-10k-pro": "auto" });
    expect((await kv.getVersioned(MODES_KEY)).value).toEqual({ v: 1, modes: { "breakout-10k-pro": "auto" }, migrated: true });
    expect(modeOf(await readModes(kv), "propr-a")).toBe("dry");
    expect(modeOf(await readModes(kv), "breakout-10k-pro")).toBe("auto");
  });
  test("a bad account id or mode is refused", async () => {
    const kv = new MemoryKv();
    await expect(setMode(kv, T, "no spaces", "auto")).rejects.toThrow();
    await expect(setMode(kv, T, "propr-a", "yolo" as never)).rejects.toThrow(/mode must be/);
  });
  test("two writers at once both land (compare-and-set, retried)", async () => {
    const kv = new MemoryKv();
    await Promise.all([setMode(kv, T, "a", "approve"), setMode(kv, T, "b", "auto"), setMode(kv, T, "c", "approve")]);
    expect(await readModes(kv)).toEqual({ a: "approve", b: "auto", c: "approve" });
  });
  test("unknown values in a stored doc are read as dry", async () => {
    const kv = new MemoryKv();
    await kv.setIfVersion(MODES_KEY, 0, { v: 1, modes: { a: "auto", b: "yolo", c: 3 }, migrated: true });
    expect(await readModes(kv)).toEqual({ a: "auto" });
  });
  test("the desk id of a Propr account is the one the desk's account discovery gives it", async () => {
    const client = { activeAttempts: async () => [{ accountId: A, status: "active", initialBalance: 10_000 }], account: async () => ({ balance: 10_000 }) };
    const r = await discoverPropr(client as never, { env: {}, now: 0 });
    expect(r.accounts[0]!.id).toBe(proprDeskId(A));
  });
  test("proprTradeMode: auto only when stored as auto for exactly that account", async () => {
    const kv = new MemoryKv();
    await setMode(kv, T, proprDeskId(A), "auto");
    expect(await proprTradeMode(kv, A)).toBe("auto");
    expect(await proprTradeMode(kv, "urn:prp-account:bbbb2222")).toBe("approval");
  });
});

describe("migration: no live account changes mode on deploy", () => {
  test("the inbox's modes carry over as they are", async () => {
    const kv = new MemoryKv();
    await oldHomes(kv, { inbox: { "breakout-10k-pro": "approve", "propr-aaaa1111": "auto", junk: "yolo" } });
    expect(await readModes(kv)).toEqual({ "breakout-10k-pro": "approve", "propr-aaaa1111": "auto" });
    expect(((await kv.getVersioned(MODES_KEY)).value as { migrated: boolean }).migrated).toBe(true);
  });
  test("a legacy auto bound to a Propr account becomes auto on the desk account that is; a bound approval becomes approve", async () => {
    const a = new MemoryKv();
    await oldHomes(a, { settings: { tradeMode: "auto", tradeModeAccount: A } });
    expect(await readModes(a)).toEqual({ "propr-aaaa1111": "auto" });
    const b = new MemoryKv();
    await oldHomes(b, { settings: { tradeMode: "approval", tradeModeAccount: A } });
    expect(await readModes(b)).toEqual({ "propr-aaaa1111": "approve" });
    // An auto with no account to bind it to never was auto for anything.
    const c = new MemoryKv();
    await oldHomes(c, { settings: { tradeMode: "auto" } });
    expect(await readModes(c)).toEqual({});
  });
  test("both set for one account: the lower one wins, so no path gains autonomy", () => {
    const s = (tradeMode: string) => ({ settings: { tradeMode, tradeModeAccount: A } });
    expect(foldLegacy({ "propr-aaaa1111": "approve" }, s("auto"))).toEqual({ "propr-aaaa1111": "approve" });
    expect(foldLegacy({ "propr-aaaa1111": "auto" }, s("auto"))).toEqual({ "propr-aaaa1111": "auto" });
    expect(foldLegacy({ "propr-aaaa1111": "auto" }, s("approval"))).toEqual({ "propr-aaaa1111": "approve" });
    expect(foldLegacy({ other: "auto" }, s("auto"))).toEqual({ other: "auto", "propr-aaaa1111": "auto" });
  });
  test("it runs once: later changes to the old homes are ignored, and a write before any read migrates first", async () => {
    const kv = new MemoryKv();
    await oldHomes(kv, { inbox: { "breakout-10k-pro": "approve" }, settings: { tradeMode: "auto", tradeModeAccount: A } });
    expect(await setMode(kv, T, "other", "approve")).toEqual({ "breakout-10k-pro": "approve", "propr-aaaa1111": "auto", other: "approve" });
    await oldHomes(kv, { settings: { tradeMode: "auto", tradeModeAccount: "urn:prp-account:zzzz9999" } });
    await setMode(kv, T, "propr-aaaa1111", "dry");
    expect(await readModes(kv)).toEqual({ "breakout-10k-pro": "approve", other: "approve" });
  });
  test("a source that cannot be read leaves the store unmigrated and every account dry for now", async () => {
    const kv = new MemoryKv();
    await oldHomes(kv, { inbox: { "breakout-10k-pro": "auto" } });
    let fail = true;
    const flaky = { get: (k: string) => kv.get(k), setIfVersion: (k: string, v: number, x: unknown) => kv.setIfVersion(k, v, x), getVersioned: async (k: string) => (fail && k === INBOX_KEY ? Promise.reject(new Error("down")) : kv.getVersioned(k)) };
    expect(await readModes(flaky)).toEqual({});
    expect((await kv.getVersioned(MODES_KEY)).version).toBe(0);
    fail = false;
    expect(await readModes(flaky)).toEqual({ "breakout-10k-pro": "auto" });
  });
});

describe("the setups inbox pins the mode of each send on the trade context, not the environment", () => {
  test("approve forces the approval queue, auto lets the ladder send; PROPR_TRADE_MODE is never injected", async () => {
    const { modeBrokers } = await import("../src/desk/inbox-run.ts");
    const seen: Array<string | undefined> = [];
    const envs: Array<Record<string, string | undefined>> = [];
    const propr = {
      placeLadder: async (ctx: { tradeMode?: string; env: Record<string, string | undefined> }) => (seen.push(ctx.tradeMode), envs.push(ctx.env), { status: "dry_run", reasons: [], requests: [] }),
      proprClose: async () => ({}),
      proprCancel: async () => ({}),
      proprAccount: async () => ({}),
    };
    const a = { id: "propr-aaaa1111", broker: "propr", proprAccountId: A } as never;
    const send = async (b: ReturnType<ReturnType<typeof modeBrokers>>) =>
      b.send({ id: "T1", accountId: "propr-aaaa1111", intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 100, stop: 90, targets: [120], reason: "x" }, checks: [], warnings: [], createdAt: "", expiresAt: "", status: "sent" } as never, a, { positions: [], pending: [] } as never);
    const brokerFor = modeBrokers({ book: { has: () => false, record: () => {} }, sinks: [], dry: () => false, env: { TRADING_ENABLED: "true" }, kv: new MemoryKv(), propr: propr as never });
    await send(brokerFor("approve", a));
    await send(brokerFor("auto", a));
    expect(seen).toEqual(["approval", "auto"]);
    expect(envs.every((e) => !("PROPR_TRADE_MODE" in e) && !("PROPR_TRADE_MODE_ACCOUNT" in e))).toBe(true);
  });
});
