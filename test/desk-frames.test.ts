// The desk's HTF and LTF thesis documents (src/desk/frames.ts): validation, cadence, the wake keys while due, the agent
// routes the routine writes through, and the desk reading them into its wakes.
import { describe, expect, test } from "bun:test";
import { checkMarkdown, dueKeys, frameCadence, framesText, readFrames, writeFrame, FRAME_HISTORY_KEY } from "../src/desk/frames.ts";
import { InputError } from "../src/core/risk.ts";
import { MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 11, 8, 12);
const MIN = 60_000;
const DOC = `## Bias
Neutral to short below 92K.

## Levels
| Level | Kind | What happens there |
| --- | --- | --- |
| 92,000 | resistance | the breakdown level; a 4h close above flips the bias |
| 84,500 | liquidity pocket | longs stacked under the Dec 5 low |

## Plan
- Short: 91.5K to 92K, stop 93.2K, target 86K.
- Long: only after a sweep of 84.5K and a 1h reclaim.

## Flips it
A 4h close above 92K with OI rising.
`;

describe("thesis documents", () => {
  test("an asset's text needs a Levels table; empty and oversize are refused", () => {
    expect(checkMarkdown(DOC)).toBeNull();
    expect(checkMarkdown("")).toContain("empty");
    expect(checkMarkdown("## Bias\nlong")).toContain("Levels");
    expect(checkMarkdown("## Levels\n| a | b |\n| - | - |\n\n## Plan")).toContain("at least one level");
    expect(checkMarkdown("## Levels\n| a |\n| 1 |\n" + "x".repeat(8100))).toContain("over");
  });

  test("cadence comes from timeframes; defaults 1d and 4h, a bad value keeps the default", () => {
    expect(frameCadence({})).toEqual({ htf: 1440, ltf: 240 });
    expect(frameCadence({ DESK_HTF_EVERY: "1d", DESK_LTF_EVERY: "30m" })).toEqual({ htf: 1440, ltf: 30 });
    expect(frameCadence({ DESK_LTF_EVERY: "soon" }).ltf).toBe(240);
  });

  test("written once, read back, due again after its cadence; history kept", async () => {
    const kv = new MemoryKv();
    const cad = frameCadence({ DESK_HTF_EVERY: "4h", DESK_LTF_EVERY: "1h" });
    let v = await readFrames(kv, cad, NOW);
    expect(v.map((x) => [x.frame, x.due, x.doc])).toEqual([["htf", true, null], ["ltf", true, null]]);
    await writeFrame(kv, { frame: "htf", markdown: DOC, reason: "lost 92K on the 4h" }, "agent", NOW);
    v = await readFrames(kv, cad, NOW + 30 * MIN);
    expect(v[0]).toMatchObject({ frame: "htf", due: false, ageMin: 30, every: "4h" });
    expect(v[0]!.doc!.markdown).toContain("| 92,000 |");
    expect((await readFrames(kv, cad, NOW + 241 * MIN))[0]!.due).toBe(true);
    expect((await kv.list(FRAME_HISTORY_KEY, 10)).length).toBe(1);
  });

  test("bad writes are input errors and change nothing", async () => {
    const kv = new MemoryKv();
    await expect(writeFrame(kv, { frame: "weekly", markdown: DOC, reason: "x" }, "agent", NOW)).rejects.toBeInstanceOf(InputError);
    await expect(writeFrame(kv, { frame: "ltf", markdown: " ", reason: "x" }, "agent", NOW)).rejects.toBeInstanceOf(InputError);
    await expect(writeFrame(kv, { frame: "ltf", markdown: DOC, reason: " " }, "agent", NOW)).rejects.toBeInstanceOf(InputError);
    expect((await readFrames(kv, frameCadence({}), NOW))[1]!.doc).toBeNull();
  });

  test("one wake key per frame per cadence window; the snapshot text has no age, so it is stable between writes", async () => {
    const kv = new MemoryKv();
    const cad = frameCadence({ DESK_HTF_EVERY: "4h", DESK_LTF_EVERY: "1h" });
    await writeFrame(kv, { frame: "htf", markdown: DOC, reason: "lost 92K" }, "agent", NOW - 300 * MIN);
    const a = await readFrames(kv, cad, NOW);
    const b = await readFrames(kv, cad, NOW + 20 * MIN);
    const k = dueKeys(a, cad, NOW);
    expect(k.map((x) => x.frame)).toEqual(["htf", "ltf"]);
    expect(k[0]!.reason).toContain("last written 300m ago");
    expect(k[1]!.reason).toContain("never written");
    expect(dueKeys(b, cad, NOW + 20 * MIN).map((x) => x.key)).toEqual(k.map((x) => x.key));
    expect(dueKeys(b, cad, NOW + 61 * MIN)[1]!.key).not.toBe(k[1]!.key);
    expect(framesText(a)).toBe(framesText(b));
    expect(framesText(a)).toContain("HTF (1d / 4h), rewrite every 4h: written");
  });
});

describe("the agent routes", async () => {
  const { createApp } = await import("../src/journal/app.ts");
  const { Journal } = await import("../src/journal/store.ts");
  const ENV_KEY = "k".repeat(16) + "0123456789abcdef";
  const kv = new MemoryKv();
  const app = createApp({ env: { AGENT_KEY: ENV_KEY }, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW } });
  const call = (path: string, init: { method?: string; json?: unknown } = {}) =>
    app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: { authorization: `Bearer ${ENV_KEY}` }, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));

  test("the routine's key rewrites a document and reads both back; a bad one is a 400", async () => {
    const w = await call("/api/v1/frames/ltf", { method: "PUT", json: { markdown: DOC, reason: "the 1h plan after the CPI print" } });
    expect(w.status).toBe(200);
    expect(((await w.json()) as { by: string }).by).toBe("agent");
    const r = (await (await call("/api/v1/frames")).json()) as { frames: Array<{ frame: string; doc: { reason: string } | null }> };
    expect(r.frames.find((x) => x.frame === "ltf")!.doc!.reason).toBe("the 1h plan after the CPI print");
    expect((await call("/api/v1/frames/ltf", { method: "PUT", json: { markdown: "", reason: "x" } })).status).toBe(400);
    expect((await call("/api/v1/frames/weekly", { method: "PUT", json: { markdown: DOC, reason: "x" } })).status).toBe(400);
  });
});
