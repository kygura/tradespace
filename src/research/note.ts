// The daily desk note: the desk's own data (src/research/context.ts) plus a web search for news and catalysts, written
// as a short calm note per coin with sources. One streamed call with the web search server tool and a JSON schema
// output; if the API refuses that combination (400), it falls back to two calls: research with web search writing
// plain text, then a short call without tools that converts the text to the schema.
//
// Claude cites sources by their exact URL from the search results; the code keeps only URLs that really came back from
// a `web_search_tool_result` block (deduped), numbers them, and the note refers to them by index.
import Anthropic from "@anthropic-ai/sdk";
import type { BetaContentBlock, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { newId } from "../journal/util.ts";
import { FALLBACK_BETA, MAX_TOKENS, ResearchError, cachedSystem, parseJsonOutput, runToEnd, strings, type MessagesStream } from "./claude.ts";
import type { DeskContext } from "./context.ts";
import type { CoinNote, DeskNote, Source } from "./types.ts";

export const NOTE_SYSTEM = `You write the daily desk note for one discretionary crypto perps trader who trades prop-firm accounts. The desk's rule is calm: research informs a written plan; it never places one, and it describes the plan and the facts, not the market's urgency.

The user turn is the desk's own data as JSON:
- regime: the higher-timeframe market read (label, range zone, change risk, stance, per-coin summaries) and the cycle overlay; regime_note says why it is missing, if it is.
- market: Hyperliquid mark price, 24 h move %, funding (annualized %), open interest and 24 h volume per coin; market_note names gaps.
- scan: the scanner's latest ideas (setup, entry, stop, target, R:R, regime note).
- open_trades: his open and planned journal trades.
- theses: his own written thesis per coin: bias (long, short, neutral), text, invalidation price, review_by date; stale = past its review date.
- universe: the coins this note covers.
- regime_thesis: the desk's living regime thesis (phase, stance, the lines that change the call, key levels, how the field of sources leans), when one exists. Read each coin against it and say in the summary when the week's news pushes against it.

What to do:
1. Search the web for news and scheduled catalysts (listings, unlocks, upgrades, governance votes, macro dates, exchange or regulatory events) from about the last 48 hours and the coming week. Put coins with a thesis or an open trade first. You have up to 8 searches; cover several coins in one search where that works.
2. For every coin in the universe write one entry:
   - read: 2 to 4 plain sentences on what is going on, from the desk data and what you found.
   - thesis_fit: how that read compares with his own thesis for the coin: "agrees", "disagrees", "mixed", or "no_thesis" when he has not written one. Say so in the read when a thesis is stale, and mention the invalidation price when price is near it.
   - catalysts and risks: short lines, dated where you can. Empty lists are fine.
   - source_urls: the URLs, copied exactly from your search results, that support this entry.
3. summary: 2 to 3 sentences for the whole desk. watch: a few short lines on levels or dated events worth noticing in the coming days.

Rules:
- Cite only pages that appeared in your search results, by their exact URL. Never invent a source, a number, a date or an event. When you found nothing relevant for a coin, write "No news found." in its read, base the rest on the desk data, and leave source_urls empty.
- No financial advice. Do not tell him to buy, sell, enter, exit, add, cut or size anything, and do not predict prices as certainties. Compare the market with his own thesis and leave the decision to his written plan.
- Calm wording: no urgency or hype words ("act now", "don't miss", "urgent", "breaking", "explosive", "massive", "moon", "crash"), no exclamation marks, no countdowns.
- Use the desk's numbers as given and say when a piece of desk data is missing.`;

const NOTE_JSON_ONLY = "Reply with the JSON object only.";

export const NOTE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "coins", "watch"],
  properties: {
    summary: { type: "string" },
    coins: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["coin", "read", "thesis_fit", "catalysts", "risks", "source_urls"],
        properties: {
          coin: { type: "string" },
          read: { type: "string" },
          thesis_fit: { type: "string", enum: ["agrees", "disagrees", "mixed", "no_thesis"] },
          catalysts: { type: "array", items: { type: "string" } },
          risks: { type: "array", items: { type: "string" } },
          source_urls: { type: "array", items: { type: "string" } },
        },
      },
    },
    watch: { type: "array", items: { type: "string" } },
  },
} as const;

