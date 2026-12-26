// How the desk names a Hyperliquid account, and its floor's range. No package is loaded here: the watch and scan images
// have none (test/verdicts.test.ts), and the desk's rules and account list are part of them.
/** The desk's id for the account at `address`. */
export const hlDeskId = (address: string) => `hl-${address.slice(-8).toLowerCase()}`;
/** The account id used where Propr's would be. */
export const hlAccountId = (address: string) => `hl:${address.toLowerCase()}`;
export const isHlAccount = (id: unknown): id is string => typeof id === "string" && /^hl:0x[0-9a-f]{40}$/.test(id);
/** Percent of the account that may be lost before nothing new opens. */
export const FLOOR_PCT = { default: 10, min: 1, max: 50 };
