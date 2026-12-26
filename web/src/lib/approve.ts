import { fmt, usd } from './num'

/** "Send long 0.03 BTC to Demo One? At the stop it loses $28." */
export function approveAsk(o: { coin: string; side: 'long' | 'short'; qty: number; account: string | null; riskUsd: number | null | undefined }): string {
  const loss = o.riskUsd != null && Number.isFinite(o.riskUsd) ? `At the stop it loses ${usd(o.riskUsd)}.` : 'Its loss at the stop isn’t known.'
  return `Send ${o.side} ${o.qty > 0 ? `${fmt(o.qty, 6)} ` : ''}${o.coin} to ${o.account ?? 'its account'}? ${loss}`
}
