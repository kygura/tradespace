import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseConfig, parseGoals } from "../src/watch/config.ts";
import { diff, editConfig, editGoals, editWatchlist, editZones } from "../src/watch/edit.ts";
import { createRadarMcp, type RadarMcpContext } from "../src/watch/mcp.ts";
import { parseZones, type GhConfig } from "../src/watch/publish.ts";
import { FileStore, GitStore, type ControlStore } from "../src/watch/store.ts";

const T0 = Date.UTC(2026, 10, 22, 18, 0);
const NOW = new Date(T0).toISOString();

describe("settings edits", () => {
  test("zones: upsert by id, remove, refuse what would not hold together", () => {
    const z = { id: "top", coin: "BTC", label: "inner top", lo: 62_200, hi: 63_400, side: "short" };
    const a = editZones(null, { upsert_zones: [z] }, NOW);
    expect(a.ok).toBe(true);
    const text = (a as { next: string }).next;
    expect(parseZones(text).file.zones).toHaveLength(1);
    const b = editZones(text, { upsert_zones: [{ ...z, hi: 63_600 }], upsert_lines: [{ id: "bull", coin: "BTC", label: "bull marker", px: 66_000, when: "close_above", tf: "1d" }] }, NOW);
    const file = parseZones((b as { next: string }).next).file;
    expect(file.zones[0]!.hi).toBe(63_600);
    expect(file.lines).toHaveLength(1);
    expect(editZones(text, { upsert_zones: [{ ...z, lo: 64_000 }] }, NOW).ok).toBe(false);
    expect(editZones(text, { remove: ["nope"] }, NOW).ok).toBe(false);
    expect(parseZones((editZones(text, { remove: ["top"] }, NOW) as { next: string }).next).file.zones).toHaveLength(0);
  });
  test("thresholds: dotted paths, ranges, reset, nothing outside the list", () => {
    const a = editConfig(null, { set: { "triggers.edgePct": 0.8, "triggers.cooldownMin.funding_extreme": 240, "wake.quiet": null } }, NOW);
    const c = parseConfig((a as { next: string }).next);
    expect(c.dropped).toEqual([]);
    expect(c.config.triggers.edgePct).toBe(0.8);
    expect(c.config.triggers.cooldownMs.funding_extreme).toBe(240 * 60_000);
    expect(c.config.wake.quiet).toBeNull();
    expect(editConfig(null, { set: { "triggers.edgePct": 50 } }, NOW).ok).toBe(false);
    expect(editConfig(null, { set: { "triggers.edgePct": 5, "triggers.edgeRearmPct": 2 } }, NOW).ok).toBe(false);
    expect(editConfig(null, { set: { "risk.maxLeverage": 10 } }, NOW).ok).toBe(false);
    const r = editConfig((a as { next: string }).next, { reset: ["triggers.edgePct"] }, NOW);
    expect(parseConfig((r as { next: string }).next).config.triggers.edgePct).toBe(1);
  });
  test("watchlist: symbols only, null goes back to the deploy's list", () => {
    const a = editWatchlist(null, { coins: ["btc", "ETH", "hype", "BTC"] }, NOW);
    expect(parseConfig((a as { next: string }).next).config.coins).toEqual(["BTC", "ETH", "HYPE"]);
    expect(editWatchlist(null, { coins: ["BTC/USDT"] }, NOW).ok).toBe(false);
    expect(parseConfig((editWatchlist((a as { next: string }).next, { coins: null }, NOW) as { next: string }).next).config.coins).toBeUndefined();
    expect(parseConfig('{"watch":{"coins":["bad coin"]}}').dropped).toEqual(["watch.coins"]);
    expect(parseConfig('{"trigers":{}}').dropped).toEqual(["trigers"]);
  });
  test("goals: versioned entries with authors", () => {
    const a = editGoals(null, { add: { text: "Stack quick wins to 10k on Breakout.", scope: "breakout-10k-turbo" } }, { now: NOW, author: "nicolas" });
    const g1 = parseGoals((a as { next: string }).next).goals;
    expect(g1.version).toBe(1);
    expect(g1.entries[0]).toMatchObject({ id: "g1", status: "active", author: "nicolas", version: 1 });
    const b = editGoals((a as { next: string }).next, { update: { id: "g1", status: "done" } }, { now: NOW, author: "claude" });
    const g2 = parseGoals((b as { next: string }).next).goals;
    expect(g2.version).toBe(2);
    expect(g2.entries[0]).toMatchObject({ status: "done", author: "claude", version: 2 });
    expect(editGoals(null, { add: { text: "" } }, { now: NOW, author: "x" }).ok).toBe(false);
    expect(editGoals(null, { remove: "g9" }, { now: NOW, author: "x" }).ok).toBe(false);
  });
  test("diff shows the changed lines with context", () => {
    const d = diff('{\n  "a": 1,\n  "b": 2\n}\n', '{\n  "a": 1,\n  "b": 3\n}\n');
    expect(d).toContain('-   "b": 2');
    expect(d).toContain('+   "b": 3');
  });
});

