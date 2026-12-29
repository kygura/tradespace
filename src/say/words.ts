// A condition in words, for the owner and for the list of what is waiting.
import type { ThesisCheck } from "../thesis/contract.ts";

const n = (x: number) => x.toLocaleString("en-US", { maximumSignificantDigits: 7 });
const way = (op: string) => (op.startsWith(">") ? "above" : "below");

export function checkWords(c: ThesisCheck): string {
  switch (c.kind) {
    case "price_vs_level": return `${c.asset} trades ${way(c.op)} ${n(c.level)}`;
    case "price_held": return `every hour of the last ${c.window_h} closes with ${c.asset} ${way(c.op)} ${n(c.level)}`;
    case "funding_sign": return `${c.asset} funding on Hyperliquid is ${c.sign}`;
    case "oi_change": return `${c.asset} open interest is ${c.pct < 0 ? "down" : "up"} more than ${n(Math.abs(c.pct))}% over ${c.window_h}h`;
    case "liquidations": return `at least $${n(c.usd)} of ${c.asset} ${c.side}s are liquidated within ${c.window_h}h, as OKX reports them`;
    case "metric_threshold": {
      const [metric, coin] = c.series.split(":");
      if (metric === "ls_top") return `Binance's top traders hold more ${c.op.startsWith(">") ? "longs than shorts" : "shorts than longs"} in ${coin}`;
      const move = /^chg_(\d+h)$/.exec(metric!);
      if (move) return `${coin} is ${c.value < 0 ? "down" : "up"} more than ${n(Math.abs(c.value))}% over ${move[1]}`;
      return `${coin} ${metric!.replace(/_/g, " ")} is ${way(c.op)} ${n(c.value)}`;
    }
    default: return c.kind.replace(/_/g, " ");
  }
}
export const checkCoin = (c: ThesisCheck): string | null => ("asset" in c ? c.asset : c.kind === "metric_threshold" ? c.series.split(":")[1]! : null);
