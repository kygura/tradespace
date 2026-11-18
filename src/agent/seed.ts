// The journal's first lessons (source agent:claude, period 2026). Posted with `bun run agent seed`, through the edit pass.
export const SEED_LESSONS: Array<{ title: string; assets: string[]; tags: string[]; raw: string }> = [
  {
    title: "Be stubborn about levels, loose about stories",
    assets: ["BTC"],
    tags: ["levels", "narrative", "stubbornness"],
    raw: "The good trades of 2026 came from holding a view on a price zone: shorting the 86K supply range (March/April, and again in November, which I was confident in and didn't take). The misses came from holding a view on a narrative: that further escalation in the Iran war wasn't priced, and that coins like ZEC shouldn't run. Stubbornness pays when it's about where people will be forced to act, and costs when it's about what people ought to believe.",
  },
  {
    title: "Price is the crowd's story with leverage behind it",
    assets: [],
    tags: ["narrative", "regime", "market-structure"],
    raw: 'Reality rarely moves price directly. People\'s reactions do, and those reactions are incomplete stories. After the Iran strikes and the death of the supreme leader, the market priced "this is as bad as it gets", bottomed, and rallied to 86K on peace talks taken at face value. The story was wrong and price still followed it. Trade the story and its gaps, not your own read of reality.',
  },
  {
    title: "Reality enters price through forced flows",
    assets: [],
    tags: ["market-structure", "liquidations", "levels"],
    raw: "Two channels: belief (discretionary revisions, slow and emotional) and mechanics (liquidations, margin, funding, expiries). Volatility spikes are usually positioning breaking during a story revision. The 86K shorts sat where both met: a peace narrative on top of trapped longs over a supply shelf.",
  },
  {
    title: "Look for the second-order trade the crowd's story leaves out",
    assets: ["HYPE"],
    tags: ["rotation", "narrative"],
    raw: "HYPE benefited directly from the war because Hyperliquid was the only always-on venue to speculate on oil perps and war volatility 24/7. The crowd priced the first-order effect (escalation is bad) and missed where the speculation would flow. That rotation was catchable in February.",
  },
  {
    title: "The market doesn't grade merit",
    assets: ["ZEC"],
    tags: ["narrative", "rotation"],
    raw: "ZEC ran on an influencer-driven privacy narrative despite a major security flaw this summer, while Monero, the coin actually used for privacy, didn't get the bid. My opinion of the coin was irrelevant to the trade. When a story I think is dumb catches, the edge is in the crowd's behavior.",
  },
];

export const seedBodies = () => SEED_LESSONS.map((l) => ({ kind: "lesson", source: "agent:claude", period: "2026", status: "draft", on_duplicate: "ask", ...l }));
