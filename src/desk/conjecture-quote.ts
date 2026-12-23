// The narrative fact of a conjecture: a sentence code finds, word for word, on a page from a publisher it knows, with a
// publication date the page itself carries. The model supplies the address and the sentence; it cannot vouch for either.
import type { Fetch } from "../http.ts";
import type { QuoteCheck } from "./conjecture.ts";

/** Publishers a narrative may come from; CONJECTURE_SOURCES adds more (hosts, comma separated). */
export const QUOTE_HOSTS = [
  "federalreserve.gov", "bls.gov", "bea.gov", "treasury.gov", "sec.gov", "cftc.gov", "whitehouse.gov", "congress.gov", "ecb.europa.eu",
  "glassnode.com", "coindesk.com", "theblock.co", "reuters.com", "bloomberg.com", "cnbc.com", "apnews.com",
];
const MAX_BYTES = 3_000_000;

/** Text as compared: entities and typographic quotes folded, whitespace collapsed, case ignored. */
export const fold = (s: string) =>
  s.replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&(?:quot|ldquo|rdquo|#8220|#8221|#34);|[“”]/gi, '"').replace(/&(?:apos|lsquo|rsquo|#8216|#8217|#39|#x27);|[‘’]/gi, "'").replace(/&(?:ndash|mdash|#8211|#8212);|[–—]/gi, "-").replace(/\s+/g, " ").trim().toLowerCase();

const textOf = (html: string) => fold(html.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<\/?(?:a|b|i|em|strong|span|mark|sup|sub)\b[^>]*>/gi, "").replace(/<[^>]+>/g, " "));

/** The date the page gives for itself. A date with no clock time counts from the start of that day. */
export function publishedAt(html: string): string | null {
  const tries = [
    /<meta[^>]+(?:property|name|itemprop)=["'](?:article:published_time|datePublished|date|dc\.date|parsely-pub-date|sailthru\.date)["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name|itemprop)=["'](?:article:published_time|datePublished|parsely-pub-date)["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
    /<time[^>]+datetime=["']([^"']+)["']/i,
  ];
  for (const re of tries) {
    const t = Date.parse(re.exec(html)?.[1] ?? "");
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
}

export const quoteHosts = (env: Record<string, string | undefined>) => [...QUOTE_HOSTS, ...(env.CONJECTURE_SOURCES ?? "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x) && !/^[\d.]+$/.test(x))];

export async function checkQuote(url: string, quote: string, hosts: readonly string[], f: Fetch = fetch): Promise<QuoteCheck> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, why: "the address is not a URL" };
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port || u.username || !hosts.some((h) => host === h || host.endsWith(`.${h}`))) return { ok: false, why: `${host} is not a publisher code accepts` };
  try {
    // A redirect is refused: it could lead off the list.
    const r = await f(u.toString(), { redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(12_000) });
    if (!r.ok) return { ok: false, why: `${host} answered ${r.status}, so the sentence could not be checked` };
    if (Number(r.headers.get("content-length") ?? 0) > MAX_BYTES) return { ok: false, why: "the page is too large to check" };
    const html = (await r.text()).slice(0, MAX_BYTES);
    if (!textOf(html).includes(fold(quote))) return { ok: false, why: "the sentence is not on the page" };
    const at = publishedAt(html);
    return at ? { ok: true, publishedAt: at } : { ok: false, why: "the page carries no publication date" };
  } catch (e) {
    return { ok: false, why: `${host} could not be read (${(e as Error).message.slice(0, 80)})` };
  }
}
