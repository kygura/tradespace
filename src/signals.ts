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

  // Open interest and funding are read only against the coin's own last 7 days. Without that history there is no signal:
  // a raw percentage says nothing about whether it is unusual for this coin.
  const oiZs = [f.oiChg4hZ, f.oiChg24hZ].filter((z): z is number => z != null);
  const oiLow = oiZs.length ? Math.min(...oiZs) : 0;
  if (oiLow <= -t.oiZ) {
    const parts = [
      f.oiChg4h != null && f.oiChg4hZ != null ? `4h ${pct(f.oiChg4h * 100)} (${zs(f.oiChg4hZ)})` : null,
      f.oiChg24h != null && f.oiChg24hZ != null ? `24h ${pct(f.oiChg24h * 100)} (${zs(f.oiChg24hZ)})` : null,
    ].filter(Boolean);
    out.push({ kind: "oi_collapse", source: "positioning", z: oiLow, text: `OI collapse (${f.oiSource}): ${parts.join(", ")}` });
  }

  if (f.fundingZ != null && Math.abs(f.fundingZ) >= t.fundingZ) {
    out.push({ kind: "funding_extreme", source: "flow", z: f.fundingZ, text: `Funding ${f.fundingApr.toFixed(0)}% APR on Hyperliquid (${zs(f.fundingZ)} vs 7d)` });
  }
  if (f.fundingSpreadZ != null && f.fundingSpreadZ >= t.fundingZ) {
    out.push({ kind: "funding_divergence", source: "flow", z: f.fundingSpreadZ, text: `Funding spread ${f.fundingSpreadApr!.toFixed(0)}% APR across venues (${f.fundingSpreadZ.toFixed(1)} sigmas of its own funding)` });
  }

  // One side adds and pays while price does not go its way. `dir` is the paying side's direction: +1 longs, -1 shorts.
  const dir = Math.sign(f.fundingApr);
  if (f.oiChg24hZ != null && f.oiChg24hZ >= t.oiZ && f.fundingZ != null && dir * f.fundingZ >= t.fundingZ && f.ret24hZ != null && dir * f.ret24hZ < 1) {
    const oi = `OI ${pct(f.oiChg24h! * 100)} in 24h (${zs(f.oiChg24hZ)})`;
    const who = dir > 0 ? "Long" : "Short";
    out.push({ kind: "squeeze_loading", source: "positioning", z: -dir * f.oiChg24hZ, text: `${who} squeeze loading: ${oi}, ${who.toLowerCase()}s paying ${f.fundingApr.toFixed(0)}% APR (${zs(f.fundingZ)}), price not going their way (${pct(f.ret24hPct!)})` });
  }

  // Forced closes, sized against the coin's own open interest and nearly all on one side.
  if (liq && liq.count >= 5) {
    const tot = liq.longUsd + liq.shortUsd;
    const share = tot > 0 ? liq.longUsd / tot : 0.5;
    if (f.oiUsd > 0 && tot >= LIQ_OI_SHARE * f.oiUsd && Math.max(share, 1 - share) >= 0.8) {
      const side = share > 0.5 ? "long" : "short";
      out.push({
        kind: "liq_flush",
        source: "positioning",
        z: side === "long" ? -t.returnZ : t.returnZ,
        text: `${side} liquidations ${usd(tot)} on OKX over ${liq.windowMin} min (${Math.round(Math.max(share, 1 - share) * 100)}% ${side}s, ${((tot / f.oiUsd) * 100).toFixed(2)}% of Hyperliquid OI)`,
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
      sw.liqUsd ? `OKX ${liqSide} liquidations ${usd(sw.liqUsd)} in that bar` : null,
    ].filter(Boolean);
    out.push({ kind: "liquidity_sweep", source: "flow", z: sw.side === "high" ? sw.depthAtr : -sw.depthAtr, text: bits.join("; ") });
  }

  // Trend signals (src/auction.ts): a channel break out of value, or a daily trend pulled back into yesterday's value.
  // Their z starts at the scan's own cut for an unusual move, plus how far the close cleared the level in ATRs.
  for (const b of [f.auction?.breakout1d, f.auction?.breakout4h]) {
    if (!b) continue;
    const clear = Math.abs(b.close - b.level) / b.atr;
    const sign = b.side === "long" ? 1 : -1;
    const bal = b.balance ? `, after ${BALANCE_TEXT} of overlapping value (${px(b.balance.lo)} to ${px(b.balance.hi)})` : "";
    out.push({ kind: "range_breakout", source: "price", z: sign * (t.returnZ + clear), text: `${b.tf} close ${px(b.close)} past the ${b.side === "long" ? "20-bar high" : "20-bar low"} and outside value (POC ${px(b.value.poc)})${bal}` });
  }
  const pb = f.auction?.pullback;
  if (pb) {
    const up = pb.trend.side === "long";
    out.push({ kind: "trend_pullback", source: "price", z: up ? t.returnZ : -t.returnZ, text: `Daily trend ${up ? "up" : "down"} (past the 20-day midpoint ${px(pb.trend.mid)}), price back in yesterday's value ${px(pb.value.val)} to ${px(pb.value.vah)}` });
  }

  // The coin's largest hour in 30 days (src/flow-events.ts), in either direction.
  const fc = f.flowEvents?.climax;
  if (fc) out.push({ kind: "flow_event", source: "flow", z: fc.z, text: `${fc.side === "long" ? "Upside" : "Downside"} climax: its largest hour in 30 days (${zs(fc.z)}) on ${fc.volumeX.toFixed(1)}x the median hour's volume, OI ${pct(fc.oiChg1h * 100)} in that hour` });
  return out;
}

const BALANCE_TEXT = "three days";
/** Liquidations count as a flush from this share of the coin's own open interest. */
const LIQ_OI_SHARE = 0.001;
