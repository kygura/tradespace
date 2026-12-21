// The one trading state (src/orders/state.ts): every order path reads TRADING_ENABLED and PROPR_KILL through it.
// TRADING_ENABLED not true sends nothing at all; the kill switch stops entries, never the way out.
import { describe, expect, test } from "bun:test";
import { entryStateReasons, reduceStateReasons, switchesFromEnv, tradingState } from "../src/orders/state.ts";
import { resolveMode } from "../src/exec/execute.ts";

const w = (env: Record<string, string>) => switchesFromEnv(env);

describe("tradingState", () => {
  test("one live switch: only TRADING_ENABLED=true is live", () => {
    expect(tradingState({})).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "true" })).toBe("live");
    expect(tradingState({ TRADING_ENABLED: "yes" })).toBe("live");
    expect(tradingState({ TRADING_ENABLED: "false" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "nope" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "  " })).toBe("off");
    expect(tradingState({ PROPR_LIVE: "true" })).toBe("off");
    expect(tradingState({ TRADING_ENABLED: "true", PROPR_KILL: "true" })).toBe("halt_entries");
    expect(tradingState({ PROPR_KILL: "1" })).toBe("off");
  });
  test("entries: the kill switch refuses dry runs too; TRADING_ENABLED not true refuses only live", () => {
    expect(entryStateReasons(w({ TRADING_ENABLED: "true", PROPR_KILL: "true" }), false).join()).toMatch(/kill switch/);
    expect(entryStateReasons(w({ PROPR_KILL: "true" }), false).join()).toMatch(/kill switch/);
    expect(entryStateReasons(w({}), false)).toEqual([]);
    expect(entryStateReasons(w({ TRADING_ENABLED: "false" }), false)).toEqual([]);
    expect(entryStateReasons(w({}), true).join()).toMatch(/TRADING_ENABLED=true/);
    expect(entryStateReasons(w({ TRADING_ENABLED: "false" }), true).join()).toMatch(/TRADING_ENABLED=true/);
    expect(entryStateReasons(w({ TRADING_ENABLED: "true" }), true)).toEqual([]);
  });
  test("cancels and closes: the kill switch never blocks them; going live needs TRADING_ENABLED=true", () => {
    for (const env of [{ TRADING_ENABLED: "true", PROPR_KILL: "true" }, { TRADING_ENABLED: "true" }] as Record<string, string>[])
      expect([env, reduceStateReasons(w(env), true)]).toEqual([env, []]);
    for (const env of [{}, { TRADING_ENABLED: "false" }, { TRADING_ENABLED: "false", PROPR_KILL: "true" }] as Record<string, string>[])
      expect(reduceStateReasons(w(env), true).join()).toMatch(/TRADING_ENABLED=true/);
    expect(reduceStateReasons(w({}), false)).toEqual([]);
  });
  test("the executor reads the same state: the kill switch stops it, TRADING_ENABLED not true keeps it dry", () => {
    const live = { TRADING_ENABLED: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" };
    expect(resolveMode({ ...live, TRADING_ENABLED: "off" }).mode).toBe("dry_run");
    expect(resolveMode({ ...live, TRADING_ENABLED: "false" }).mode).toBe("dry_run");
    expect(resolveMode({ ...live, PROPR_KILL: "yes" }).mode).toBe("killed");
    expect(resolveMode(live).mode).toBe("live");
  });
});
