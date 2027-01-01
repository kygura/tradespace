// Alerts on the owner's open positions (no stop, near the stop) and the upkeep alerts in dry mode: positions and room
// are alerted, the desk's own tickets stay muted, --once sends nothing, and a restart does not resend.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupDesk, upkeep, type Desk } from "../src/desk/main.ts";
import { markFilled, recordTicket } from "../src/desk/ledger.ts";
import { alertMemory, NEAR_STOP_LEFT, positionAlerts, positionWatch, proprPositionsReader, watchedPositions, type ProprPositionsReader, type WatchedPosition } from "../src/desk/position-alerts.ts";
import { discoverPropr } from "../src/desk/propr-accounts.ts";
import type { AlertSink, Ticket } from "../src/desk/types.ts";
import { tradeClient } from "../src/exec/client.ts";
import { ProprError } from "../src/exec/propr.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { fakeHl } from "./hyperliquid.fixture.ts";

const T0 = Date.UTC(2026, 11, 13, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "desk-pos-alerts-"));
  dirs.push(d);
  return d;
};

const market = (mids: () => Record<string, number>) => ({ mids: async () => mids(), candles: async () => [], radar: async () => ({ at: T0, universe: ["BTC"], ideas: [], features: {}, signals: [] }) }) as never;

/** A desk on `dir` (reused across "restarts"), its clock and mids mutable, its sends captured. */
function desk(dir: string, o: { dry?: boolean; inspect?: boolean; clock: { t: number }; mids: Record<string, number>; env?: Record<string, string> }) {
  const accounts = join(dir, "accounts.json");
  if (!existsSync(accounts)) copyFileSync("test/fixtures/desk-accounts.json", accounts);
  const d = setupDesk({ DESK_STATE_DIR: dir, DESK_ACCOUNTS_PATH: accounts, DESK_DECIDER: "routine", DESK_QUALITY: "off", ...(o.env ?? {}) }, { dry: o.dry ?? true, inspect: o.inspect, kv: null, market: market(() => o.mids), now: () => o.clock.t });
  d.ledger.mirror = null;
  const sent: Array<{ title: string; kind?: string; id?: string }> = [];
  const capture: AlertSink = { name: "capture", send: async (a) => (sent.push({ title: a.title, kind: a.kind, id: a.id }), true) };
  d.sinks.splice(0, d.sinks.length, capture);
  return { d, sent };
}

const ticket = (id: string, over: Partial<Ticket> = {}, stop = 89_000): Ticket => ({
  id, accountId: "breakout-25k-pro", intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90_000, stop, targets: [95_000], reason: "t" },
  qty: 0.1, notionalUsd: 9000, leverage: 10, riskUsd: 100, riskPct: 0.4, rr: 3, checks: [], warnings: [], createdAt: new Date(T0 - HOUR).toISOString(), expiresAt: new Date(T0 + HOUR).toISOString(), status: "sent", ...over,
});
/** A long BTC position in the ledger (the owner reported the fill): entry 90,000, stop 89,000. */
function openLong(d: Desk, id = "T1", stop = 89_000) {
  recordTicket(ticket(id, {}, stop), d.ledger);
  markFilled(id, { price: 90_000 }, d.ledger);
}
const pos = (over: Partial<WatchedPosition> = {}): WatchedPosition => ({ accountId: "a", label: "A", key: "p1", coin: "BTC", side: "long", qty: 1, entry: 100, stop: 90, mark: null, source: "ledger", ...over });

describe("positionAlerts (hypertrade's nostop / nearstop)", () => {
  test("no stop: urgent; near the stop at 25% or less of the entry-to-stop distance left, long and short", () => {
    expect(NEAR_STOP_LEFT).toBe(0.25);
    expect(positionAlerts([pos({ stop: null })], { BTC: 100 }).map((x) => [x.key, x.priority])).toEqual([["nostop:a:p1", "urgent"]]);
    // long 100 -> 90: 92.5 leaves 25% (alert), 93 leaves 30% (none), 89 is past the stop (none: that is "crossed")
    expect(positionAlerts([pos()], { BTC: 92.5 }).map((x) => x.key)).toEqual(["nearstop:a:p1:90"]);
    expect(positionAlerts([pos()], { BTC: 93 })).toEqual([]);
    expect(positionAlerts([pos()], { BTC: 89 })).toEqual([]);
    // short 100 -> 110
    expect(positionAlerts([pos({ side: "short", stop: 110 })], { BTC: 108 }).map((x) => x.key)).toEqual(["nearstop:a:p1:110"]);
    expect(positionAlerts([pos({ side: "short", stop: 110 })], { BTC: 105 })).toEqual([]);
    // the firm's own mark when there is no mid
    expect(positionAlerts([pos({ mark: 91 })], {}).length).toBe(1);
    expect(positionAlerts([pos()], {})).toEqual([]);
    for (const x of positionAlerts([pos({ stop: null }), pos({ key: "p2" })], { BTC: 91 })) expect(x.scope).toBe("position");
  });
});

