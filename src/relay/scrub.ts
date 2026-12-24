// What a line of a run's summary may not hold before anyone without a key can read it. The relay (src/relay/relay.ts) is
// public: setups and levels only, so a line that names an account or a firm, a position or a fill, a size, a balance, a risk
// or a dollar figure, a gain or loss, an account or ticket id, a key, an address or a link is left out whole. It errs toward leaving out: a market line lost
// is a smaller harm than an account line published. Pure.

const PRIVATE: RegExp[] = [
  // Firms and accounts. "Breakout" with a capital is the firm; the chart's breakout is lower case.
  /propr/i, /\bBreakout\b/, /breakout[\s-]*(\d|pro\b|eval|account|classic|turbo)/i, /accounts?\b|account(id|label)/i,
  /\b(evals?|evaluations?|challenges?|funded|payouts?|explorer|[12][\s-]?step|prop[\s-]firms?)\b/i,
  /\b\d+(\.\d+)?\s?k\s*(pro|turbo|classic|plan|one)\b/i,
  /\b(the|on|both|your|my|and)\s+(5|10|25|50|100|200)k\b(?!\s*(level|pocket|zone|high|low|area|strike|line))/i,
  // Money held, lost or allowed to be lost.
  /balance(?!\s+sheet)/i, /equity/i, /\b(room|floor|drawdown|dd|margin|leverage|collateral|p\s?&\s?l|u?pnl|profits?|headroom|buying power|net worth)\b/i, /unreali[sz]ed/i,
  /\b(daily|loss|position|account)[\s-]+(loss[\s-]+)?limits?\b|limit\s+breach/i, /dailyLoss|riskPct|riskUsd|maxOpen|targetPct/i,
  /\brisk(s|ed|ing)?\b(?![\s-]?(off|on)\b)/i,
  /\b(made|lost|earned|won|gained)\s+\d{1,3}(\.\d+)?(?![\d,.]*[\dkm%])/i,
  // Sizes: a quantity of something, a multiple, a dollar figure that is not a market total (millions and up).
  /\b(sizes?|sized|sizing|qty|quantity|quantities|notional|contracts?|lots?|units?|coins)\b/i,
  /\b\d[\d,]*(\.\d+)?\s*(BTC|ETH|SOL|HYPE|ZEC|XRP|DOGE|BNB)\b/i,
  // "12 AVAX": a number before any other upper-case name but a time zone, an indicator or a release.
  /\b\d[\d,]*(\.\d+)?\s+(?!(UTC|GMT|ET|EST|EDT|CET|CEST|AM|PM|EMA|SMA|MA|DMA|VWAP|ATR|RSI|OI|R|K|M|H|D|W|US|EU|UK|ETFS?|SEC|FOMC|CPI|PPI|PCE|NFP|GDP|LTF|HTF)\b)[A-Z][A-Z0-9]{1,9}\b/,
  /\b(BTC|ETH)\s+\d{1,2}(\.\d+)?(?![\d,.]*[\d%hdwkm])/i,
  /\d\s?x\b|\bx\s?\d/i,
  /[$€£]\s*\d[\d,]*(\.\d+)?(?![\d,.]*\d)(?!\s?(m|b|t|bn|mn|tn|million|billion|trillion)\b)/i,
  /\d\s*(usd[tce]?|dollars?|bucks|eur|euros?)\b/i, /\b(usd[tc]?|eur)\s*\d/i,
  // What is held or was done with it, and the desk's own plumbing.
  /\bpositions?\b|\bfill(s|ed)?\b|\bstopped out\b|\bopen (trade|long|short)s?\b/i, /\btickets?\b/i, /\bT(?=[A-Z0-9]*\d)[A-Z0-9]{3,5}\b/,
  /today page|awaiting approval|\bguard\b|\bdry mode\b/i,
  // Held or traded, however it is said. Whoever holds it is never named on a public line, so neither are we, you or the desk.
  /\b(we|we['’](re|ve|ll|d)|our|ours|ourselves|my|mine|you|you['’](re|ve)|your|yours|desk|owner)\b/i, /\bI(['’](m|ve|d|ll))?\b/, /\b(us|me)\b/,
  /\bholding\b|\b(holds?|held|carry|carries|carrying|carried|keeps?|kept|keeping|riding|sitting|running)\s+(\S+\s+){0,3}(longs?|shorts?|trades?)\b/i,
  /\b(in|into|on|out of)\s+(a|an|the|one|two|both)\s+(\S+\s+){0,2}(long|short|trade)\b/i,
  /\b(long|short)\s+(?!pocket|cluster|liquidation|side|zone|setup|waits)(\S+\s+){0,2}(from|since|at|@|off|taken|entered|opened|open|on|live|running|in place|active)(?![a-z])/i,
  /\b(is|are|am|was|were|be|been|being|still|already|currently|now|net|remains?|stays?|staying|went|gone|got|going)\s+(a\s+)?(long|short)\b/i,
  /\b(opened|closed|entered|exited|trimmed|cut|covered|scaled|added|reduced|took|taken|flipped)\b.*\b(longs?|shorts?|trades?)\b|\b(longs?|shorts?|trades?)\b.*\b(opened|closed|entered|exited|trimmed|covered|scaled|added|reduced)\b/i,
  /\b(bought|sold|exposure|exposed|holdings?|underwater|break[\s-]?even|in the money|(avg|average|our) (entry|price)|entered (at|from)|(is|are) (on|live|open|running) (from|since))\b/i,
  // What was won or lost: any loss, and a gain or a move over a day, a week or a month unless a market is named before it.
  /(?<!stop[\s-]?)\bloss(es)?\b|\b(losing|winning|losers?|winners?|booked|banked|reali[sz]ed (gains?|results?)|win[\s-]rate|streak|in the (red|green)|(red|green) (day|week|month))\b/i,
  /\b(day|daily|week|weekly|month|monthly|year|yearly|today|yesterday|session|overnight|mtd|wtd|ytd|qtd)(['’]?s)?\W+(\w+\W+){0,3}?(gains?|gained|results?|returns?|performance|made|lost)\b/i,
  /\b(gains?|gained|results?|returns?|performance|made|lost)\W+([^\s]+\s+){0,5}?(day|week|month|year|today|yesterday|session|overnight|mtd|wtd|ytd|qtd)\b/i,
  /\b(day|week|month|year|today|yesterday|session|overnight|mtd|wtd|ytd|qtd)(\s+(so far|to date|is|was|at|ended|closed))*[\s:,=]*(up|down|flat at)?\s*[+\-−–]?\s?\d+(\.\d+)?\s?(%|percent|pct|R\b)/i,
  /(?<!\b[A-Z][A-Z0-9]{1,9}(\s(is|was))?\s)\b([Uu]p|[Dd]own|[Oo]ff|[Mm]ade|[Ll]ost|[Gg]ained|[+\-−–])\s?\d+(\.\d+)?\s?(%|percent|pct|R\b)(?=.*\b(day|week|month|year|today|yesterday|session|overnight|so far|mtd|wtd|ytd|qtd)\b)/,
  /(^|[\s(])[+\-−–]\d+(\.\d+)?\s?R\b|\b(up|down|made|lost|gained)\s+\d+(\.\d+)?\s?R\b/i,
  // Keys, ids, addresses and links.
  /https?:|www\.|@|\bbearer\b|\bsecret\b|password|credential|api[\s_-]?key|\bAGENT_KEY\b|\b[A-Z]{2,}_[A-Z_]{2,}\b/i, /\b(tsk|sk|pk|ghp|ghs|gho|xox[a-z])[_-]/i,
  /0x[0-9a-f]{6,}/i, /\b[0-9a-f]{8}-[0-9a-f]{4}-/i, /(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{20,}/,
];

export const LINES_MAX = 20;
export const LINE_MAX = 600;

/** The parts of the live accounts' names worth matching alone: "nung1btt" of "propr-nung1btt". */
export function accountWords(accounts: Array<{ id?: unknown; label?: unknown }>): string[] {
  const words = accounts.flatMap((a) => [a.id, a.label]).filter((x): x is string => typeof x === "string" && x.trim().length > 2);
  const parts = words.flatMap((w) => w.split(/[^A-Za-z0-9]+/)).filter((p) => p.length >= 4 && /\d/.test(p) && /[A-Za-z]/.test(p) && !/^\d+k$/i.test(p));
  return [...new Set([...words, ...parts].map((w) => w.trim().toLowerCase()))];
}

/** A summary's lines that anyone may read, and how many were left out. `words`: accountWords of the live accounts. */
export function publicLines(text: string, words: string[] = []): { lines: string[]; withheld: number } {
  const lines: string[] = [];
  let withheld = 0;
  for (const raw of text.normalize("NFKC").split(/\r\n|[\n\r\u2028\u2029]/)) {
    const line = raw.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " ").replace(/\*(?!\s)|[_~]{2,}|`/g, "").replace(/\s+/g, " ").trim();
    if (!line || /^[-*#=_\s]+$/.test(line)) continue;
    const low = line.toLowerCase();
    if (lines.length >= LINES_MAX || line.length > LINE_MAX || PRIVATE.some((re) => re.test(line)) || words.some((w) => low.includes(w))) withheld++;
    else lines.push(line);
  }
  return { lines, withheld };
}
