// Reads a sentence about an order: "twap into 1 btc over 2 hours, stop 2% below". Plain rules, no model and no market data,
// so the same words always mean the same thing and a server without an API key can do it.
//
// The rule that keeps it safe: every word has to be used. Each part takes its words out of the sentence, and if anything
// but filler is left, nothing is returned but the words that were left. "Not", a second number or an unknown coin can
// never be passed over in silence.
import type { ThesisCheck } from "../thesis/contract.ts";
import type { Action, Close, Enter, Exits, How, Reading, Side, StopSpec, Trail, Trigger, Work } from "./intent.ts";

class Unclear extends Error {
  constructor(message: string, readonly unread: string[] = []) {
    super(message);
  }
}

const GAP = " | ";
const NAMES: Record<string, string> = { bitcoin: "BTC", ether: "ETH", ethereum: "ETH", solana: "SOL" };
/** Words that are never a coin, though some venue may list one by that name. */
const WORDS = new Set("a an the my me it its of with and in at for on to now all half long short buy sell bid stop stops target tp sl limit market price position order risk twap vwap pov chase iceberg swarm trail everything whole entire rest third quarter by over under above below into out from part parts leverage entry".split(" "));
const FILLER = new Set("a an the of with and in at for please order orders trade position using via now , on is worth".split(" "));

// A number: 1, 0.5, 1,200, $5000, 60k. "1.200" is a thousand to some and one and a fifth to others: asked, never guessed.
const N = String.raw`(\$?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?<=\d)(?:k\b)?)`;
/** The number ends there: not a size, a share, a time or a multiple. */
const END = String.raw`(?![\d.,]*\d)(?!\s?(?:%|x\b|percent\b|bps\b|h\b|hrs?\b|hours?\b|m\b|mins?\b|minutes?\b|days?\b|parts\b|clips\b|pieces\b|slices\b))`;
const COIN = String.raw`\$?([a-z0-9]{1,15})(?:[-/](?:usdc|usdt|usd|perp))?(?:'s)?`;
const SIDE = "(long|short)";

function num(s: string): number {
  const t = s.replace(/^\$/, "");
  const k = t.endsWith("k");
  const b = k ? t.slice(0, -1) : t;
  if (/^[1-9]\d{0,2}\.\d{3}$/.test(b)) throw new Unclear(`"${s}" can be read two ways: write ${b.replace(".", "")} or ${b.replace(/0+$/, "").replace(/\.$/, "")}.`, [s]);
  const n = Number(b.replaceAll(",", "")) * (k ? 1_000 : 1);
  if (!(n > 0) || !Number.isFinite(n)) throw new Unclear(`"${s}" is not an amount.`, [s]);
  return n;
}
const big = (n: string, unit?: string) => num(n) * (unit === "m" || unit === "million" ? 1e6 : unit === "b" || unit === "billion" ? 1e9 : 1);

class Text {
  readonly assumed: string[] = [];
  constructor(public s: string, private readonly coins: Map<string, string>) {}
  coin(w: string | undefined): string | null {
    if (!w || WORDS.has(w)) return null;
    const c = NAMES[w];
    return (c && this.coins.get(c.toLowerCase())) || (this.coins.get(w) ?? null);
  }
  has(re: string | RegExp) {
    return new RegExp(re).test(this.s);
  }
  /** Takes the first match out of the sentence, when `ok` agrees with it. */
  take<T = RegExpExecArray>(re: string, ok: (m: RegExpExecArray) => T | null = (m) => m as T): T | null {
    for (const m of this.s.matchAll(new RegExp(re, "g"))) {
      const out = ok(m);
      if (out == null) continue;
      this.s = this.s.slice(0, m.index) + GAP + this.s.slice(m.index + m[0].length);
      return out;
    }
    return null;
  }
  left(): string[] {
    return this.s.split(/[\s|]+/).filter((w) => w && !FILLER.has(w));
  }
}

const same = <T>(list: T[], what: string): T | null => {
  const all = [...new Set(list)];
  if (all.length > 1) throw new Unclear(`It says both ${all.join(" and ")}: which ${what}?`);
  return all[0] ?? null;
};

// ---------- the parts ----------