/** Enough of GitHub's contents and commits API for the store: one branch, commits with parents and snapshots. */
function fakeGitHub() {
  type Commit = { sha: string; message: string; parent: string | null; files: string[]; snap: Map<string, string>; date: string };
  const commits: Commit[] = [];
  let branch = false;
  let n = 0;
  const blob = (t: string) => `b${Bun.hash(t).toString(16)}`;
  const head = () => commits.at(-1)?.snap ?? new Map<string, string>();
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const p = u.pathname.replace("/repos/k/t", "");
    const res = (status: number, body?: unknown) => new Response(body === undefined ? "" : JSON.stringify(body), { status });
    const method = init?.method ?? "GET";
    if (p.startsWith("/contents/") && method === "GET") {
      const path = p.slice(10);
      const ref = u.searchParams.get("ref")!;
      const snap = ref === "radar-control" ? (branch ? head() : null) : (commits.find((c) => c.sha === ref)?.snap ?? null);
      const text = snap?.get(path);
      return text == null ? res(404) : res(200, { sha: blob(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (p.startsWith("/contents/") && method === "PUT") {
      const path = p.slice(10);
      const b = JSON.parse(String(init!.body)) as { message: string; content: string; sha?: string };
      if (!branch) return res(404, { message: "Branch radar-control not found" });
      const cur = head().get(path);
      if (cur != null && !b.sha) return res(422);
      if (cur != null && b.sha !== blob(cur)) return res(409);
      const snap = new Map(head());
      snap.set(path, Buffer.from(b.content, "base64").toString("utf8"));
      const c = { sha: `c${(++n).toString().padStart(6, "0")}`, message: b.message, parent: commits.at(-1)?.sha ?? "base0000", files: [path], snap, date: new Date(T0 + n * 1000).toISOString() };
      commits.push(c);
      return res(200, { commit: { sha: c.sha, committer: { date: c.date } } });
    }
    if (p === "/git/ref/heads/radar-control") return branch ? res(200, { object: { sha: "x" } }) : res(404);
    if (p === "") return res(200, { default_branch: "main" });
    if (p === "/git/ref/heads/main") return res(200, { object: { sha: "base0000" } });
    if (p === "/git/refs" && method === "POST") {
      branch = true;
      return res(201, {});
    }
    if (p === "/commits") {
      const path = u.searchParams.get("path")!;
      return res(
        200,
        [...commits]
          .reverse()
          .filter((c) => c.files.some((x) => x.startsWith(path)))
          .map((c) => ({ sha: c.sha, commit: { message: c.message, committer: { date: c.date } } })),
      );
    }
    if (p.startsWith("/commits/")) {
      const c = commits.find((x) => x.sha === p.slice(9));
      return c ? res(200, { sha: c.sha, parents: [{ sha: c.parent }], files: c.files.map((filename) => ({ filename })) }) : res(404);
    }
    return res(500, { message: `unexpected ${method} ${p}` });
  }) as typeof fetch;
  return { f, commits };
}

async function connect(handler: (r: Request) => Promise<Response>, url: string, headers: Record<string, string> = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers }, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

function setup(store: ControlStore) {
  let refreshed = 0;
  const ctx: RadarMcpContext = {
    store,
    latest: () => ({ generatedAt: NOW, regime: { trend: "down" }, venues: { regime: "ok" }, coins: { BTC: { mark: 61_000 }, ETH: { mark: 2_000 } }, events24h: [] }),
    events: () => [{ id: "e1", t: NOW, coin: "BTC", kind: "edge", severity: "high", text: "", facts: {} }],
    history: () => [],
    settings: () => ({ zones: [] }),
    afterWrite: async () => {
      refreshed++;
    },
    now: () => T0,
  };
  return { mcp: createRadarMcp(ctx, { token: "s3cret" }), refreshed: () => refreshed };
}

const body = (r: Awaited<ReturnType<Client["callTool"]>>) => r.structuredContent as Record<string, any>;

describe("radar MCP (official SDK client)", () => {
  test("auth: bearer on /mcp, token in the path for a connector, off without a token", async () => {
    const { mcp } = setup(new FileStore(mkdtempSync(`${tmpdir()}/radar-`)));
    const c1 = await connect(mcp, "https://watch.example/mcp", { authorization: "Bearer s3cret" });
    expect((await c1.listTools()).tools.length).toBe(12);
    const c2 = await connect(mcp, "https://watch.example/mcp/s3cret");
    expect(body(await c2.callTool({ name: "get_regime", arguments: {} })).regime).toEqual({ trend: "down" });
    const post = (path: string, h: Record<string, string> = {}) => mcp(new Request(`https://watch.example${path}`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }));
    expect((await post("/mcp")).status).toBe(401);
    expect((await post("/mcp/wrong")).status).toBe(401);
    expect((await post("/mcp", { authorization: "Bearer s3cret" })).status).toBe(200);
    const off = createRadarMcp({ ...({} as RadarMcpContext) }, { token: undefined });
    expect((await off(new Request("https://watch.example/mcp", { method: "POST" }))).status).toBe(503);
  });

  test("local store: preview writes nothing, apply writes and logs, revert puts it back", async () => {
    const store = new FileStore(mkdtempSync(`${tmpdir()}/radar-`));
    const { mcp, refreshed } = setup(store);
    const c = await connect(mcp, "https://watch.example/mcp/s3cret");
    const prev = body(await c.callTool({ name: "update_thresholds", arguments: { set: { "triggers.edgePct": 0.7 } } }));
    expect(prev.status).toBe("preview");
    expect(prev.diff).toContain('"edgePct": 0.7');
    expect((await store.read("config")).text).toBeNull();
    const done = body(await c.callTool({ name: "update_thresholds", arguments: { set: { "triggers.edgePct": 0.7 }, apply: true, author: "nicolas", reason: "tighter edges in the range" } }));
    expect(done.status).toBe("applied");
    expect(refreshed()).toBe(1);
    expect(parseConfig((await store.read("config")).text!).config.triggers.edgePct).toBe(0.7);
    const again = body(await c.callTool({ name: "update_thresholds", arguments: { set: { "triggers.edgePct": 0.7 }, apply: true } }));
    expect(again.status).toBe("unchanged");
    const bad = await c.callTool({ name: "update_thresholds", arguments: { set: { "triggers.edgePct": 99 }, apply: true } });
    expect(bad.isError).toBe(true);
    const log = body(await c.callTool({ name: "list_changes", arguments: {} }));
    expect(log.changes).toHaveLength(1);
    expect(log.changes[0]).toMatchObject({ author: "nicolas", files: ["config"] });
    const rev = body(await c.callTool({ name: "revert_change", arguments: { change_id: log.changes[0].id, apply: true } }));
    expect(rev.results[0].status).toBe("applied");
    expect(parseConfig((await store.read("config")).text!).config.triggers.edgePct).toBe(1);
  });

  test("GitHub store: commits on the control branch with author, creates the branch once, refuses a stale write, reverts", async () => {
    const gh = fakeGitHub();
    const cfg: GhConfig = { repo: "k/t", token: "x", dataBranch: "radar-data", controlBranch: "radar-control" };
    const store = new GitStore(cfg, gh.f);
    const { mcp } = setup(store);
    const c = await connect(mcp, "https://watch.example/mcp/s3cret");
    const goal = body(await c.callTool({ name: "update_goals", arguments: { add: { text: "Consider shorts with the same rigor as longs.", scope: "all" }, author: "nicolas", apply: true } }));
    expect(goal.status).toBe("applied");
    expect(gh.commits[0]!.message).toContain("Radar-Author: nicolas");
    const zone = { id: "top", coin: "BTC", label: "inner top", lo: 62_200, hi: 63_400, side: "short", order: { entry: 63_300, stop: 63_950, target: 61_350 } };
    expect(body(await c.callTool({ name: "update_zones", arguments: { upsert_zones: [zone], apply: true } })).status).toBe("applied");
    const moved = body(await c.callTool({ name: "update_zones", arguments: { upsert_zones: [{ ...zone, hi: 63_600 }], apply: true, reason: "top moved" } }));
    expect(moved.diff).toContain("63600");
    // A write built on a stale read is refused by the store.
    const stale = await store.read("zones");
    await store.write("zones", stale.text!.replace("63600", "63700"), { author: "hand", summary: "by hand", expect: stale.version });
    await expect(store.write("zones", stale.text!, { author: "late", summary: "late", expect: stale.version })).rejects.toThrow("changed since it was read");
    const log = body(await c.callTool({ name: "list_changes", arguments: { file: "zones" } }));
    expect(log.changes.map((x: { author: string }) => x.author)).toEqual(["hand", "claude", "claude"]);
    const rev = body(await c.callTool({ name: "revert_change", arguments: { change_id: log.changes[1].id, apply: true } }));
    expect(rev.results[0].status).toBe("applied");
    expect(parseZones((await store.read("zones")).text!).file.zones[0]!.hi).toBe(63_400);
    const settled = body(await c.callTool({ name: "get_snapshot", arguments: { coins: ["eth"] } }));
    expect(Object.keys(settled.coins)).toEqual(["ETH"]);
  });
});
