// How a daily or weekly trade the desk armed itself and holds (inside a mandate, ManualSetup.held) ends. It rests no
// take-profit. This pass reads the owner's exit record (exit-policy.ts) and does what it says: close on a close past the
// setup's invalidation level, and move the stop behind swings. Nothing here adds size or loosens a stop; off auto, the
// owner is asked instead.
import { roundPx } from "../exec/guards.ts";
import { tightRound } from "../guard/upkeep.ts";
import { readModes } from "../engine/modes.ts";
import { TF_HOURS } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { trailedStop } from "./conjecture.ts";
import type { ConjectureDeps } from "./conjecture-run.ts";
import { readExitPolicy } from "./exit-policy.ts";
import { changeInbox, modeOf, readInboxIfMoved, withEvent, type ManualSetup } from "./inbox.ts";
import { qtyDecimals } from "./risk.ts";

const DAY = 86_400_000;
type Chart = "1d" | "1w" | "1M";

const monthStart = (t: number, add = 0): number => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + add, 1); };

/** Calendar months (UTC) built from daily bars. */
function monthly(days: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (const b of days) {
    const t = monthStart(b.t), m = out.at(-1);
    if (m?.t === t) out[out.length - 1] = { t, o: m.o, h: Math.max(m.h, b.h), l: Math.min(m.l, b.l), c: b.c, v: m.v + b.v };
    else out.push({ ...b, t });
  }
  return out;
}

export async function runExits(d: ConjectureDeps, mids: Record<string, number>): Promise<string[]> {
  const out: string[] = [];
  if (d.inspect || !d.positions) return out;
  const items = (await readInboxIfMoved(d.kv)).items.filter((x) => x.held && x.fired && !x.runner?.done);
  if (!items.length) return out;
  const [modes, policy] = await Promise.all([readModes(d.kv), readExitPolicy(d.kv)]);
  for (const s of items) {
    try {
      const now = d.ctx.now(), at = new Date(now).toISOString(), long = s.side === "long", mark = mids[s.coin] ?? 0;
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
        if (over) await save({ ...s.runner, done: at }, "no position left: the exit pass is done with it");
        continue;
      }
      const since = s.runner?.since ?? at;
      if (!s.runner?.since) await save({ since }, "position open: the exit pass watches it");
      if (!policy) throw new Error("no readable exit record: the stop rests, nothing else is done");

      const closed = async (tf: Chart): Promise<Bar[]> =>
        tf === "1M"
          ? monthly(await d.ctx.market.candles(s.coin, "1d", 1500)).filter((b) => monthStart(b.t, 1) <= now)
          : (await d.ctx.market.candles(s.coin, tf, 60)).filter((b) => b.t + TF_HOURS[tf] * 3_600_000 <= now);
      const ask = (key: string, text: string) => d.wake({ id: `exit-${key}-${s.id}`, severity: "high", text: `Setup ${s.id} ${s.side} ${s.coin}: ${text}`, detail: { type: "setup_exit", setupId: s.id, coin: s.coin } });
      const auto = (id: string) => !d.ctx.dry && modeOf(modes, id) === "auto";

      const closeOn = policy.close === "own" ? (s.timeframe as "1d" | "1w") : policy.close;
      const level = s.invalidationLevel;
      if (closeOn !== "none" && level != null) {
        const span = closeOn === "1w" ? 7 * DAY : DAY;
        if ((await closed(closeOn)).some((b) => b.t + span > Date.parse(s.fired!.at) && (long ? b.c < level : b.c > level))) {
          const why = `a ${closeOn} close ${long ? "under" : "over"} ${level} broke its thesis level`;
          for (const h of held) {
            // Asked again each pass until the account shows it gone: the close is reduce-only.
            if (auto(h.id)) out.push(`setup ${s.id} ${h.id}: ${why}, ${await d.positions.reduce(h.pid, h.pos, 1)}`);
            else await ask(`close-${h.id}`, `${why}. Close it by hand on ${h.id}.`);
          }
          continue;
        }
      }

      if (policy.trail === "none" || !(mark > 0)) continue;
      const bars = await closed(policy.trail);
      for (const h of held) {
        const raw = trailedStop(s.side, h.pos.stop ?? s.stop, Date.parse(since), bars, mark);
        if (raw == null) continue;
        const to = tightRound(roundPx(raw, qtyDecimals(s.coin, mark)), s.side);
        if (auto(h.id)) out.push(`setup ${s.id} ${h.id}: stop behind the last ${policy.trail} swing, ${await d.positions.tighten(h.pid, h.pos, h.stops, to)}`);
        else await ask(`stop-${h.id}-${to}`, `move the stop on ${h.id} to ${to}, behind the last ${policy.trail} swing.`);
      }
    } catch (e) {
      out.push(`setup ${s.id} exit: ${(e as Error).message}`);
    }
  }
  return out;
}