const UNIT = String.raw`(h|hrs?|hours?|m|mins?|minutes?|days?)`;
const inMinutes = (n: string, u: string) => num(n) * (u.startsWith("h") ? 60 : u.startsWith("d") ? 1_440 : 1);
function minutesOf(t: Text): number | undefined {
  const lead = String.raw`\b(?:over|for|during|across|within|in)\s+(?:the\s+next\s+)?`;
  const said =
    t.take(String.raw`${lead}${N}[\s-]?${UNIT}(?:\s+(?:and\s+)?${N}\s?(m|mins?|minutes?))?\b`, (m) => inMinutes(m[1]!, m[2]!) + (m[3] ? num(m[3]) : 0)) ??
    t.take(String.raw`${lead}(half\s+an|an|one|a|a\s+half)\s+(hour|day)\b`, (m) => (m[1]!.startsWith("half") || m[1]!.endsWith("half") ? 0.5 : 1) * (m[2] === "day" ? 1_440 : 60)) ??
    t.take(String.raw`(?<![\d.,$])${N}[\s-]?(h|hrs?|hours?|mins?|minutes?|days?)\b`, (m) => inMinutes(m[1]!, m[2]!));
  return said ?? undefined;
}

const TYPES: Array<[string, Work]> = [
  [String.raw`\bchas(?:e|ing)[\s-]twap\b`, "chase_twap"], [String.raw`\btwap(?:ping)?\b`, "twap"], [String.raw`\bvwap\b`, "vwap"], [String.raw`\bpov\b`, "pov"], [String.raw`\bchas(?:e|ing)\b`, "chase"], [String.raw`\biceberg\b`, "iceberg"], [String.raw`\bswarm\b`, "swarm"],
];
function howOf(t: Text, reduce: boolean): How {
  const how: How = { work: "market" };
  const minutes = minutesOf(t);
  const clips = t.take(String.raw`\b(?:in|into|across|using|with)?\s*(\d+)\s+(?:parts|clips|pieces|slices|orders)\b`, (m) => Number(m[1]));
  const rate = t.take(String.raw`${N}\s?(?:%|percent)\s+(?:of\s+)?(?:the\s+)?(?:market(?:'s)?\s+)?volume\b`, (m) => num(m[1]!));
  const said = TYPES.flatMap(([re, w]) => (t.take(re) ? [w] : []));
  if (rate != null && !said.length) said.push("pov");
  const work = same(said, "way to work it");
  const market = !!t.take(String.raw`\b(?:at\s+)?(?:the\s+)?market(?:\s+price)?\b`);
  const limit = t.take(String.raw`\b(?:(?:with\s+)?(?:a\s+)?limit(?:\s+(?:price|order))?(?:\s+(?:of|at|@))?|no\s+(?:worse|higher|lower)\s+than|at|@)\s*${N}${END}`, (m) => num(m[1]!));
  const limitWord = !!t.take(String.raw`\blimit\b`);
  if (work) {
    how.work = work;
    if (market && work !== "swarm") throw new Unclear(`It says both ${work} and market: which one?`);
    if (limitWord && limit == null) throw new Unclear("A limit needs its price.");
  } else if (limit != null) {
    if (market) throw new Unclear("It says both a price and market: which one?");
    how.work = "limit";
  } else if (limitWord) throw new Unclear("A limit order needs its price.");
  if (limit != null) how.limit = limit;
  if (minutes != null) {
    if (!work && how.work === "market") {
      how.work = "twap";
      t.assumed.push("A time with no way to work it is read as a TWAP.");
    } else if (!work) throw new Unclear("A plain limit order takes no time: say twap, chase or vwap.");
    how.minutes = minutes;
  }
  if ((how.work === "twap" || how.work === "chase_twap") && how.minutes == null) throw new Unclear("Over how long? Say it like \"over 2 hours\".");
  if (clips != null) {
    if (how.work !== "iceberg" && how.work !== "swarm") throw new Unclear("Only an iceberg or a swarm is split into a number of parts.");
    how.clips = clips;
  } else if (how.work === "iceberg" || how.work === "swarm") {
    how.clips = PARTS;
    t.assumed.push(`Split into ${PARTS} parts, as the ticket starts with.`);
  }
  if (rate != null) {
    if (how.work !== "pov") throw new Unclear("A share of the volume is for a POV order.");
    how.rate = rate;
  }
  if (how.work === "iceberg" && how.limit == null) throw new Unclear("An iceberg needs a price, like \"at\" and the price.");
  if (!work && how.work === "market" && !market && !reduce) t.assumed.push("At market, as no price was given.");
  return how;
}
/** The ticket's own start for an iceberg and a swarm (web/src/lib/send.ts). */
const PARTS = 10;

