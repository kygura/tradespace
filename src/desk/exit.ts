// How a daily or weekly trade the desk armed itself (inside a mandate) ends. The engine rests a take-profit for half at
// the first target (Intent.exit "trail"); this pass closes the position on a daily or weekly close past the level that
// breaks the thesis, and once the first target has traded it trails the stop behind the chart's swings. The levels are
// the setup's own and the market's. Nothing here adds size or loosens a stop; off auto, the owner is asked instead.
import { readModes } from "../engine/modes.ts";
import { TF_HOURS } from "../timeframe.ts";
import { roundPx } from "../exec/guards.ts";
import { tightRound } from "../guard/upkeep.ts";
import { qtyDecimals } from "./risk.ts";
import { trailedStop } from "./conjecture.ts";
import type { ConjectureDeps } from "./conjecture-run.ts";
import { changeInbox, modeOf, readInboxIfMoved, withEvent, type ManualSetup } from "./inbox.ts";

export const runsExitRule = (s: Pick<ManualSetup, "mandate" | "timeframe" | "invalidationLevel">): boolean => !!s.mandate && (s.timeframe === "1d" || s.timeframe === "1w") && s.invalidationLevel != null;

export async function runExits(d: ConjectureDeps, mids: Record<string, number>): Promise<string[]> {
  const out: string[] = [];
  if (d.inspect || !d.positions) return out;
  const items = (await readInboxIfMoved(d.kv)).items.filter((x) => runsExitRule(x) && x.fired && !x.runner?.done);
  if (!items.length) return out;
  const modes = await readModes(d.kv);
  for (const s of items) {
    try {
      const now = d.ctx.now(), at = new Date(now).toISOString(), long = s.side === "long", mark = mids[s.coin] ?? 0, tf = s.timeframe as "1d" | "1w";
      const save = (runner: NonNullable<ManualSetup["runner"]>, what: string) =>
        changeInbox(d.kv, now, (doc) => ({ doc: { ...doc, items: doc.items.map((x) => (x.id === s.id ? withEvent({ ...x, runner }, at, "desk", what) : x)) }, out: null }));
      // One position per coin and account (the engine's same_coin check), so what is held here is this trade's.
      const held = [];
      for (const id of s.accounts) {
        const pid = d.ctx.accounts.find((a) => a.id === id)?.proprAccountId;
        const p = pid ? await d.positions.read(pid, s.coin, s.side) : null;
        if (p) held.push({ id, pid: pid!, ...p });
      }
      if (!held.length) {
        const over = !!s.runner?.since || (!!s.expiresAt && Date.parse(s.expiresAt) <= now);
        if (over) await save({ ...s.runner, done: at }, "no position left: the exit rule is done with it");
        continue;
      }
      const since = s.runner?.since ?? at;
      if (!s.runner?.since) await save({ since }, "position open: the exit rule watches it");
      const span = TF_HOURS[tf] * 3_600_000, level = s.invalidationLevel!;
      const bars = (await d.ctx.market.candles(s.coin, tf, 60)).filter((b) => b.t + span <= now);
      const ask = (key: string, text: string) => d.wake({ id: `exit-${key}-${s.id}`, severity: "high", text: `Setup ${s.id} ${s.side} ${s.coin}: ${text}`, detail: { type: "setup_exit", setupId: s.id, coin: s.coin } });
      const auto = (id: string) => !d.ctx.dry && modeOf(modes, id) === "auto";

      if (bars.some((b) => b.t + span > Date.parse(s.fired!.at) && (long ? b.c < level : b.c > level))) {
        const why = `a ${tf} close ${long ? "under" : "over"} ${level} broke its thesis level`;
        for (const h of held) {
          // Asked again each pass until the account shows it gone: the close is reduce-only.
          if (auto(h.id)) out.push(`setup ${s.id} ${h.id}: ${why}, ${await d.positions.reduce(h.pid, h.pos, 1)}`);
          else await ask(`close-${h.id}`, `${why}. Close it by hand on ${h.id}.`);
        }
        continue;
      }

      let taken = s.runner?.taken;
      if (!taken) {
        const r = d.range ? await d.range(s.coin, Date.parse(since), now).catch(() => null) : null;
        const best = long ? Math.max(mark, r?.hi ?? 0) : Math.min(mark || Infinity, r?.lo || Infinity);
        if (!(long ? best >= s.targets[0]! : best <= s.targets[0]!)) continue;
        taken = at;
        await save({ since, taken }, `first target ${s.targets[0]} traded: the rest trails`);
      }
      for (const h of held) {
        const raw = mark > 0 ? trailedStop(s.side, h.pos.stop ?? s.stop, Date.parse(since), bars, mark) : null;
        if (raw == null) continue;
        const to = tightRound(roundPx(raw, qtyDecimals(s.coin, mark)), s.side);
        if (auto(h.id)) out.push(`setup ${s.id} ${h.id}: stop behind the last ${tf} swing, ${await d.positions.tighten(h.pid, h.pos, h.stops, to)}`);
        else await ask(`stop-${h.id}-${to}`, `move the stop on ${h.id} to ${to}, behind the last ${tf} swing.`);
      }
    } catch (e) {
      out.push(`setup ${s.id} exit: ${(e as Error).message}`);
    }
  }
  return out;
}
