// The Perps Tape reads, cached in process so the scan, the desk and the agent tool share one fetch per timeframe:
// the BTC and ETH read every TAPE_EVERY (default 15m), the movers every TAPE_MOVERS_EVERY (default 1h), both written as
// timeframes. Nothing goes to the shared store: a fresh process reads again on first use.
import type { Fetch } from "../http.ts";
import { tfEnv } from "../timeframe.ts";
import { moversLine, readMovers, type Mover } from "./movers.ts";
import { readTape, TAPE_COINS, tapeLines, type TapeRead } from "./read.ts";

type Env = Record<string, string | undefined>;

export type TapeSnapshot = {
  at: number;
  reads: Record<string, TapeRead>;
  movers: Mover[] | null;
  moversAt: number | null;
  gaps: Record<string, string[]>;
  lines: string[];
};

export const tapeEveryMs = (env: Env) => tfEnv(env, ["TAPE_EVERY"], 15, 5, 240) * 60_000;
export const moversEveryMs = (env: Env) => tfEnv(env, ["TAPE_MOVERS_EVERY"], 60, 15, 1440) * 60_000;

type Cache = { tape?: { at: number; reads: Record<string, TapeRead>; gaps: Record<string, string[]> }; movers?: { at: number; list: Mover[] } };
// One cache per fetch function, so a test's stand-in never reads another's data.
const caches = new WeakMap<Fetch, Cache>();

export function snapshotLines(reads: Record<string, TapeRead>, movers: Mover[] | null): string[] {
  return [...Object.values(reads).flatMap(tapeLines), ...(movers ? [moversLine(movers)] : [])];
}

/** The reads, from cache while fresh. Never throws: a coin that cannot be read is left out with its gaps. */
export async function tapeSnapshot(o: { fetch?: Fetch; now?: number; env?: Env; fresh?: boolean; movers?: boolean } = {}): Promise<TapeSnapshot> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now();
  const env = o.env ?? {};
  const c = caches.get(f) ?? {};
  caches.set(f, c);
  if (o.fresh || !c.tape || now - c.tape.at >= tapeEveryMs(env) || now < c.tape.at) {
    const reads: Record<string, TapeRead> = {};
    const gaps: Record<string, string[]> = {};
    await Promise.all(
      TAPE_COINS.map(async (coin) => {
        const r = await readTape(coin, f, now, env).catch((e) => ({ read: null, gaps: [String(e instanceof Error ? e.message : e)] }));
        if (r.read) reads[coin] = r.read;
        if (r.gaps.length) gaps[coin] = r.gaps;
      }),
    );
    c.tape = { at: now, reads, gaps };
  }
  const tape = c.tape;
  if (o.movers !== false && (o.fresh || !c.movers || now - c.movers.at >= moversEveryMs(env) || now < c.movers.at)) {
    const list = await readMovers(f).catch(() => null);
    if (list) c.movers = { at: now, list };
    else if (!c.movers) tape.gaps.movers = ["okx tickers unread"];
  }
  const movers = o.movers === false ? null : (c.movers?.list ?? null);
  return { at: tape.at, reads: tape.reads, movers, moversAt: o.movers === false ? null : (c.movers?.at ?? null), gaps: tape.gaps, lines: snapshotLines(tape.reads, movers) };
}