const BELOW = "(?:under|below|beneath)";
const ABOVE = "(?:above|over)";
const dirOf = (w: string | undefined): { dir?: "below" | "above" } => (!w ? {} : /^(?:under|below|beneath)$/.test(w) ? { dir: "below" } : /^(?:above|over)$/.test(w) ? { dir: "above" } : {});
const STOP = String.raw`\b(?:stop(?:[\s-]?loss)?|sl)`;
function stopOf(t: Text): StopSpec | undefined {
  const to = String.raw`(?:\s+(?:is|goes|to|at|of|just|right|placed|set))*\s+`;
  const before = t.take<StopSpec>(String.raw`(?<![\d.,])${N}\s?(?:%|percent)\s+${STOP}\b(?!\s+(?:to|at|of|just|under|below|above|over|\$?\d))`, (m) => ({ pct: num(m[1]!) }));
  const found =
    t.take<StopSpec>(String.raw`${STOP}${to}(${BELOW}|${ABOVE}|behind|beyond|past)\s+(?:the\s+)?(biggest|largest|nearest|closest|next)?\s*(?:long\s+|short\s+)?(?:liquidation|liq)s?\s*(?:cluster|level|pool|wall|zone)?s?\b`, (m) => {
      if (!m[2]) t.assumed.push("The nearest liquidation cluster, as it wasn't said which.");
      return { cluster: m[2] === "biggest" || m[2] === "largest" ? "biggest" : "nearest", ...dirOf(m[1]) };
    }) ??
    t.take<StopSpec>(String.raw`${STOP}${to}(?:break[\s-]?even|(?:my\s+|the\s+)?entry(?:\s+price)?)\b`, () => ({ entry: true })) ??
    t.take<StopSpec>(String.raw`${STOP}(?:\s+(?:is|goes|to|at|of|just|right))*\s*[:=]?\s*(${BELOW}|${ABOVE})?\s*${N}\s?(?:%|percent)(?:\s+(?:away|(${BELOW}|${ABOVE})))?(?:\s+(?:from\s+|of\s+)?(?:the\s+|my\s+)?(entry|price))?(?!\w)`, (m) => ({ pct: num(m[2]!), ...(m[4] === "entry" ? { of: "entry" as const } : {}), ...dirOf(m[1] ?? m[3]) })) ??
    t.take<StopSpec>(String.raw`${STOP}(?:\s+(?:is|goes|to|at|of|just|right))*\s*[:=]?\s*(${BELOW}|${ABOVE})?\s*${N}${END}`, (m) => ({ at: num(m[2]!), ...dirOf(m[1]) }));
  if (before && found) throw new Unclear("It gives two stops: which one?");
  return before ?? found ?? undefined;
}

/** "target 2R", "5% target": how far, not where. */
function reachOf(t: Text): Enter["reach"] | undefined {
  const word = String.raw`(?:take[\s-]?profits?|tps?|targets?)`;
  const far = String.raw`(\d+(?:\.\d+)?)\s?(%|percent\b|r\b)`;
  const of = (n: string, u: string) => (u === "r" ? { r: num(n) } : { pct: num(n) });
  return (
    t.take(String.raw`\b${word}(?:\s+(?:is|are|at|to|of))*\s*[:=]?\s*${far}(?!\w)`, (m) => of(m[1]!, m[2]!)) ??
    t.take(String.raw`(?<![\d.,$])${far}\s+${word}\b`, (m) => of(m[1]!, m[2]!)) ??
    undefined
  );
}

function targetsOf(t: Text): number[] | undefined {
  const all = t.take(String.raw`\b(?:take[\s-]?profits?|tps?|targets?)(?:\s+(?:is|are|at|to|of))*\s*[:=]?\s*${N}${END}((?:\s*(?:,|and|/|&)\s*(?:and\s+)?${N}${END})*)`, (m) => {
    const more = [...(m[2] ?? "").matchAll(new RegExp(N, "g"))].map((x) => x[1]!).filter(Boolean);
    return [m[1]!, ...more].map(num);
  });
  return all ?? undefined;
}

