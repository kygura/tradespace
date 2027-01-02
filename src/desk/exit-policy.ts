// How daily and weekly trades are held and ended, and the targets to use when the agent names none: one dated record the
// owner writes on the server (exits-cli.ts). Code and the routine read it; neither writes it. No value has a default, and
// with no record nothing here applies.
import { z } from "zod";
import type { Kv } from "../journal/store.ts";

export const EXITS_KEY = "desk:exits";
const TARGET_TF = ["15m", "1h", "4h", "1d", "1w"] as const;
const day = z.iso.date();
const PolicySchema = z.strictObject({
  /** Timeframes whose mandate trades rest no take-profit and are held. */
  hold: z.array(z.enum(["1d", "1w"])),
  /** The chart whose close past the setup's invalidation level ends a held trade; "own": the setup's chart. */
  close: z.enum(["1d", "1w", "own", "none"]),
  /** The chart whose swings a held trade's stop follows. */
  trail: z.enum(["1d", "1w", "1M", "none"]),
  /** Target as a multiple of the risk, per timeframe, when the agent names none. */
  fallbackR: z.partialRecord(z.enum(TARGET_TF), z.number().positive().max(100)),
  /** The last day new trades take this record. Trades already held keep following the latest one. */
  until: day,
  /** The owner's own words, if he gave any. */
  note: z.string().max(600),
  setAt: z.string(),
});
export type ExitPolicy = z.infer<typeof PolicySchema>;

export const isCurrent = (p: ExitPolicy, now: number): boolean => now < Date.parse(p.until) + 86_400_000;

export async function readExitPolicy(kv: Kv): Promise<ExitPolicy | null> {
  return PolicySchema.safeParse(await kv.get(EXITS_KEY)).data ?? null;
}

/** The record as the owner typed it (hold=1d,1w close=own trail=1M until=.. fallback=4h:3,1d:4), or an error. */
export function cleanExitPolicy(raw: Record<string, string>, now: number): ExitPolicy {
  const { hold, fallback, note, ...rest } = raw;
  const list = (v: string | undefined) => (v == null ? undefined : v === "none" ? [] : v.split(","));
  const p = PolicySchema.parse({
    ...rest,
    hold: list(hold),
    fallbackR: fallback == null ? undefined : Object.fromEntries((list(fallback) as string[]).map((x) => [x.split(":")[0], Number(x.split(":")[1])])),
    note: note ?? "",
    setAt: new Date(now).toISOString(),
  });
  if (!isCurrent(p, now)) throw new Error("until: a past day");
  return p;
}

export async function setExitPolicy(kv: Kv, raw: Record<string, string>, now: number): Promise<ExitPolicy> {
  const p = cleanExitPolicy(raw, now);
  await kv.set(EXITS_KEY, p);
  return p;
}

/** No new trade takes the record after this; trades already held keep following it. */
export async function endExitPolicy(kv: Kv, now: number): Promise<void> {
  const p = await readExitPolicy(kv);
  if (!p) throw new Error("there is no exit record");
  await kv.set(EXITS_KEY, { ...p, until: new Date(now - 86_400_000).toISOString().slice(0, 10) });
}

/** A submitted setup with no target gets the owner's fallback for its timeframe, measured from the nearest entry and the
 * stop. With no record, no value for that chart or a market entry it is left as it is, and refused for having none. */
export function withFallbackTarget(raw: Record<string, unknown>, p: ExitPolicy | null, now: number): Record<string, unknown> {
  const entries = raw.entries as number[] | undefined, stop = raw.stop as number | undefined;
  const r = p && isCurrent(p, now) ? p.fallbackR[raw.timeframe as (typeof TARGET_TF)[number]] : undefined;
  if ((raw.targets as unknown[] | undefined)?.length || !r || !entries?.length || typeof stop !== "number") return raw;
  const long = raw.side === "long";
  const entry = long ? Math.max(...entries) : Math.min(...entries);
  return { ...raw, targets: [Number((entry + r * (entry - stop)).toPrecision(8))] };
}
