// Positions are dynamic: no order and no price level is typed into the code, a prompt or a settings file (CLAUDE.md,
// "Living software rules"). Levels come from the market when they are used; the only stored ones are the setups in the
// inbox. This reads every source, prompt and radar file and fails on a typed one. Tests and fixtures are left out.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

const root = new URL("../", import.meta.url).pathname;
const walk = (p: string): string[] => (statSync(root + p).isDirectory() ? readdirSync(root + p).flatMap((f) => walk(`${p}/${f}`)) : [p]);
const files = ["src", "web/src", "api", "prompts", "radar"]
  .filter((d) => existsSync(root + d))
  .flatMap(walk)
  .filter((f) => /\.(tsx?|md|json)$/.test(f) && !/\.(test|fixture)\.tsx?$/.test(f));

const NUM = String.raw`(?:\d[\d_,]*\.?\d*)`;
/** An order's or a level's field with a number typed in: `stop: 54_100`, `"entries": [46450, 46900]`. */
const FIELD = new RegExp(String.raw`\b(?:entry|entries|stop|stops|target|targets|level|levels|kill|px|lo|hi|invalidation_?[lL]evel)["']?\s*:\s*\[?\s*["']?(${NUM})[kK]?\b`, "g");
/** A coin named beside a price in words: "BTC under 54K", "BTC long ladder 41,000". */
const WORDS = /\b(?:BTC|ETH|SOL|HYPE|Bitcoin|Ether)\b[^\n.;{}]{0,40}?(?<![\d$.,])(\d{2,3}(?:\.\d+)?K\b|\d{1,3},\d{3}\b)/g;

/** An input's hint that reads as a real price: `placeholder="BTC 58500"`, `placeholder="to 63-67K"`. Years and negative results pass. */
const HINT = /placeholder="[^"]*?(?<![\d-])(?!20\d\d\b)(?:\d{3,}|\d[\d.,-]*K\b)[^"]*"/g;

const value = (s: string) => Number(s.replaceAll(/[_,]/g, ""));
export function typedLevels(text: string): string[] {
  const fields = [...text.matchAll(FIELD)].filter((m) => value(m[1]!) >= 100 || /[kK]$/.test(m[0]));
  return [...fields, ...text.matchAll(WORDS), ...text.matchAll(HINT)].map((m) => m[0].trim());
}

/** Files whose numbers in these fields are not prices, each with why. */
const NOT_PRICES: Record<string, string> = {
  "src/eval/core/strategies.ts": "the bounds of a backtest's parameters, in days",
};

describe("no order or price level is typed in", () => {
  test("the check itself finds the kinds that were once there", () => {
    for (const bad of [
      'proposal: { asset: "BTC", entry: "ladder 41,000", stop: 29000, targets: [48000] }',
      '{ kind: "price_vs_level", asset: "BTC", op: "<", level: 54_000 }',
      '"order": { "entry": 49980 }',
      "BTC under 40.8K (a new low)",
      "BTC long ladder 41,000 / 35,000",
      'placeholder="BTC 58500, 66000; ETH 1500"',
      'placeholder="Move the short zone to 63-67K"',
      'placeholder="1950"',
    ]) expect(typedLevels(bad).length).toBeGreaterThan(0);
    for (const ok of ["stop: null", "level: number", "entry: s.entry", "level: 2", "a BTC setup sized on a 100% risk", 'placeholder="-120"', 'placeholder="Required"']) expect(typedLevels(ok)).toEqual([]);
  });

  test("in no source, prompt or radar file", () => {
    expect(files.length).toBeGreaterThan(300);
    const found = files.filter((f) => !(f in NOT_PRICES)).flatMap((f) => typedLevels(readFileSync(root + f, "utf8")).map((m) => `${f}: ${m}`));
    expect(found).toEqual([]);
  });

  test("the files that carried them stay gone: the goal seed, the shipped goal updates, the committed zones", () => {
    for (const f of ["src/goals/seed.ts", "src/goals/updates.ts", "radar/zones.json"]) expect([f, existsSync(root + f)]).toEqual([f, false]);
  });
});