function riskOf(t: Text): Enter["risk"] {
  const amount = (n: string, pct?: string) => (pct ? { pct: num(n) } : { usd: num(n) });
  const front = String.raw`\brisk(?:ing)?(?:\s+(?:only|of|is|at|about))*\s+${N}\s?(%|percent\b)?`;
  const back = String.raw`(?<!\b(?:stop|stop-loss|loss|sl)\s(?:(?:at|of|to)\s)?)(?<![\d.,$])${N}\s?(%|percent)?\s+(?:of\s+)?risk\b`;
  if (t.has(front) && t.has(back)) throw new Unclear("Is the risk the number before or after the word? Say it like \"risk 1%, stop 2%\".");
  return t.take(front, (m) => amount(m[1]!, m[2])) ?? t.take(back, (m) => amount(m[1]!, m[2])) ?? undefined;
}

/** A size with its coin: "1 btc", "$5000 of eth". Not a price with a coin after it ("at 88000 btc"). */
function sizeOf(t: Text): { coin: string; coins?: number; usd?: number } | null {
  const free = String.raw`(?<![\d.,$])(?<!\b(?:at|@|stop|sl|limit|target|tp|to|below|above|under|over|than)\s)`;
  return (
    t.take(String.raw`${free}\$${N}\s?(m|million)?(?:\s+(?:worth\s+)?of)?\s+${COIN}(?![\w%])`, (m) => {
      const coin = t.coin(m[3]);
      return coin ? { coin, usd: big(m[1]!, m[2]) } : null;
    }) ??
    t.take(String.raw`${free}${N}\s?(?:usdc?|dollars|bucks)(?:\s+(?:worth\s+)?of)?\s+${COIN}(?![\w%])`, (m) => {
      const coin = t.coin(m[2]);
      return coin ? { coin, usd: num(m[1]!) } : null;
    }) ??
    t.take(String.raw`${free}(?!\$)${N}\s?${COIN}(?![\w%])`, (m) => {
      const coin = /^[a-z]/.test(m[2]!) ? t.coin(m[2]) : null;
      return coin ? { coin, coins: num(m[1]!) } : null;
    })
  );
}
const coinAt = (t: Text, re: string, i = 1) => t.take(re, (m) => t.coin(m[i]));

// ---------- the actions ----------

function enter(t: Text): Enter {
  const leverage = t.take(String.raw`(?:\b(?:at|with|on)\s+)?${N}\s?x\b(?:\s+leverage)?|\bleverage\s+(?:of\s+)?${N}(?:\s?x\b)?`, (m) => num((m[1] ?? m[2])!));
  const size = sizeOf(t);
  const risk = riskOf(t);
  const stop = stopOf(t);
  const reach = reachOf(t);
  const targets = targetsOf(t);
  if (reach && targets) throw new Unclear("It gives a target twice: as a price and as a distance.");
  const how = howOf(t, false);
  const coin =
    size?.coin ??
    coinAt(t, String.raw`(?<=\b(?:buy|sell|bid|long|short|into|on|of|a|an)\s)${COIN}(?!\w)`) ??
    coinAt(t, String.raw`(?<!\S)${COIN}(?=\s+(?:long|short)\b)`) ??
    // The size gave a number with no coin beside it, or the verb was taken already: "twap btc", "swarm eth".
    coinAt(t, String.raw`(?<=\|\s+(?:\w+\s+){0,1})${COIN}(?!\w)`);
  if (!coin) throw new Unclear("Which coin? No market by a name in it was found.", t.left());
  const said: Side[] = [];
  while (t.take(String.raw`\b(?:buy|long|bid|go\s+long|open)\b`, (m) => (m[0] === "open" ? "" : said.push("long"), m))) {}
  const sells = t.has(String.raw`\bsell\b`) && !t.has(String.raw`\bshort\b`);
  while (t.take(String.raw`\b(?:sell|short|go\s+short)\b`, () => said.push("short"))) {}
  if (sells) t.assumed.push("Selling opens a short here. To get out of what is held, say \"sell my\" and the coin.");
  let side = same(said, "side");
  const into = t.take(String.raw`\b(?:get\s+|scale\s+)?into\b`);
  if (!side && into) {
    side = "long";
    t.assumed.push("\"Into\" is read as a long.");
  }
  if (!side) throw new Unclear("Long or short?", t.left());
  t.take(String.raw`^\s*(?:\|\s*)*(?:go|get|open|place|put|make|enter|start|run|do|work)\b`);
  return { do: "enter", coin, side, how, ...(size?.coins != null ? { coins: size.coins } : {}), ...(size?.usd != null ? { usd: size.usd } : {}), ...(risk ? { risk } : {}), ...(stop ? { stop } : {}), ...(targets ? { targets } : {}), ...(reach ? { reach } : {}), ...(leverage != null ? { leverage } : {}) };
}

