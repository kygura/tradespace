import { describe, expect, test } from "bun:test";
import { ago, fmt, parseNum, pct, px, rMult, signClass, usd, usdCompact, usdSigned } from "./num";

describe("parseNum", () => {
  test("Spanish thousands dot: 91.200 is 91200", () => {
    expect(parseNum("91.200")).toBe(91200);
    expect(parseNum("1.234.567")).toBe(1234567);
  });
  test("Spanish decimal comma and mixed separators", () => {
    expect(parseNum("0,5")).toBe(0.5);
    expect(parseNum("91.200,50")).toBe(91200.5);
    expect(parseNum("91,200.50")).toBe(91200.5);
    expect(parseNum("1,234")).toBe(1234);
  });
  test("plain decimals stay decimals", () => {
    expect(parseNum("1850.5")).toBe(1850.5);
    expect(parseNum("0.25")).toBe(0.25);
    expect(parseNum("0.105")).toBe(0.105);
    expect(parseNum("0,045")).toBe(0.045);
    expect(parseNum(42)).toBe(42);
  });
  test("currency signs and spaces are dropped; rubbish is NaN", () => {
    expect(parseNum(" $1 200 ")).toBe(1200);
    expect(parseNum("")).toBeNaN();
    expect(parseNum("abc")).toBeNaN();
  });
});

describe("printing", () => {
  test("dollars carry a typographic minus and no cents", () => {
    expect(usd(1204.4)).toBe("$1,204");
    expect(usd(-1204.4)).toBe("−$1,204");
    expect(usd(null)).toBe("—");
    expect(usdSigned(120)).toBe("+$120");
    expect(usdSigned(-80)).toBe("−$80");
    expect(usdSigned(0)).toBe("$0");
  });
  test("compact dollars", () => {
    expect(usdCompact(1_450_000_000)).toBe("$1.45B");
    expect(usdCompact(13_180_000)).toBe("$13.2M");
    expect(usdCompact(2_800)).toBe("$2.8K");
    expect(usdCompact(NaN)).toBe("—");
  });
  test("percent and R are always signed", () => {
    expect(pct(1.234)).toBe("+1.23%");
    expect(pct(-0.4)).toBe("−0.4%");
    expect(pct(0)).toBe("0%");
    expect(rMult(1.8)).toBe("+1.8R");
    expect(rMult(-1)).toBe("−1R");
    expect(rMult(-0.01, 1)).toBe("0R");
    expect(rMult(undefined)).toBe("—");
  });
  test("prices keep six significant digits", () => {
    expect(px(91234.56)).toBe("91,234.6");
    expect(px(0.0123456)).toBe("0.0123456");
    expect(fmt(2)).toBe("2");
  });
  test("sign class: text token, neutral at zero or missing", () => {
    expect(signClass(1)).toBe("text-green-text");
    expect(signClass(-1)).toBe("text-red-text");
    expect(signClass(0)).toBe("text-text-secondary");
    expect(signClass(null)).toBe("text-text-secondary");
  });
  test("ago", () => {
    const now = Date.parse("2026-11-16T12:00:00Z");
    expect(ago("2026-11-16T11:59:30Z", now)).toBe("just now");
    expect(ago("2026-11-16T11:30:00Z", now)).toBe("30 min ago");
    expect(ago("2026-11-16T07:00:00Z", now)).toBe("5 h ago");
    expect(ago("2026-11-13T12:00:00Z", now)).toBe("3 d ago");
    expect(ago(null, now)).toBe("");
  });
});
