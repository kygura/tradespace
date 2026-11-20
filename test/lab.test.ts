import { describe, expect, test } from "bun:test";
import { ideaLab, parseStance, readLab, type LabCache } from "../src/lab.ts";

const NOW = Date.UTC(2026, 10, 20, 9, 13);
const side = (meanDailyBps: number | null, counted: number) => ({ total: 3, firing: counted, counted, days: 120, meanDailyBps, rules: [] });
const result = (asset: string, s: string) => ({ asset, asOf: "2026-11-19", trend: "down", side: s, long: side(4.2, 2), short: side(null, 0), reasons: [], warnings: [] });

describe("Lab stance (hypertrade lab_stance)", () => {
  test("off without LAB_URL: nothing is fetched and the previous cache is kept", async () => {
    const venues: Record<string, string> = {};
    const f = (async () => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    expect(await readLab(null, ["BTC"], f, NOW, {}, venues)).toBeNull();
    expect(venues.lab).toBe("off");
  });

  test("one bearer POST per coin, parsed, cached for the UTC day; a failed coin keeps the last stance and is retried", async () => {
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    let failEth = true;
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { asset: string };
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization"), body });
      if (body.asset === "ETH" && failEth) return new Response(JSON.stringify({ ok: false, error: "no price for ETH" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, result: result(body.asset, "long") }), { status: 200 });
    }) as typeof fetch;
    const env = { LAB_URL: "https://lab.example/", LAB_API_TOKEN: "t0k" };
    const venues: Record<string, string> = {};
    const old: LabCache = { day: "2026-11-19", stances: { ETH: parseStance(result("ETH", "short"))! }, error: null };

    const first = (await readLab(old, ["BTC", "ETH"], f, NOW, env, venues))!;
    expect(calls.map((c) => c.url)).toEqual(["https://lab.example/api/lab/tools/lab_stance", "https://lab.example/api/lab/tools/lab_stance"]);
    expect(calls[0]).toMatchObject({ auth: "Bearer t0k", body: { asset: "BTC" } });
    expect(first.stances.BTC).toMatchObject({ side: "long", trend: "down", longBps: 4.2, longRules: 2, shortBps: null });
    expect(first.stances.ETH!.side).toBe("short"); // yesterday's, kept
    expect(venues.lab).toContain("ETH: no price for ETH");

    failEth = false;
    const second = (await readLab(first, ["BTC", "ETH"], f, NOW + 3_600_000, env, venues))!;
    expect(second.error).toBeNull();
    expect(second.stances.ETH!.side).toBe("long");
    const n = calls.length;
    expect(await readLab(second, ["BTC", "ETH"], f, NOW + 7_200_000, env, venues)).toBe(second);
    expect(calls.length).toBe(n);
    expect(venues.lab).toBe("cached 2026-11-20");
  });

  test("an answer that is not a stance is refused", () => {
    expect(parseStance({ asset: "BTC", asOf: "2026-11-19", side: "sideways", long: {}, short: {} })).toBeNull();
    expect(parseStance(null)).toBeNull();
  });

  test("the note says which side pays and how the idea sits against it; no stance, no note", () => {
    const cache: LabCache = { day: "2026-11-20", stances: { BTC: parseStance(result("BTC", "long"))!, ETH: parseStance(result("ETH", "flat"))! }, error: null };
    expect(ideaLab({ coin: "BTC", side: "long" }, cache)).toEqual({ side: "long", fit: "with", note: "Lab 2026-11-19: long pays in a downtrending market (+4.2 bps/day, 2 rules), this idea is with it" });
    expect(ideaLab({ coin: "BTC", side: "short" }, cache)!.fit).toBe("against");
    expect(ideaLab({ coin: "ETH", side: "short" }, cache)).toMatchObject({ fit: "neutral", note: "Lab 2026-11-19: no firing rule pays on either side in a downtrending market" });
    expect(ideaLab({ coin: "SOL", side: "long" }, cache)).toBeUndefined();
    expect(ideaLab({ coin: "BTC", side: "long" }, null)).toBeUndefined();
  });
});