/** Which position: "my eth long", "my long in eth", "eth", or neither when it wasn't said. */
function positionOf(t: Text): { coin: string | null; side: Side | null } {
  const mine = String.raw`(?:(?:my|the)\s+)?`;
  const two = t.take(String.raw`\b${mine}(?<!\S)${COIN}\s+${SIDE}(?:\s+position)?(?:'s)?\b`, (m) => (t.coin(m[1]) ? { coin: t.coin(m[1]), side: m[2] as Side } : null)) ?? t.take(String.raw`\b${mine}${SIDE}\s+(?:position\s+)?(?:(?:in|on|of)\s+)?${COIN}(?!\w)`, (m) => (t.coin(m[2]) ? { coin: t.coin(m[2]), side: m[1] as Side } : null));
  if (two) return two;
  const side = t.take(String.raw`\b(?:my|the)\s+${SIDE}(?:\s+position)?(?:'s)?\b`, (m) => m[1] as Side);
  const coin = coinAt(t, String.raw`\b(?:my|the)\s+${COIN}(?!\w)`) ?? coinAt(t, String.raw`\b(?:of|on|in|for|from)\s+${COIN}(?!\w)`) ?? coinAt(t, String.raw`(?<!\S)${COIN}(?!\S)`);
  t.take(String.raw`\b(?:my|its)\s+(?:position|trade)\b`) ?? t.take(String.raw`\bmy\b`);
  return { coin, side };
}

const SHARE: Array<[string, number]> = [
  [String.raw`\btwo[\s-]thirds(?:\s+of)?\b`, 200 / 3], [String.raw`\bthree[\s-]quarters(?:\s+of)?\b`, 75], [String.raw`\b(?:a\s+|one\s+)?half(?:\s+of)?\b`, 50], [String.raw`\b(?:a\s+|one\s+)third(?:\s+of)?\b`, 100 / 3], [String.raw`\b(?:a\s+|one\s+)quarter(?:\s+of)?\b`, 25],
  [String.raw`\b(?:all(?:\s+of)?|everything|the\s+(?:whole|entire|full)(?:\s+of)?)\b`, 100],
];
function close(t: Text): Close {
  const size = sizeOf(t);
  if (size?.usd != null) throw new Unclear("How much of the position to close can be a share or a number of coins, not dollars.");
  const shares = SHARE.flatMap(([re, pct]) => (t.take(re) ? [pct] : []));
  const pct = t.take(String.raw`${N}\s?(?:%|percent)(?!\s+(?:of\s+)?(?:the\s+)?(?:market(?:'s)?\s+)?volume)(?:\s+of)?`, (m) => num(m[1]!));
  if (pct != null) shares.push(pct);
  const percent = same(shares, "share");
  const how = howOf(t, true);
  const verb = t.take(String.raw`\b(?:close|exit|flatten|get\s+out\s+of|out\s+of|unwind)\b(?:\s+out(?:\s+of)?)?`);
  const cut = t.take(String.raw`\b(?:reduce|trim|sell|cover|cut|take)\b(?:\s+off)?`, (m) => m[0]);
  if (!verb && percent == null && size == null && cut && !/^(?:sell|cover)/.test(cut)) throw new Unclear("How much of it? Say half, 25% or a number of coins.");
  t.take(String.raw`\boff\b`);
  const p = positionOf(t);
  // What is sold was bought, and what is covered was sold.
  const by: Side | null = cut?.startsWith("sell") ? "long" : cut?.startsWith("cover") ? "short" : null;
  if (by && p.side && p.side !== by) throw new Unclear(`A ${p.side} is ${p.side === "short" ? "bought back" : "sold"}, not ${by === "long" ? "sold" : "covered"}: which one did you mean?`);
  if (size && p.coin && p.coin !== size.coin) throw new Unclear(`It names ${size.coin} and ${p.coin}: which one?`);
  if (size && percent != null) throw new Unclear("It gives a share and a number of coins: which one?");
  t.take(String.raw`\bfrom\b`);
  return { do: "close", coin: size?.coin ?? p.coin, side: p.side ?? by, how, ...(size ? { coins: size.coins! } : { percent: percent ?? 100 }) };
}