describe("upkeep in dry mode", () => {
  test("a position without a stop and one near its stop are sent in dry mode", async () => {
    const clock = { t: T0 }, mids = { BTC: 89_200 };
    const { d, sent } = desk(tmp(), { clock, mids });
    expect(d.dry).toBe(true);
    openLong(d, "T1");
    recordTicket({ ...ticket("T2"), accountId: "breakout-10k-pro" }, d.ledger);
    markFilled("T2", { price: 90_000 }, d.ledger);
    // the second position is bare (a position the owner reported without a stop)
    const file = join(d.dir, "breakout-10k-pro.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.positions = raw.positions.map((p: object) => ({ ...p, stop: null }));
    writeFileSync(file, JSON.stringify(raw));
    const stops = d.ctx.book.states().flatMap((s) => s.positions).map((p) => p.stop);
    expect(stops.length).toBe(2);
    expect(stops).toContain(null);
    await upkeep(d, mids);
    const titles = sent.map((x) => x.title);
    expect(titles.some((t) => t.includes("BTC long near its stop"))).toBe(true);
    expect(titles.some((t) => t.includes("BTC long has no stop"))).toBe(true);
    expect(sent.filter((x) => x.title.includes("stop")).every((x) => x.kind === "manual_order")).toBe(true);
    // a bare position is counted as a total loss, so the 10K's room is breached: that warning goes out in dry mode too
    expect(sent.some((x) => x.kind === "limit_breach" && x.title.includes("DAILY LIMIT"))).toBe(true);
  });

  test("a crossed stop and a limit breach go out in dry mode; an expired ticket stays muted", async () => {
    const clock = { t: T0 }, mids = { BTC: 88_000 };
    const { d, sent } = desk(tmp(), { clock, mids });
    openLong(d, "T1");
    recordTicket(ticket("T9", { expiresAt: new Date(T0 - MIN).toISOString() }), d.ledger);
    await upkeep(d, mids);
    const titles = sent.map((x) => x.title);
    expect(titles.some((t) => t.includes("crossed its stop"))).toBe(true);
    expect(titles.some((t) => t.includes("expired"))).toBe(false);
    expect(readFileSync(d.journalFile, "utf8")).toContain("ticket T9 expired (dry: not sent)");
  });

  test("outside dry mode the expired ticket is sent too", async () => {
    const clock = { t: T0 }, mids = { BTC: 90_000 };
    const { d, sent } = desk(tmp(), { clock, mids, dry: false });
    recordTicket(ticket("T9", { expiresAt: new Date(T0 - MIN).toISOString() }), d.ledger);
    await upkeep(d, mids);
    expect(sent.some((x) => x.title.includes("ticket T9 expired"))).toBe(true);
  });

  test("--once (inspect) reads nothing, writes nothing and sends nothing", async () => {
    const dir = tmp(), clock = { t: T0 }, mids = { BTC: 89_200 };
    const first = desk(dir, { clock, mids });
    openLong(first.d, "T1");
    let reads = 0;
    const { d, sent } = desk(dir, { clock, mids, inspect: true });
    d.alerts.reader = { positions: async () => (reads++, []), orders: async () => (reads++, []) } as never;
    await upkeep(d, mids);
    expect(sent).toEqual([]);
    expect(reads).toBe(0);
    expect(existsSync(join(dir, "alerts.json"))).toBe(false);
    expect(existsSync(d.journalFile)).toBe(false);
  });

  test("a restart does not resend; the cooldown lets a persisting condition through again after 3h", async () => {
    const dir = tmp(), clock = { t: T0 }, mids = { BTC: 89_200 };
    const a = desk(dir, { clock, mids });
    openLong(a.d, "T1");
    await upkeep(a.d, mids);
    expect(a.sent.filter((x) => x.title.includes("near its stop")).length).toBe(1);
    await upkeep(a.d, mids);
    expect(a.sent.filter((x) => x.title.includes("near its stop")).length).toBe(1);
    // the process restarts on the same state dir
    clock.t = T0 + HOUR;
    const b = desk(dir, { clock, mids });
    await upkeep(b.d, mids);
    expect(b.sent).toEqual([]);
    clock.t = T0 + 3 * HOUR + MIN;
    const c = desk(dir, { clock, mids });
    await upkeep(c.d, mids);
    expect(c.sent.map((x) => x.title).filter((t) => t.includes("near its stop")).length).toBe(1);
  });

  test("a crossed stop is sent once across a restart, and again once price came back and crossed again", async () => {
    const dir = tmp(), clock = { t: T0 }, mids = { BTC: 88_000 };
    const a = desk(dir, { clock, mids });
    openLong(a.d, "T1");
    await upkeep(a.d, mids);
    expect(a.sent.filter((x) => x.title.includes("crossed its stop")).length).toBe(1);
    const b = desk(dir, { clock, mids });
    await upkeep(b.d, mids);
    expect(b.sent.filter((x) => x.title.includes("crossed its stop")).length).toBe(0);
    mids.BTC = 89_900;
    await upkeep(b.d, mids);
    mids.BTC = 88_500;
    await upkeep(b.d, mids);
    expect(b.sent.filter((x) => x.title.includes("crossed its stop")).length).toBe(1);
  });
});

describe("Propr's own positions", () => {
  const P = "urn:prp-account:abc12345";
  const positions = [{ positionId: "pos1", base: "ETH", positionSide: "short", quantity: "2", entryPrice: "3000", markPrice: "3100", status: "open" }];
  const stopOrder = { orderId: "o1", positionId: "pos1", base: "ETH", positionSide: "short", type: "stop_market", triggerPrice: "3200", quantity: "2", reduceOnly: true, status: "untriggered" };

  test("read every poll; the orders again only when the positions change or the cadence is up; a failed read is skipped", async () => {
    let posReads = 0, orderReads = 0, fail = false;
    let rows: Array<Record<string, string>> = positions;
    const reader: ProprPositionsReader = {
      positions: async () => { posReads++; if (fail) throw new Error("503"); return rows; },
      orders: async () => (orderReads++, [stopOrder]),
    } as never;
    const clock = { t: T0 };
    const w = positionWatch({}, null, () => clock.t, reader);
    const acct = { id: "propr-abc12345", label: "Propr 10K", platform: "propr", proprAccountId: P, enabled: true } as never;
    let r = await watchedPositions(w, [acct], [], clock.t);
    expect(r.positions).toMatchObject([{ accountId: "propr-abc12345", coin: "ETH", side: "short", entry: 3000, stop: 3200, source: "propr" }]);
    // short 3000 -> 3200: 3160 leaves 20%
    expect(positionAlerts(r.positions, { ETH: 3160 }).map((x) => x.key)).toEqual(["nearstop:propr-abc12345:pos1:3200"]);
    clock.t += MIN;
    r = await watchedPositions(w, [acct], [], clock.t);
    expect([posReads, orderReads]).toEqual([2, 1]);
    rows = [...positions, { positionId: "pos2", base: "BTC", positionSide: "long", quantity: "0.1", entryPrice: "90000", markPrice: "90000", status: "open" }];
    r = await watchedPositions(w, [acct], [], clock.t);
    expect(orderReads).toBe(2);
    expect(positionAlerts(r.positions, {}).map((x) => x.key)).toContain("nostop:propr-abc12345:pos2");
    clock.t += 5 * MIN;
    await watchedPositions(w, [acct], [], clock.t);
    expect(orderReads).toBe(3);
    fail = true;
    r = await watchedPositions(w, [acct], [], clock.t);
    expect(r.positions).toEqual([]);
    expect(r.notes[0]).toContain("unreadable");
  });

  test("an account Propr refuses to open is named once, and again after it has worked", async () => {
    let shut = true;
    const w = positionWatch({}, null, () => T0, { positions: async () => { if (shut) throw new ProprError(403, 10010, "403 forbidden"); return []; }, orders: async () => [] } as never);
    const acct = { id: "propr-abc12345", label: "Propr 10K", platform: "propr", proprAccountId: P, enabled: true } as never;
    const notes = async () => (await watchedPositions(w, [acct], [], T0)).notes.length;
    expect([await notes(), await notes()]).toEqual([1, 0]);
    shut = false;
    expect(await notes()).toBe(0);
    shut = true;
    expect(await notes()).toBe(1);
  });

  test("an account with its own Propr id is read live; a hand-listed one (no id) uses the ledger, PROPR_ACCOUNT_ID or not; without a key the ledger is used", async () => {
    const reader = { positions: async () => positions, orders: async () => [stopOrder] } as never;
    const hand = { id: "propr-10k-pro", label: "Propr 10K Pro", platform: "propr", enabled: true, proprAccountId: P } as never;
    const noId = { id: "propr-10k-pro", label: "Propr 10K Pro", platform: "propr", enabled: true } as never;
    const ledger = [{ accountId: "propr-10k-pro", positions: [{ id: "P-X", accountId: "propr-10k-pro", coin: "SOL", side: "long", qty: 1, entry: 200, stop: null, target: null, openedAt: "" }] }] as never;
    const live = await watchedPositions(positionWatch({}, null, () => T0, reader), [hand], ledger, T0);
    expect(live.positions.map((p) => [p.coin, p.source])).toEqual([["ETH", "propr"]]);
    const handListed = await watchedPositions(positionWatch({ PROPR_ACCOUNT_ID: P }, null, () => T0, reader), [noId], ledger, T0);
    expect(handListed.positions.map((p) => [p.coin, p.source])).toEqual([["SOL", "ledger"]]);
    const noKey = await watchedPositions(positionWatch({}, null, () => T0, null), [hand], ledger, T0);
    expect(noKey.positions.map((p) => [p.coin, p.source])).toEqual([["SOL", "ledger"]]);
  });
});

describe("Hyperliquid positions", () => {
  const env = { HYPERLIQUID_AGENT_KEY: "11".repeat(32) };
  const stop = (px: number) => ({ oid: 1, cloid: null, coin: "BTC", side: "A" as const, px, sz: 0.01, orig: 0.01, tif: "Gtc", r: true, trig: { px, tpsl: "sl" }, status: "open", at: T0, end: T0 });
  /** An account holding 0.01 BTC from 90,000. The client keeps a read for a moment, so what it finds is set up first. */
  async function hl(stopAt?: number) {
    const x = fakeHl({ now: T0 }), kv = new MemoryKv();
    x.st.pos.BTC = { szi: 0.01, entry: 90_000 };
    if (stopAt) x.st.orders.push(stop(stopAt));
    const found = await discoverPropr(tradeClient(env, x.f, kv)!, { env, now: T0, kv });
    return { x, w: positionWatch(env, null, () => T0, proprPositionsReader(env, x.f, kv)), account: found.accounts[0]! };
  }

  test("one with no stop and one near its stop ring; a stop placed on Hyperliquid itself counts", async () => {
    const bare = await hl();
    const r = await watchedPositions(bare.w, [bare.account], [], T0);
    expect(positionAlerts(r.positions, {}).map((a) => [a.coin, a.kind, a.key.split(":")[0]])).toEqual([["BTC", "manual_order", "nostop"]]);
    const held = await hl(88_000);
    const p = (await watchedPositions(held.w, [held.account], [], T0)).positions;
    expect(positionAlerts(p, { BTC: 90_000 })).toEqual([]);
    expect(positionAlerts(p, { BTC: 88_400 }).map((a) => a.key.split(":")[0])).toEqual(["nearstop"]);
  });

  test("it stays watched while the desk has it off its list, or can't size it", async () => {
    const { w, account } = await hl();
    expect((await watchedPositions(w, [{ ...account, enabled: false }], [], T0)).positions.length).toBe(1);
    w.only = [{ ...account, enabled: false, size: 0 }];
    expect((await watchedPositions(w, [], [], T0)).positions.length).toBe(1);
    // Listed both ways, it is read once.
    expect((await watchedPositions(w, [account], [], T0)).positions.length).toBe(1);
  });
});

describe("alertMemory", () => {
  test("persists both kinds of key; an unreadable file is moved aside", () => {
    const dir = tmp(), file = join(dir, "alerts.json");
    let t = T0;
    const a = alertMemory(file, () => t);
    a.once.add("stopx:1");
    expect(a.claim("nostop:1", 3 * HOUR)).toBe(true);
    const b = alertMemory(file, () => t);
    expect(b.once.has("stopx:1")).toBe(true);
    expect(b.claim("nostop:1", 3 * HOUR)).toBe(false);
    t += 3 * HOUR;
    expect(b.claim("nostop:1", 3 * HOUR)).toBe(true);
    writeFileSync(file, "{nope");
    const c = alertMemory(file, () => t);
    expect(c.once.has("stopx:1")).toBe(false);
    expect(existsSync(`${file}.corrupt`)).toBe(true);
  });

  test("DESK_POSITION_ALERT_COOLDOWN takes a timeframe", () => {
    expect(positionWatch({ DESK_POSITION_ALERT_COOLDOWN: "1h" }, null, () => T0, null).cooldownMs).toBe(HOUR);
    expect(positionWatch({}, null, () => T0, null).cooldownMs).toBe(3 * HOUR);
  });
});
