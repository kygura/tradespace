// The one trading state (src/orders/state.ts): every order path reads TRADING_ENABLED and PROPR_KILL through it.
// Entries stop when off or halted; pulling risk never does, only an unarmed server keeps it dry.
import { describe, expect, test } from "bun:test";
import { entryStateReasons, reduceStateReasons, switchesFromEnv, tradingState } from "../src/orders/state.ts";
import { resolveMode } from "../src/exec/execute.ts";

const w = (env: Record<string, string>) => switchesFromEnv(env);

describe("tradingState", () => {
  test("maps the two switches onto four states", () => {
    expect(tradingState({})).toBe("unarmed");
    expect(tradingState({ TRADING_ENABLED: "true" })).toBe("live");
    expect(tradingState({ TRADING_ENABLED: "yes" })).toBe("live");
    expect(tradingState({ TRADING_ENABLED: "false" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "nope" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "true", PROPR_KILL: "true" })).toBe("halt_entries");
    expect(tradingState({ PROPR_KILL: "1" })).toBe("halt_entries");
    expect(tradingState({ TRADING_ENABLED: "false", PROPR_KILL: "true" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "  ", PROPR_KILL: "false" })).toBe("unarmed");
  });
  test("entries: off and halted refuse dry runs too; unarmed refuses only live", () => {
    expect(entryStateReasons(w({ TRADING_ENABLED: "false" }), false).join()).toMatch(/switched off/);
    expect(entryStateReasons(w({ TRADING_ENABLED: "true", PROPR_KILL: "true" }), false).join()).toMatch(/kill switch/);
    expect(entryStateReasons(w({}), false)).toEqual([]);
    expect(entryStateReasons(w({}), true).join()).toMatch(/TRADING_ENABLED=true/);
    expect(entryStateReasons(w({ TRADING_ENABLED: "true" }), true)).toEqual([]);
  });
  test("cancels and closes: never refused by off or halted; live needs TRADING_ENABLED set", () => {
    for (const env of [{ TRADING_ENABLED: "false" }, { TRADING_ENABLED: "true", PROPR_KILL: "true" }, { TRADING_ENABLED: "false", PROPR_KILL: "true" }, { TRADING_ENABLED: "true" }] as Record<string, string>[])
      expect([env, reduceStateReasons(w(env), true)]).toEqual([env, []]);
    expect(reduceStateReasons(w({}), true).join()).toMatch(/TRADING_ENABLED set/);
    expect(reduceStateReasons(w({ PROPR_KILL: "true" }), true).join()).toMatch(/TRADING_ENABLED set/);
    expect(reduceStateReasons(w({}), false)).toEqual([]);
  });
  test("the executor reads the same state: off and halted stop it, unarmed leaves it to PROPR_LIVE", () => {
    const live = { PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" };
    expect(resolveMode({ ...live, TRADING_ENABLED: "off" }).mode).toBe("killed");
    expect(resolveMode({ ...live, PROPR_KILL: "yes" }).mode).toBe("killed");
    expect(resolveMode(live).mode).toBe("live");
  });
});
