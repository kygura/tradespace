// Bridges from the app's autonomous outputs into the thesis ledger: a watch signal (signals/<day>/<file>.json) on a
// coin with an OPEN asset thesis, and a narrative the scan tagged on an idea for such a coin, become `record` evidence
// rows. Never opens a thesis; no open thesis is a no-op. Deduped per thesis by the evidence key. Code only, no LLM.
// The hooks catch and log: a ledger failure never breaks the watch tick or the scan.
import type { Idea } from "../types.ts";
import { eventDirection, type Direction } from "../watch/narratives.ts";
import { signalPath } from "../watch/publish.ts";
import type { RadarEvent } from "../watch/types.ts";
import { THESIS_LIMITS, type EvidencePolarity, type ThesisStance } from "./contract.ts";
import { appendToOpen, type LedgerDeps } from "./ledger.ts";
import type { ThesisStore } from "./store.ts";

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The one polarity rule for bridged rows: a direction the evidence points price against the thesis stance. Up with a
 * long (or down with a short) confirms; the other way contradicts; a neutral stance or no direction says nothing.
 */
export function directionPolarity(dir: Direction | null, stance: ThesisStance): EvidencePolarity {
  if (!dir || stance === "neutral") return "neutral";
  return (dir === "up") === (stance === "long") ? "confirms" : "contradicts";
}

type BridgeDeps = LedgerDeps & { store: ThesisStore; log?: (msg: string) => void };

/**
 * The watch's fired signals: one row per signal on a coin with an open thesis, pointing at its signal file, with the
 * polarity of the signal's direction (eventDirection: sweeps, edges, 2-sigma moves, line closes) against the stance.
 * Positioning signals (funding, OI, liquidations) have no direction and are neutral. Returns the rows written.
 */
export async function bridgeSignals(deps: BridgeDeps, events: RadarEvent[], dir = "signals"): Promise<number> {
  let n = 0;
  for (const e of events) {
    const path = signalPath(e, dir);
    try {
      const dirn = eventDirection(e);
      const ok = await appendToOpen(deps.store, { kind: "asset", key: e.coin }, (t) => ({ claimId: null, kind: "record", polarity: directionPolarity(dirn, t.stance), at: e.t, runId: null, note: clip(`${e.severity} ${e.kind}: ${e.text}`, THESIS_LIMITS.note), source: { table: "signals", id: path }, dedupeKey: `record:signals:${path}` }), deps);
      if (ok) n++;
    } catch (err) {
      deps.log?.(`signal ${path} not bridged: ${errText(err)}`);
    }
  }
  return n;
}

/**
 * The scan's narrative tags: for each idea on a coin with an open thesis, each tagged narrative with a view (the idea
 * is "with" or "against" it) adds one row pointing at the narrative, with the polarity of the move the narrative
 * expects against the stance. Once per narrative and expected direction per thesis (a flip of the narrative's view
 * adds a new row). Returns the rows written.
 */
export async function bridgeIdeaNarratives(deps: BridgeDeps, ideas: Idea[], at: string): Promise<number> {
  let n = 0;
  for (const i of ideas) {
    for (const tag of i.narratives?.tags ?? []) {
      if (tag.alignment === "none" || !tag.expected) continue;
      try {
        const note = `"${tag.title}" (${Math.round(tag.odds * 100)}%) expects ${tag.expected}${tag.expectedBy ? ` by ${tag.expectedBy}` : ""}; the scan's ${i.side} ${i.setup} idea is ${tag.alignment} it`;
        const ok = await appendToOpen(deps.store, { kind: "asset", key: i.coin }, (t) => ({ claimId: null, kind: "record", polarity: directionPolarity(tag.expected, t.stance), at, runId: null, note: clip(note, THESIS_LIMITS.note), source: { table: "narratives", id: tag.slug }, dedupeKey: `record:narratives:${tag.slug}:${tag.expected}` }), deps);
        if (ok) n++;
      } catch (err) {
        deps.log?.(`narrative ${tag.slug} on ${i.coin} not bridged: ${errText(err)}`);
      }
    }
  }
  return n;
}