export const CONVERT_SYSTEM = `You convert a trader's research notes into a fixed JSON shape. Keep the notes' wording, tone and facts; add nothing that is not in them. For each coin in the universe give read (2 to 4 sentences), thesis_fit ("agrees", "disagrees", "mixed", or "no_thesis" when the theses list has none for the coin), catalysts, risks and source_urls (only URLs from the sources list, copied exactly). If the notes say nothing about a coin, its read is "No news found." with empty lists. Reply with the JSON object only.`;

export const WEB_SEARCH: WebSearchTool = { type: "web_search_20260209", name: "web_search", max_uses: 8 };

/** Canonical form for deduping: lower-case host, no fragment, no trailing slash. */
export function normUrl(u: string): string {
  try {
    const x = new URL(u.trim());
    x.hash = "";
    x.hostname = x.hostname.toLowerCase();
    return x.toString().replace(/\/+(\?|$)/, "$1");
  } catch {
    return u.trim();
  }
}

/** Every web search result in the blocks, deduped by URL, in the order first seen. Error results are skipped. */
export function extractSources(blocks: BetaContentBlock[]): Source[] {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const b of blocks) {
    if (b.type !== "web_search_tool_result" || !Array.isArray(b.content)) continue;
    for (const r of b.content) {
      if (r?.type !== "web_search_result" || typeof r.url !== "string" || !/^https?:\/\//i.test(r.url)) continue;
      const k = normUrl(r.url);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ title: (r.title || r.url).slice(0, 300), url: r.url });
    }
  }
  return out;
}

const FITS = ["agrees", "disagrees", "mixed", "no_thesis"] as const;

/** Claude's JSON as a DeskNote body: known coins only, sources limited to real search results and re-indexed to the
 * ones cited. */
export function buildNote(raw: unknown, found: Source[], ctx: DeskContext): Pick<DeskNote, "summary" | "coins" | "watch" | "sources"> {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const byUrl = new Map(found.map((s) => [normUrl(s.url), s]));
  const used: Source[] = [];
  const index = new Map<string, number>();
  const cite = (u: string): number | null => {
    const k = normUrl(u);
    const s = byUrl.get(k);
    if (!s) return null;
    if (!index.has(k)) {
      index.set(k, used.length);
      used.push(s);
    }
    return index.get(k)!;
  };
  const hasThesis = new Set(ctx.theses.map((t) => t.coin));
  const coins: CoinNote[] = [];
  const seen = new Set<string>();
  for (const c of Array.isArray(o.coins) ? (o.coins as Array<Record<string, unknown>>) : []) {
    const coin = String(c?.coin ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!coin || seen.has(coin) || typeof c.read !== "string" || !c.read.trim()) continue;
    seen.add(coin);
    let fit = FITS.includes(c.thesis_fit as (typeof FITS)[number]) ? (c.thesis_fit as CoinNote["thesis_fit"]) : "mixed";
    if (!hasThesis.has(coin)) fit = "no_thesis";
    else if (fit === "no_thesis") fit = "mixed";
    const sources = [...new Set(strings(c.source_urls, 20, 2000).map(cite).filter((i): i is number => i != null))];
    coins.push({ coin, read: c.read.trim().slice(0, 1200), thesis_fit: fit, catalysts: strings(c.catalysts, 8, 300), risks: strings(c.risks, 8, 300), sources });
  }
  if (!coins.length) throw new ResearchError("Claude's note had no coins.", "bad_output");
  const order = new Map(ctx.universe.map((c, i) => [c, i]));
  coins.sort((a, b) => (order.get(a.coin) ?? 99) - (order.get(b.coin) ?? 99));
  return { summary: typeof o.summary === "string" ? o.summary.trim().slice(0, 1200) : "", coins, watch: strings(o.watch, 10, 300), sources: used };
}

export type NoteDeps = { call: MessagesStream; model: string; now: number };

export type WebSearchTool = { type: "web_search_20260209"; name: "web_search"; max_uses: number };