const SETS = String.raw`^\s*(?:set|move|put|place|raise|lower|tighten|bring|add)\b`;
function exits(t: Text): Exits {
  // "the stop on my eth long to 2900": the position goes to the end, so the stop and its price are side by side.
  const moved = new RegExp(String.raw`\b(stop(?:[\s-]loss)?|sl|target|tp|take[\s-]?profit)\s+((?:on|of|for|in)\s+(?:(?:my|the)\s+)?(?:[a-z0-9]+\s+){1,3}?)(?=(?:to|at|under|below|above|over|behind)\b)`).exec(t.s);
  if (moved) t.s = `${t.s.slice(0, moved.index)}${moved[1]} ${t.s.slice(moved.index + moved[0].length)} , ${moved[2]!.trim()}`;
  t.take(SETS);
  t.take(String.raw`\b(?:a|the|new|its)\s+(?=(?:new\s+)?(?:stop|sl|target|tp|take))`);
  t.take(String.raw`\bnew\b`);
  const stop = stopOf(t);
  const targets = targetsOf(t);
  if ((targets?.length ?? 0) > 1) throw new Unclear("An open position takes one target at a time.");
  if (!stop && !targets) throw new Unclear("Where should it go? Give a price, a distance in % or \"under the biggest liquidation cluster\".", t.left());
  return { do: "exits", ...positionOf(t), ...(stop ? { stop } : {}), ...(targets ? { target: targets[0]! } : {}) };
}

function trail(t: Text): Trail {
  t.take(SETS);
  // "trail my eth stop by 2%": the position first, the distance wherever it is.
  const by = t.take(String.raw`(?:\b(?:by|of|at|to)\s+)?${N}\s?(%|percent\b)?(?:\s+(?:behind|below|above|away))?`, (m) => (m[2] ? { percent: num(m[1]!) } : m[1]!.startsWith("$") ? { usd: num(m[1]!) } : null));
  if (!by) throw new Unclear("How far behind the price? Say 2% or $50.");
  t.take(String.raw`\btrail(?:ing)?\b(?:\s+(?:the\s+|a\s+)?stop(?:[\s-]loss)?)?`);
  const p = positionOf(t);
  t.take(String.raw`\bstop(?:[\s-]loss)?\b`);
  return { do: "trail", ...p, ...by };
}

const OUT = String.raw`\b(?:close|exit|reduce|trim|flatten|unwind|cover|cut|out\s+of|take\s+(?:off|half|a\s+(?:third|quarter)|\d+\s?%))\b|\bsell\b.*\b(?:my|all)\b`;
const STARTS_TRAIL = String.raw`^(?:(?:set|put|place|add)\s+)?(?:(?:a|my|the)\s+)*trail`;
const STARTS_EXITS = String.raw`^(?:(?:set|move|put|place|raise|lower|tighten|bring|add)\s+)?(?:(?:my|the|a|new|its)\s+)*(?:[a-z0-9]+(?:'s)?\s+)?(?:(?:long|short)(?:'s)?\s+)?(?:position's\s+)?(?:stop|sl|targets?|tp|take[\s-]?profits?)\b`;
function actionOf(t: Text): Action {
  if (t.has(STARTS_TRAIL)) return trail(t);
  if (t.has(STARTS_EXITS)) return exits(t);
  return t.has(OUT) ? close(t) : enter(t);
}

// ---------- the condition ----------

const HOLDS = String.raw`(?:is|are|goes?|go|gets?|turns?|turn|becomes?|flips?|trades?|moves?|drops?|falls?|dips?|rises?|climbs?|breaks?|crosses|jumps?)`;
type When = { price: Trigger; coin: string | null } | { check: (coin: string) => ThesisCheck; coin: string | null };

