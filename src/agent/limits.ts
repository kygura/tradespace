// What stands between an agent's loop and the account besides the checks: how often a key may call, and a request id that
// makes a resend safe.
import { createHash } from "node:crypto";
import type { KeyView } from "../core/auth.ts";
import type { Kv } from "../journal/store.ts";
import type { Tool } from "./tools.ts";

/** What a call counts as. Getting out has its own allowance, so an agent that used up its orders can always cancel, close
 * or stop. */
export type RateClass = "read" | "order" | "exit";
export const RATES: Record<RateClass, { minute: number; day: number }> = {
  read: { minute: 120, day: 30_000 },
  order: { minute: 30, day: 5_000 },
  exit: { minute: 30, day: 5_000 },
};
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;

export const classOf = (tool: Tool, args: Record<string, unknown>): RateClass => (tool.readOnly ? "read" : typeof tool.rate === "function" ? tool.rate(args) : (tool.rate ?? "order"));

/** Count one call on a trade tool; the refusal when the key is over, else null. */
export async function overRate(kv: Kv, key: Pick<KeyView, "id">, tool: Tool, args: Record<string, unknown>, now: number): Promise<{ error: string; retry_after_s: number } | null> {
  if (!tool.scope.startsWith("trade:")) return null;
  const c = classOf(tool, args);
  for (const [span, ms] of [["minute", MINUTE], ["day", DAY]] as const) {
    const slot = Math.floor(now / ms);
    const n = await kv.incrBy(`agent:rate:${key.id}:${c}:${span}:${slot}`, 1, 2 * ms);
    if (n > RATES[c][span]) return { error: `rate limit: ${RATES[c][span]} ${c} calls a ${span} for this key${c === "order" ? " (cancels, closes and stops are counted apart and still go through)" : ""}`, retry_after_s: Math.ceil(((slot + 1) * ms - now) / 1000) };
  }
  return null;
}

type Answer = { status: number; out: unknown };

/**
 * `request_id`: the same id from the same key within 24 hours runs once. A call that went through answers a resend with
 * its first answer and `repeated: true`; one that was refused may be tried again under the same id; one whose outcome is not
 * known (still running, or it broke off) is an error, because a second try could double the order.
 */
export async function once(kv: Kv, key: Pick<KeyView, "id">, tool: Tool, args: Record<string, unknown>, run: (args: Record<string, unknown>) => Promise<Answer>): Promise<Answer> {
  const { request_id: id, ...rest } = args;
  if (!tool.once || id == null || id === "") return run(tool.once ? rest : args);
  if (typeof id !== "string" || id.length > 64) return { status: 400, out: { error: "request_id: text of up to 64 characters" } };
  // A preview does nothing, so there is nothing to protect. The tools read the text "false" as false too.
  if (rest.dry_run !== false && rest.dry_run !== "false") return run(rest);
  const k = `agent:req:${key.id}:${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
  const mark = createHash("sha256").update(JSON.stringify([tool.name, Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1))])).digest("hex").slice(0, 32);
  if (!(await kv.setNx(k, mark, DAY))) {
    const was = await kv.get(k);
    const done = (await kv.get(`${k}:done`)) as Answer | null;
    if (was && was !== mark) return { status: 409, out: { error: "request_id was used for a different call in the last 24 hours: use a new one" } };
    if (done) return { status: done.status, out: done.out && typeof done.out === "object" ? { ...done.out, repeated: true } : done.out };
    return { status: 409, out: { error: "the first call with this request_id has no known outcome yet: read the account (propr_orders, propr_positions, propr_algos) before sending again under a new one" } };
  }
  const a = await run(rest);
  // 502 is a call that broke off: orders may be out. Everything else under 400 went through, and the rest was refused.
  if (a.status < 400) await kv.setNx(`${k}:done`, a, DAY);
  else if (a.status < 500) await kv.del(k);
  return a;
}
