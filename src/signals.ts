// Threshold checks on the features. Each signal says which independent class it belongs to (price, positioning,
// flow), so confluence counts classes, not restatements of one move.
import type { Config } from "./config.ts";
import type { Features, LiqSummary, Signal } from "./types.ts";

const pct = (x: number, dp = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(dp)}%`;
const zs = (z: number) => `${z >= 0 ? "+" : ""}${z.toFixed(1)}σ`;
const px = (x: number) => (x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x >= 1 ? String(Number(x.toFixed(3))) : x.toPrecision(4));
const usd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);

export function detectSignals(f: Features, cfg: Config, liq: LiqSummary | null): Signal[] {
  const t = cfg.thresholds;
  const out: Signal[] = [];

  const priceZ = [f.ret24hZ, f.ret4hZ, f.rangeZ].filter((z): z is number => z != null);
  const strongest = priceZ.reduce<number | null>((a, z) => (a == null || Math.abs(z) > Math.abs(a) ? z : a), null);
  const devHit =
    (f.ret24hZ != null && Math.abs(f.ret24hZ) >= t.returnZ) ||
    (f.ret4hZ != null && Math.abs(f.ret4hZ) >= t.returnZ) ||
    (f.rangeZ != null && Math.abs(f.rangeZ) >= t.rangeZ);
  if (devHit && strongest != null) {
    const bits = [
      f.ret24hPct != null && f.ret24hZ != null ? `24h ${pct(f.ret24hPct)} (${zs(f.ret24hZ)})` : null,
      f.ret4hPct != null && f.ret4hZ != null ? `4h ${pct(f.ret4hPct)} (${zs(f.ret4hZ)})` : null,
      f.rangeZ != null ? `${zs(f.rangeZ)} from the 72h range` : null,
    ].filter(Boolean);
    out.push({ kind: "price_deviation", source: "price", z: strongest, text: `Extreme move: ${bits.join(", ")}` });
  }

  const drop24 = f.oiChg24h != null && f.oiChg24h <= -t.oiDrop24h;
  const drop4 = f.oiChg4h != null && f.oiChg4h <= -t.oiDrop4h;
  if (drop24 || drop4) {
    const chg = drop4 ? f.oiChg4h! : f.oiChg24h!;
    const z = f.oiChg4hZ != null && drop4 ? f.oiChg4hZ : chg / 0.05;
    const parts = [f.oiChg4h != null ? `4h ${pct(f.oiChg4h * 100)}` : null, f.oiChg24h != null ? `24h ${pct(f.oiChg24h * 100)}` : null].filter(Boolean);
    out.push({ kind: "oi_collapse", source: "positioning", z, text: `OI collapse (${f.oiSource}${f.oiSpanH != null ? `, Hyperliquid only, measured over ${f.oiSpanH}h` : ""}): ${parts.join(", ")}` });
  }

  const fundExtreme = Math.abs(f.fundingApr) >= t.fundingAprExtreme || (f.fundingZ != null && Math.abs(f.fundingZ) >= t.fundingZ);
  if (fundExtreme) {
    out.push({
      kind: "funding_extreme",
      source: "flow",
      z: f.fundingZ ?? f.fundingApr / 20,
      text: `Funding ${f.fundingApr.toFixed(0)}% APR on Hyperliquid${f.fundingZ != null ? ` (${zs(f.fundingZ)} vs 7d)` : ""}`,
    });
  }
  if (f.fundingSpreadApr != null && f.fundingSpreadApr >= t.fundingSpreadApr) {
    out.push({ kind: "funding_divergence", source: "flow", z: f.fundingSpreadApr / 12.5, text: `Funding spread ${f.fundingSpreadApr.toFixed(0)}% APR across venues` });
  }

  const build = f.oiChg24h != null && f.oiChg24h >= t.oiBuild24h;
  const fundNeg = f.fundingApr <= -10 || (f.fundingZ != null && f.fundingZ <= -t.fundingZ);
  const fundPos = f.fundingApr >= t.fundingAprExtreme || (f.fundingZ != null && f.fundingZ >= t.fundingZ);
  if (build && f.ret24hPct != null) {
    const oi = pct(f.oiChg24h! * 100);
    if (fundNeg && f.ret24hPct > -2) {
      out.push({ kind: "squeeze_loading", source: "positioning", z: f.oiChg24h! / 0.05, text: `Short squeeze loading: OI ${oi} in 24h, funding negative, price holding (${pct(f.ret24hPct)})` });
    } else if (fundPos && f.ret24hPct < 2) {
      out.push({ kind: "squeeze_loading", source: "positioning", z: -f.oiChg24h! / 0.05, text: `Long squeeze loading: OI ${oi} in 24h, funding hot, price stalling (${pct(f.ret24hPct)})` });
    }
  }

  if (liq && liq.count >= 5) {
    const tot = liq.longUsd + liq.shortUsd;
    const share = tot > 0 ? liq.longUsd / tot : 0.5;
    if (tot >= 1_000_000 && (share >= 0.8 || share <= 0.2)) {
      const side = share >= 0.8 ? "long" : "short";
      out.push({
        kind: "liq_flush",
        source: "positioning",
        z: share >= 0.8 ? -2 : 2,
        text: `${side} liquidations $${(tot / 1e6).toFixed(1)}M on OKX over ${liq.windowMin} min (${Math.round(Math.max(share, 1 - share) * 100)}% ${side}s)`,
      });
    }
  }

  // A wick through an obvious level that closed back inside. + means it swept a high (price poked up), as for a deviation.
  const sw = f.sweep;
  if (sw) {
    const liqSide = sw.side === "low" ? "long" : "short";
    const bits = [
      `${sw.tf} swept ${sw.level.key} ${px(sw.level.px)} by ${sw.depthAtr.toFixed(1)} ATR, closed back inside`,
      sw.level.touches > 1 ? `${sw.level.touches} touches` : null,
      sw.liqPartialMin != null
        ? `OKX ${liqSide} liquidations in that bar unknown: its feed reaches back only ${sw.liqPartialMin} min${sw.liqUsd ? ` (${usd(sw.liqUsd)} in that span)` : ""}`
        : sw.liqUsd
          ? `OKX ${liqSide} liquidations ${usd(sw.liqUsd)} in that bar (OKX only)`
          : null,
      sw.hypertrade ? `hypertrade: nearest ${liqSide} liq cluster ${px(sw.hypertrade.priceLo)}–${px(sw.hypertrade.priceHi)} (${usd(sw.hypertrade.notionalUsd)}, ${sw.hypertrade.distancePct.toFixed(1)}% away)` : null,
    ].filter(Boolean);
    out.push({ kind: "liquidity_sweep", source: "flow", z: sw.side === "high" ? sw.depthAtr : -sw.depthAtr, text: bits.join("; ") });
  }
  return out;
}
