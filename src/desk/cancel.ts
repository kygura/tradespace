// Typed grounds for withdrawing an entry ticket, ported from propr-desk (agent/src/cancelcheck.ts). Code verifies what it
// can; grounds it cannot verify go to a reviewer model (API mode) or the cancel is refused and the ticket stays.
import { z } from "zod";
import { expectedMove, type Narrative } from "../watch/narratives.ts";
import type { Side } from "./types.ts";

export const cancelGrounds = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invalidation_hit"), level: z.number().positive().describe("the level price traded through") }),
  z.object({ kind: z.literal("stale_distance") }),
  z.object({ kind: z.literal("higher_rung_setup"), coin: z.string().max(20), rung: z.number().int().min(1).max(5) }),
  z.object({ kind: z.literal("narrative_flip"), slug: z.string().max(80).describe("the narrative whose expected move turned against the ticket") }),
  z.object({ kind: z.literal("other"), text: z.string().max(300) }),
]);
export type CancelGrounds = z.infer<typeof cancelGrounds>;

export interface CancelCtx {
  ticket: { coin: string; side: Side; entry: number; rung: number | null };
  mid: number | undefined;
  /** A resting entry farther than this (% of mid) is stale. */
  maxAwayPct: number;
  /** The thesis documents (HTF, LTF, THESIS.md), raw. */
  thesis: string;
  narratives: Narrative[];
}
export interface Verification { verified: boolean; detail: string }

const THESIS_TOL = 0.001;
const numbersIn = (text: string) => (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, ""))).filter(Number.isFinite);

export function verifyGrounds(g: CancelGrounds, c: CancelCtx): Verification {
  const { ticket: t, mid } = c, no = (detail: string) => ({ verified: false, detail }), yes = (detail: string) => ({ verified: true, detail });
  switch (g.kind) {
    case "invalidation_hit": {
      if (mid === undefined || !Number.isFinite(mid)) return no("no live mid to compare with the level");
      const crossed = t.side === "long" ? mid < g.level : mid > g.level;
      if (!crossed) return no(`mid ${mid} has not traded ${t.side === "long" ? "below" : "above"} ${g.level}, so a ${t.side} entry is not invalidated by it`);
      if (numbersIn(c.thesis).some((n) => Math.abs(n - g.level) / g.level <= THESIS_TOL)) return yes(`mid ${mid} is through ${g.level}, a level written in the thesis`);
      if (t.side === "long" ? g.level < t.entry : g.level > t.entry) return yes(`mid ${mid} is through ${g.level}, beyond the ticket's own entry ${t.entry} on the losing side`);
      return no(`mid ${mid} is through ${g.level}, but that level is not in the thesis and lies inside the entry ${t.entry}`);
    }
    case "stale_distance": {
      if (mid === undefined || !(mid > 0)) return no("no live mid to measure the distance");
      const d = (Math.abs(t.entry - mid) / mid) * 100;
      return d > c.maxAwayPct ? yes(`the entry ${t.entry} is ${d.toFixed(2)}% from the mid ${mid}, over ${c.maxAwayPct}%`) : no(`the entry ${t.entry} is ${d.toFixed(2)}% from the mid ${mid}, within ${c.maxAwayPct}%`);
    }
    case "higher_rung_setup":
      if (t.rung === null) return no("the ticket has no recorded rung");
      return no(g.rung > t.rung ? `claimed rung ${g.rung} on ${g.coin} is above this ticket's R${t.rung}, but the claim is not computed by code` : `the claimed rung ${g.rung} is not above this ticket's R${t.rung}`);
    case "narrative_flip": {
      const n = c.narratives.find((x) => x.slug === g.slug);
      if (!n) return no(`no narrative ${g.slug}`);
      if (!n.assets.some((a) => a.symbol === t.coin)) return no(`${g.slug} does not name ${t.coin}`);
      if (n.status !== "open") return yes(`${g.slug} is ${n.status}`);
      const mv = expectedMove(n, t.coin);
      const against = mv && (mv === "up") !== (t.side === "long");
      return against ? yes(`${g.slug} now expects ${t.coin} ${mv} at ${Math.round(n.odds * 100)}%, against the ${t.side}`) : no(`${g.slug} still expects ${mv ?? "no move"} on ${t.coin}`);
    }
    case "other":
      return no("free-text grounds cannot be checked by code");
  }
}

export const REVIEW_SYSTEM = "You review a trading desk agent's request to withdraw a resting entry ticket whose grounds code could not verify. Answer only JSON: {\"verdict\":\"valid\"|\"invalid\",\"objection\":\"...\"}. Valid only when the grounds are concrete and the thesis or the data shown supports them; vague or contradicted grounds are invalid.";

export function reviewInput(a: { c: CancelCtx; grounds: CancelGrounds; detail: string; reason: string }): string {
  const { ticket: t, mid } = a.c;
  return [
    `Ticket: ${t.coin} ${t.side} entry ${t.entry}, rung ${t.rung ?? "none recorded"}; mid ${mid ?? "unknown"}`,
    `Grounds: ${JSON.stringify(a.grounds)}`,
    `Code check: unverified (${a.detail})`,
    `Reason: ${a.reason}`,
    `Thesis (may be cut):\n${a.c.thesis.slice(0, 3000) || "(none)"}`,
  ].join("\n\n");
}

/** The reviewer's JSON verdict, tolerant of text around it; null when unreadable. */
export function parseVerdict(text: string): { verdict: "valid" | "invalid"; objection: string } | null {
  const raw = text.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) return null;
  try {
    const r = z.object({ verdict: z.enum(["valid", "invalid"]), objection: z.string().optional() }).safeParse(JSON.parse(raw));
    return r.success ? { verdict: r.data.verdict, objection: (r.data.objection ?? "").slice(0, 300) } : null;
  } catch {
    return null;
  }
}