/** One research request with web search and a JSON schema answer, shared by the desk note and plan research. */
export type SearchJsonSpec = {
  /** The system prompt; "Reply with the JSON object only." is added for the one-call path. */
  system: string;
  schema: Record<string, unknown>;
  /** The user turn (the gathered data as JSON). */
  user: string;
  search: WebSearchTool;
  effort: "low" | "medium" | "high";
  /** Fallback, first call: appended to the user turn to ask for plain text. */
  textAsk: string;
  /** Fallback, second call: the converter's system prompt and its user turn from the found sources and the text. */
  convertSystem: string;
  convertInput: (sources: Source[], text: string) => unknown;
};
export type SearchJsonResult = { raw: unknown; sources: Source[]; usage: { input_tokens: number; output_tokens: number; web_searches: number } };

/** One streamed call with the web search tool and a JSON schema output. If the API refuses that combination (400), two
 * calls: research with web search as plain text, then a short call without tools that converts it to the schema.
 * `sources` are every search result seen (deduped); callers keep only the ones Claude cites. */
export async function searchToJson(spec: SearchJsonSpec, deps: { call: MessagesStream; model: string }): Promise<SearchJsonResult> {
  const base = {
    model: deps.model,
    max_tokens: MAX_TOKENS,
    betas: [FALLBACK_BETA],
    fallbacks: "default" as const,
    tools: [spec.search],
  };
  try {
    const r = await runToEnd(deps.call, {
      ...base,
      system: cachedSystem(`${spec.system}\n${NOTE_JSON_ONLY}`),
      output_config: { effort: spec.effort, format: { type: "json_schema", schema: spec.schema } },
      messages: [{ role: "user", content: spec.user }],
    } satisfies BetaMessageStreamParams);
    const raw = parseJsonOutput(r.final.content);
    return { raw, sources: extractSources(r.blocks), usage: r.usage };
  } catch (e) {
    // The API refused web search with a JSON schema in one request: research as text, then convert.
    if (!(e instanceof ResearchError) || e.code !== "api" || !(e.cause instanceof Anthropic.BadRequestError)) throw e;
  }
  const r = await runToEnd(deps.call, {
    ...base,
    system: cachedSystem(spec.system),
    output_config: { effort: spec.effort },
    messages: [{ role: "user", content: `${spec.user}\n\n${spec.textAsk}` }],
  });
  const sources = extractSources(r.blocks);
  const text = r.final.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const conv = await runToEnd(deps.call, {
    model: deps.model,
    max_tokens: 16_000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    system: cachedSystem(spec.convertSystem),
    output_config: { effort: "low", format: { type: "json_schema", schema: spec.schema } },
    messages: [{ role: "user", content: JSON.stringify(spec.convertInput(sources, text)) }],
  });
  return {
    raw: parseJsonOutput(conv.final.content),
    sources,
    usage: { input_tokens: r.usage.input_tokens + conv.usage.input_tokens, output_tokens: r.usage.output_tokens + conv.usage.output_tokens, web_searches: r.usage.web_searches },
  };
}

/** Writes one note from the gathered context. Throws ResearchError on refusal, cut-off or unusable output. */
export async function writeNote(ctx: DeskContext, deps: NoteDeps): Promise<DeskNote> {
  const r = await searchToJson(
    {
      system: NOTE_SYSTEM,
      schema: NOTE_SCHEMA as unknown as Record<string, unknown>,
      user: JSON.stringify(ctx),
      search: WEB_SEARCH,
      effort: "medium",
      textAsk: "Write the note as plain text: one section per coin with read, thesis fit, catalysts, risks and the source URLs, then the summary and watch lines.",
      convertSystem: CONVERT_SYSTEM,
      convertInput: (sources, notes) => ({ universe: ctx.universe, theses: ctx.theses.map((t) => ({ coin: t.coin, bias: t.bias })), sources, notes }),
    },
    deps,
  );
  const body = buildNote(r.raw, r.sources, ctx);
  return { id: newId(), created: new Date(deps.now).toISOString(), model: deps.model, ...body, usage: r.usage };
}
