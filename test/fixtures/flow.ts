// Trapped-side maps for tests that need one at a trigger (src/gates.ts): calm (no crowded side) or crowded, each
// reading carrying its source.
import type { ForcedFlow } from "../../src/watch/forced.ts";
import type { Side } from "../../src/watch/types.ts";
import { src } from "../../src/provenance.ts";

export function flowAt(coin: string, now: number, o: { crowd?: Side | "none"; breaking?: boolean } = {}): ForcedFlow {
  const at = new Date(now).toISOString();
  const crowd = o.crowd ?? "none";
  const breaking = crowd !== "none" && !!o.breaking;
  const proof = breaking ? [{ line: `funding flipped: +80% APR before the window, -4% now`, src: [src("funding APR % (metaAndAssetCtxs)", "hyperliquid", at, -4)] }] : [];
  return {
    coin, trappedSide: crowd, crowding: crowd === "none" ? 0.1 : 0.7, pressure: [], breaking, evidence: proof.map((p) => p.line), window: "4h", at,
    crowdingSrc: [src("funding APR % (metaAndAssetCtxs)", "hyperliquid", at, crowd === "short" ? -60 : crowd === "long" ? 60 : 5)], proof,
  };
}
