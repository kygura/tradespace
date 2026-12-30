// The narratives a setup or plan may say it comes from (docs/setups.md). They live in narratives/*.json, which only the
// routine writes; this reads them and checks a name. A narrative never opens, sizes, blocks or ends a trade.
import { InputError } from "../core/risk.ts";
import type { Fetch } from "../http.ts";
import { loadNarratives } from "../narratives-load.ts";
import type { Direction, Narrative } from "../watch/narratives.ts";

type Env = Record<string, string | undefined>;
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; list: Promise<Narrative[]> }>();

/** Every narrative, read at most once in five minutes: the page asks once a minute, and they may be one request a file. */
export function stories(env: Env, f: Fetch, fresh = false): Promise<Narrative[]> {
  const key = [env.RADAR_NARRATIVES_DIR, env.RADAR_GITHUB_TOKEN ? "token" : "", env.RADAR_PUBLIC_READ, env.RADAR_REPO, env.RADAR_BRANCH].join("|");
  const hit = cache.get(key);
  if (hit && !fresh && Date.now() - hit.at < TTL_MS) return hit.list;
  const list = loadNarratives(env, f).then((r) => r.list);
  cache.set(key, { at: Date.now(), list });
  list.then((l) => l.length || cache.delete(key));
  return list;
}

export interface Story {
  slug: string;
  title: string;
  /** Where this asset should go if it happens. */
  ifYes: Direction;
  /** What it means for this asset, in the narrative's own note on it. */
  note?: string;
  /** The date or window it should resolve by. */
  by: string | null;
  open: boolean;
}
export function storyOn(n: Narrative, coin: string): Story | null {
  const a = n.assets.find((x) => x.symbol === coin);
  return a ? { slug: n.slug, title: n.title, ifYes: a.ifYes, ...(a.note ? { note: a.note } : {}), by: n.expectedBy ?? n.window ?? null, open: n.status === "open" } : null;
}

/** Refuses a name that isn't an open narrative on this coin, and says which ones are. */
export async function checkStories(env: Env, f: Fetch, slugs: readonly string[], coin: string): Promise<void> {
  if (!slugs.length) return;
  let all = await stories(env, f);
  const openOn = () => all.filter((n) => storyOn(n, coin)?.open).map((n) => n.slug);
  // One written a minute ago isn't in the kept copy yet.
  if (slugs.some((s) => !openOn().includes(s))) all = await stories(env, f, true);
  if (!all.length) throw new InputError("narratives: the narratives can't be read now, so none can be named. Leave them out and add them later");
  const open = openOn();
  const bad = slugs.filter((s) => !open.includes(s));
  if (bad.length) throw new InputError(`narratives: ${bad.join(", ")} ${bad.length === 1 ? "is not an open narrative" : "are not open narratives"} on ${coin}. ${open.length ? `Open on it: ${open.join(", ")}` : "None is open on it"}`);
}
