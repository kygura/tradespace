import { expect, test } from "bun:test";
import { CHECKS } from "./checks.ts";
import { PLAIN_CHECKS, plainReasons } from "./words.ts";

test("every check the engine runs has plain words", () => {
  expect(CHECKS.map(([name]) => name).filter((n) => !PLAIN_CHECKS.includes(n))).toEqual([]);
});
test("a joined refusal becomes its causes, without what only follows from them", () => {
  expect(plainReasons(["min_rr: R:R 0.92 (lowest); hard floor 1.2; size_valid: size rounds to zero; min_order_size: smallest rung $0"])).toEqual(["The reward is too small for the risk after fees."]);
  expect(plainReasons(["size_valid: size rounds to zero"])).toEqual(["No size fits: the stop is too wide for the risk."]);
  expect(plainReasons(["The daily room is used up.", "open_risk_cap: x", "open_risk_cap: y"])).toEqual(["The daily room is used up.", "All open trades together would risk too much."]);
});
