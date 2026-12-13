// Hyperliquid coin name → CEX symbols. HL lists 1000x contracts with a "k" prefix (kPEPE).
export function cexBase(coin: string): string {
  return /^k[A-Z0-9]+$/.test(coin) ? `1000${coin.slice(1)}` : coin;
}
export const binanceSymbol = (coin: string) => `${cexBase(coin)}USDT`;
export const bybitSymbol = (coin: string) => `${cexBase(coin)}USDT`;
export const okxInst = (coin: string) => `${coin.replace(/^k/, "")}-USDT-SWAP`;
/** OKX's spot pair for the coin (HL's 1000x "k" prefix dropped, as okxInst). */
export const okxSpotInst = (coin: string) => `${coin.replace(/^k/, "")}-USDT`;