function whenOf(t: Text): When {
  if (t.has(String.raw`\bsmart[\s-]money\b`)) throw new Unclear("There is no feed here for smart money. The nearest one is how Binance's top traders are positioned: say \"if top traders turn net short ETH\" to use that instead.", ["smart money"]);
  const op = (w: string): ">" | "<" => (/^(?:above|over|positive|long|up|ris|climb|grow|jump|gain)/.test(w) ? ">" : "<");
  const top = t.take(String.raw`\b(?:the\s+)?top\s+traders\s+${HOLDS}\s+(?:net\s+)?(long|short)\b(?:\s+(?:on\s+|in\s+)?${COIN}(?!\w))?`, (m) => (m[2] && !t.coin(m[2]) ? null : { side: m[1]!, coin: t.coin(m[2]) }));
  if (top) return { coin: top.coin, check: (c) => ({ kind: "metric_threshold", series: `ls_top:${c}`, op: op(top.side), value: 1 }) };
  const fund = t.take(String.raw`\b(?:the\s+)?(?:${COIN}\s+)?funding(?:\s+on\s+${COIN})?\s+${HOLDS}\s+(positive|negative)\b`, (m) => ((m[1] && !WORDS.has(m[1]) && !t.coin(m[1])) || (m[2] && !t.coin(m[2])) ? null : { coin: t.coin(m[1]) ?? t.coin(m[2]), sign: m[3] as "positive" | "negative" }));
  if (fund) return { coin: fund.coin, check: (asset) => ({ kind: "funding_sign", asset, sign: fund.sign }) };
  const oi = t.take(String.raw`\b(?:${COIN}\s+)?(?:open\s+interest|oi)\s+(ris|climb|grow|jump|fall|drop)\w*\s+(?:by\s+)?(?:more\s+than\s+)?${N}\s?%\s+(?:in|over|within)\s+(?:(\d+)\s?h(?:ours?)?|an\s+hour|a\s+day)\b`, (m) => (m[1] && !WORDS.has(m[1]) && !t.coin(m[1]) ? null : { coin: t.coin(m[1]), op: op(m[2]!), pct: num(m[3]!), h: m[4] ? Number(m[4]) : /day$/.test(m[0]) ? 24 : 1 }));
  if (oi) return { coin: oi.coin, check: (asset) => ({ kind: "oi_change", asset, window_h: oi.h, op: oi.op, pct: oi.op === ">" ? oi.pct : -oi.pct }) };
  const liq = t.take(String.raw`(?:\bmore\s+than\s+)?${N}\s?(m|million|b|billion)?\s+(?:of|in)\s+(?:${COIN}\s+)?(longs|shorts)\s+(?:is|are|get|gets)\s+(?:liquidated|forced\s+out)\s+(?:in|over|within)\s+(?:(\d+)\s?h(?:ours?)?|an\s+hour|a\s+day)\b`, (m) => (m[3] && !t.coin(m[3]) ? null : { usd: big(m[1]!, m[2]), coin: t.coin(m[3]), side: m[4] === "longs" ? ("long" as const) : ("short" as const), h: m[5] ? Number(m[5]) : /day$/.test(m[0]) ? 24 : 1 }));
  if (liq) return { coin: liq.coin, check: (asset) => ({ kind: "liquidations", asset, side: liq.side, window_h: liq.h, op: ">=", usd: liq.usd }) };
  const move = t.take(String.raw`(?<!\S)(?:(?:the\s+)?(?:it|price)|${COIN})\s+(?:is\s+)?(ris|climb|jump|gain|up|fall|drop|dip|down)\w*\s+(?:by\s+)?(?:more\s+than\s+)?${N}\s?%\s+(?:in|over|within|on)\s+(?:(an|1|4|24)\s?h(?:ours?)?|(?:a|the)\s+(day))\b`, (m) => (m[1] && !t.coin(m[1]) ? null : { coin: t.coin(m[1]), op: op(m[2]!), pct: num(m[3]!), h: m[5] ? "24" : m[4] === "an" ? "1" : m[4]! }));
  if (move) return { coin: move.coin, check: (c) => ({ kind: "metric_threshold", series: `chg_${move.h}h:${c}`, op: move.op, value: move.op === ">" ? move.pct : -move.pct }) };
  const who = String.raw`(?:(?:the\s+)?(?:it|price|mark)|${COIN}(?:\s+price)?)`;
  const held = t.take(String.raw`(?<!\S)${who}\s+(?:holds?|stays?|closes?)\s+(above|over|below|under)\s+${N}\s+for\s+(\d+)\s?h(?:ours?)?\b`, (m) => (m[1] && !t.coin(m[1]) ? null : { coin: t.coin(m[1]), op: op(m[2]!), level: num(m[3]!), h: Number(m[4]) }));
  if (held) return { coin: held.coin, check: (asset) => ({ kind: "price_held", asset, op: held.op, level: held.level, window_h: held.h }) };
  const px = t.take<{ coin: string | null; price: Trigger }>(String.raw`(?<!\S)${who}\s+(?:(falls?|drops?|dips?|rises?|climbs?|jumps?)\s+to|${HOLDS}?\s*(above|over|below|under)|(?:hits?|reaches|reach|touches|gets?\s+to|trades?\s+at))\s+${N}${END}`, (m) => {
    if (m[1] && !t.coin(m[1])) return null;
    const w = m[3] ?? m[2];
    return { coin: t.coin(m[1]), price: { px: num(m[4]!), ...(w ? { when: op(w) === ">" ? ("above" as const) : ("below" as const) } : {}) } };
  });
  if (px) return px;
  throw new Unclear("That condition isn't one the desk can watch. It knows a price, funding, open interest, liquidations, a % move and Binance's top traders.", t.left());
}

