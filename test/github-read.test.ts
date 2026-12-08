import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEvents } from "../src/intel/events.ts";
import { loadNarratives } from "../src/narratives-load.ts";
import { loadAssets } from "../src/watch/assets.ts";
import { ghReadConfig, ghReadLabel, listDir, readFile } from "../src/watch/publish.ts";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const M = 60_000;

/** A fake GitHub: the head of main, raw files at a commit and the contents API's folder listing. Records every call. */
function fakeGithub(files: Record<string, string>, o: { head?: () => string | null } = {}) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  let head = SHA1;
  const f = (async (u: RequestInfo | URL, init?: RequestInit) => {
    const url = String(u);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    if (url.startsWith("https://api.github.com/repos/kygura/tradespace/commits/")) {
      const h = o.head ? o.head() : head;
      return h ? new Response(`${h}\n`) : new Response("rate limited", { status: 403 });
    }
    const raw = /^https:\/\/raw\.githubusercontent\.com\/kygura\/tradespace\/([0-9a-f]{40})\/(.+)$/.exec(url);
    if (raw) return raw[2]! in files ? new Response(`${files[raw[2]!]}@${raw[1]!.slice(0, 1)}`) : new Response("404: Not Found", { status: 404 });
    const dir = /^https:\/\/api\.github\.com\/repos\/kygura\/tradespace\/contents\/([^?]+)\?ref=([0-9a-f]{40})$/.exec(url);
    if (dir) {
      const rows = Object.keys(files).filter((p) => p.startsWith(`${dir[1]}/`)).map((p) => ({ name: p.split("/").pop(), path: p, sha: `${dir[2]!.slice(0, 1)}-${p}`, type: "file" }));
      return rows.length ? Response.json(rows) : new Response("not found", { status: 404 });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { f, calls, setHead: (s: string) => (head = s) };
}

describe("ghReadConfig", () => {
  test("the token when there is one, the public repo only with RADAR_PUBLIC_READ=1, else null", () => {
    expect(ghReadConfig({ RADAR_GITHUB_TOKEN: "t" })).toEqual({ repo: "kygura/tradespace", branch: "main", token: "t" });
    expect(ghReadConfig({})).toBeNull();
    expect(ghReadConfig({ RADAR_PUBLIC_READ: "0" })).toBeNull();
    expect(ghReadConfig({ RADAR_PUBLIC_READ: "1" })).toEqual({ repo: "kygura/tradespace", branch: "main", token: null, cacheMin: 5 });
    expect(ghReadConfig({ RADAR_PUBLIC_READ: "1", RADAR_REPO: "me/fork", RADAR_BRANCH: "dev", RADAR_PUBLIC_READ_CACHE: "15m" })).toEqual({ repo: "me/fork", branch: "dev", token: null, cacheMin: 15 });
    // The cache is a timeframe, kept between 1m and 1h.
    expect(ghReadConfig({ RADAR_PUBLIC_READ: "1", RADAR_PUBLIC_READ_CACHE: "4h" })!.cacheMin).toBe(60);
    expect(ghReadLabel(ghReadConfig({ RADAR_PUBLIC_READ: "1" })!)).toBe("github main without a token, 5m cache");
    expect(ghReadLabel(ghReadConfig({ RADAR_GITHUB_TOKEN: "t" })!)).toBe("github main");
  });
});

describe("public reads", () => {
  test("a file is read at the head commit with no token, cached by commit; the head is re-asked once per cache", async () => {
    const gh = fakeGithub({ "radar/zones.json": "Z" });
    let now = 0;
    const cfg = { ...ghReadConfig({ RADAR_PUBLIC_READ: "1" })!, now: () => now };
    expect(await readFile(cfg, "main", "radar/zones.json", gh.f)).toBe("Z@a");
    expect(gh.calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/kygura/tradespace/commits/main", `https://raw.githubusercontent.com/kygura/tradespace/${SHA1}/radar/zones.json`]);
    expect(gh.calls.every((c) => c.auth === null)).toBe(true);
    // A tick later: nothing fetched.
    now = 4 * M;
    expect(await readFile(cfg, "main", "radar/zones.json", gh.f)).toBe("Z@a");
    expect(gh.calls).toHaveLength(2);
    // After the cache, the head is asked again; unchanged, the file is not re-read.
    now = 6 * M;
    expect(await readFile(cfg, "main", "radar/zones.json", gh.f)).toBe("Z@a");
    expect(gh.calls).toHaveLength(3);
    // A new commit: read again at it.
    gh.setHead(SHA2);
    now = 12 * M;
    expect(await readFile(cfg, "main", "radar/zones.json", gh.f)).toBe("Z@b");
    expect(gh.calls.at(-1)!.url).toBe(`https://raw.githubusercontent.com/kygura/tradespace/${SHA2}/radar/zones.json`);
    // A missing file is null.
    expect(await readFile(cfg, "main", "radar/nope.json", gh.f)).toBeNull();
  });

  test("a refused head keeps the last commit seen and waits a cache before asking again; with none seen it throws", async () => {
    let up = true;
    let asked = 0;
    const gh = fakeGithub({ "radar/config.json": "C" }, { head: () => (asked++, up ? SHA1 : null) });
    let now = 0;
    const cfg = { ...ghReadConfig({ RADAR_PUBLIC_READ: "1" })!, now: () => now };
    expect(await readFile(cfg, "main", "radar/config.json", gh.f)).toBe("C@a");
    up = false;
    now = 10 * M;
    expect(await readFile(cfg, "main", "radar/config.json", gh.f)).toBe("C@a");
    now = 11 * M;
    expect(await readFile(cfg, "main", "radar/config.json", gh.f)).toBe("C@a");
    expect(asked).toBe(2);
    const cold = fakeGithub({}, { head: () => null });
    await expect(readFile(cfg, "main", "radar/config.json", cold.f)).rejects.toThrow("github 403");
  });

  test("a folder is listed once per commit", async () => {
    const gh = fakeGithub({ "narratives/a.json": "{}", "narratives/b.json": "{}" });
    const cfg = ghReadConfig({ RADAR_PUBLIC_READ: "1" })!;
    const a = await listDir(cfg, "main", "narratives", gh.f);
    expect(a.map((x) => x.name)).toEqual(["a.json", "b.json"]);
    expect(await listDir(cfg, "main", "narratives", gh.f)).toEqual(a);
    expect(gh.calls.filter((c) => c.url.includes("/contents/"))).toHaveLength(1);
    expect(await listDir(cfg, "main", "missing", gh.f)).toEqual([]);
  });

  test("with the token, reads go through the contents API with it, as before", async () => {
    const gh = fakeGithub({});
    const seen: Array<{ url: string; auth: string | null }> = [];
    const f = (async (u: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(u), auth: new Headers(init?.headers).get("authorization") });
      return new Response("T");
    }) as typeof fetch;
    expect(await readFile(ghReadConfig({ RADAR_GITHUB_TOKEN: "tok" })!, "main", "radar/zones.json", f)).toBe("T");
    expect(seen).toEqual([{ url: "https://api.github.com/repos/kygura/tradespace/contents/radar/zones.json?ref=main", auth: "Bearer tok" }]);
    expect(gh.calls).toEqual([]);
  });
});

describe("the readers without a token", () => {
  const narrative = JSON.stringify({ title: "Fed cuts in December", status: "open", odds: 0.6, outcome: "cut", expectedBy: "2026-12-17", assets: [{ symbol: "BTC", ifYes: "up" }] });

  test("loadNarratives reads main live with RADAR_PUBLIC_READ=1 and the deployed copy when GitHub fails", async () => {
    const files = { "narratives/fed-cut-dec.json": narrative };
    const f = (async (u: RequestInfo | URL) => {
      const url = String(u);
      if (url.includes("/commits/main")) return new Response(SHA1);
      if (url.includes("/contents/narratives?ref=")) return Response.json([{ name: "fed-cut-dec.json", path: "narratives/fed-cut-dec.json", sha: "x", type: "file" }]);
      if (url.endsWith("/narratives/fed-cut-dec.json")) return new Response(files["narratives/fed-cut-dec.json"]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const r = await loadNarratives({ RADAR_PUBLIC_READ: "1", RADAR_NARRATIVES_DIR: "/nonexistent" }, f);
    expect(r.list.map((n) => n.slug)).toEqual(["fed-cut-dec"]);
    expect(r.note).toBe("1 open of 1 (github main without a token, 5m cache)");

    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    writeFileSync(join(dir, "fed-cut-dec.json"), narrative);
    const down = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const d = await loadNarratives({ RADAR_PUBLIC_READ: "1", RADAR_NARRATIVES_DIR: dir }, down);
    expect(d.list.map((n) => n.slug)).toEqual(["fed-cut-dec"]);
    expect(d.note).toContain("(deployed copy)");
    expect(d.note).toContain("github 503");
  });

  test("loadEvents and loadAssets read main live, and the deployed copy when GitHub fails", async () => {
    const gh = fakeGithub({
      "radar/events.json": "",
      "radar/assets.json": "",
    });
    const events = JSON.stringify({ events: [{ id: "ecb-dec", name: "ECB decision", kind: "cb", at: "2026-12-17T13:15:00Z", impact: "high" }] });
    const assets = JSON.stringify({ assets: [{ symbol: "BTC", class: "crypto", venues: ["hyperliquid"], hl: "BTC" }, { symbol: "NVDA", class: "equity", venues: ["propr"], hl: "xyz:NVDA" }] });
    const f = (async (u: RequestInfo | URL, init?: RequestInit) => {
      const url = String(u);
      if (url.endsWith("/radar/events.json")) return new Response(events);
      if (url.endsWith("/radar/assets.json")) return new Response(assets);
      return gh.f(u, init);
    }) as typeof fetch;
    const env = { RADAR_PUBLIC_READ: "1", RADAR_CONTROL_DIR: "/nonexistent" };
    const e = await loadEvents(env, f);
    expect(e.events.some((x) => x.id === "ecb-dec")).toBe(true);
    expect(e.note).toContain("(github main without a token, 5m cache)");
    expect((await loadAssets(env, f)).map((a) => a.symbol)).toEqual(["BTC", "NVDA"]);

    const down = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "radar-"));
    writeFileSync(join(dir, "events.json"), events);
    writeFileSync(join(dir, "assets.json"), assets);
    const local = { RADAR_PUBLIC_READ: "1", RADAR_CONTROL_DIR: dir };
    expect((await loadEvents(local, down)).note).toContain("(deployed copy)");
    expect((await loadAssets(local, down)).map((a) => a.symbol)).toEqual(["BTC", "NVDA"]);
  });
});
