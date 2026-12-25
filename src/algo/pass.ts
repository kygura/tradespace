// One pass of the algo loop (src/server/main.ts): the real accounts' algos, then the paper account's, each in its own store.
import { KeyStore } from "../core/auth.ts";
import type { TradeCtx } from "../core/propr.ts";
import { paperCtx } from "../paper/index.ts";
import { tickAlgos } from "./run.ts";
import { BEAT_KEY } from "./store.ts";

export async function algoPass(ctx: TradeCtx, log?: (m: string) => void): Promise<{ real: number; paper: number }> {
  const keys = await new KeyStore(ctx.kv).all();
  const revoked = new Set(keys.filter((k) => k.revoked_at).map((k) => k.id));
  const errors: string[] = [];
  const one = async (c: TradeCtx, what: string) => {
    try {
      await c.kv.set(BEAT_KEY, (ctx.now ?? Date.now)());
      return await tickAlgos(c, { auditKv: ctx.kv, revoked, log });
    } catch (e) {
      errors.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  };
  const real = await one(ctx, "real accounts");
  // Paper never waits for, or fails with, the real ones.
  const paper = await one(paperCtx(ctx), "paper");
  if (errors.length) throw new Error(errors.join("; "));
  return { real, paper };
}