const DO = String.raw`(?:close|exit|buy|sell|set|move|trail|twap|swarm|chase|reduce|trim|cut|flatten|take|cover)`;
/** The condition and the action of "if X, do Y" and "do Y if X[, and the rest of Y]". */
function split(s: string): { when: string | null; what: string } {
  const front = new RegExp(String.raw`^(?:if|when|once)\s+(.+?)\s*(?:,\s*(?:then\s+)?|\s+then\s+|\s+(?=${DO}\b))(.+)$`).exec(s);
  if (front) return { when: front[1]!, what: front[2]! };
  const back = /^(.+?)[\s,]+(?:if|when|once)\s+([^,]+)(?:,\s*(.+))?$/.exec(s);
  return back ? { when: back[2]!, what: [back[1], back[3]].filter(Boolean).join(" , ") } : { when: null, what: s };
}

const POLITE = /^(?:(?:please|can you|could you|i want to|i wanna|i'd like to|i would like to|let's|lets|go ahead and)\s+)+/;
function clean(text: string): string {
  let s = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d"]/g, "").replace(/\s+/g, " ").trim();
  if (POLITE.test(s)) s = s.replace(POLITE, "").replace(/\?$/, "");
  return s.replace(/\?/g, " ? ").replace(/[!;]/g, " , ").replace(/\.(?!\d)/g, " , ").replace(/,(?!\d{3}(?!\d))/g, " , ").replace(/\s+/g, " ").replace(/(?:\s,)+$/, "").replace(/^(?:,\s)+/, "").trim();
}

export const MAX_TEXT = 400;

/** Reads `text`. `coins`: every market there is, by the name the tools take. */
export function read(text: string, coins: Iterable<string>): Reading {
  const map = new Map([...coins].map((c) => [c.toLowerCase(), c]));
  try {
    if (!text.trim()) throw new Unclear("Say what to do, like \"twap into 1 btc over 2 hours, stop 2% below\".");
    if (text.length > MAX_TEXT) throw new Unclear(`Keep it to one order, up to ${MAX_TEXT} characters.`);
    const { when, what } = split(clean(text));
    let w: When | null = null;
    if (when) {
      const t = new Text(when, map);
      w = whenOf(t);
      const left = t.left();
      if (left.length) throw new Unclear(`In the condition, "${left.join(" ")}" isn't understood.`, left);
    }
    const t = new Text(what, map);
    const action = actionOf(t);
    const left = t.left();
    if (left.length) throw new Unclear(`"${left.join(" ")}" isn't understood, so nothing is done with the rest either.`, left);
    if (!w) return { ok: true, say: { action, assumptions: t.assumed } };
    if (w.coin && !action.coin) {
      action.coin = w.coin;
      t.assumed.push(`The ${w.coin} position, as that is the coin the condition is about.`);
    }
    if ("price" in w && "how" in action && (!w.coin || w.coin === action.coin)) return { ok: true, say: { action: { ...action, how: { ...action.how, trigger: w.price } }, assumptions: t.assumed } };
    if (action.do === "enter") throw new Unclear("A new trade can wait for its own coin's price, not for anything else yet. Closing, a stop and a trailing stop can.");
    const coin = w.coin ?? action.coin;
    if (!coin) throw new Unclear("Which coin is the condition about?");
    if ("price" in w) {
      if (!w.price.when) throw new Unclear("Above or below that price?");
      return { ok: true, say: { action, when: { kind: "price_vs_level", asset: coin, op: w.price.when === "above" ? ">=" : "<=", level: w.price.px }, assumptions: t.assumed } };
    }
    return { ok: true, say: { action, when: w.check(coin), assumptions: t.assumed } };
  } catch (e) {
    if (e instanceof Unclear) return { ok: false, problem: e.message, unread: e.unread };
    throw e;
  }
}
