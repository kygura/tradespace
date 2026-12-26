// Hyperliquid's API for one account: public reads by address, and actions signed by the agent wallet. The key is held in a
// private field, only signs, and is never sent. Host: mainnet, or testnet through HYPERLIQUID_API_URL, nothing else.
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { addressOf, signAction } from "./sign.ts";

type Env = Record<string, string | undefined>;
export const HL_MAINNET = "https://api.hyperliquid.xyz";
export const HL_TESTNET = "https://api.hyperliquid-testnet.xyz";

export function hlBase(env: Env): string {
  const v = env.HYPERLIQUID_API_URL?.trim().replace(/\/+$/, "") || HL_MAINNET;
  if (v !== HL_MAINNET && v !== HL_TESTNET) throw new Error(`HYPERLIQUID_API_URL must be ${HL_MAINNET} or ${HL_TESTNET}`);
  return v;
}


/** Hyperliquid answered and said no. */
export class HlRefused extends Error {}
/** No clear answer: an order sent may still have been taken. */
export class HlUnsure extends Error {}

/** Reads are shared this long: one pass of the engine asks the same thing several times, and the budget is per IP. */
const CACHE_MS = 1_500;
const cache = new WeakMap<Fetch, Map<string, { at: number; v: Promise<unknown> }>>();
let lastNonce = 0;
const nonce = () => (lastNonce = Math.max(Date.now(), lastNonce + 1));

export class HlApi {
  readonly #key: string;
  readonly agent: string;
  readonly base: string;
  constructor(
    key: string,
    env: Env,
    private readonly f: Fetch,
    private readonly cacheMs = CACHE_MS,
  ) {
    this.#key = key;
    this.agent = addressOf(key);
    this.base = hlBase(env);
  }

  /** One info read. `fresh` skips the shared answer. */
  async info<T>(body: Record<string, unknown>, o: { fresh?: boolean; keepMs?: number } = {}): Promise<T> {
    let mine = cache.get(this.f);
    if (!mine) cache.set(this.f, (mine = new Map()));
    const k = `${this.base}${JSON.stringify(body)}`;
    const hit = mine.get(k);
    if (hit && !o.fresh && this.cacheMs > 0 && Date.now() - hit.at < (o.keepMs ?? this.cacheMs)) return (await hit.v) as T;
    const v = this.read(body);
    if (mine.size > 200) mine.clear();
    mine.set(k, { at: Date.now(), v });
    v.catch(() => mine!.delete(k));
    return (await v) as T;
  }

  private async read(body: Record<string, unknown>): Promise<unknown> {
    for (let i = 0; ; i++) {
      const r = await this.f(`${this.base}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (r.ok) return await r.json();
      if (r.status !== 429 || i >= 2) throw new Error(`Hyperliquid ${String(body.type)}: HTTP ${r.status}`);
      await new Promise((x) => setTimeout(x, 400 * (i + 1)));
    }
  }

  /** Sign and send one trading action. Returns the statuses it was answered with, one per order. */
  async act(action: Record<string, unknown>, o: { expiresAfter?: number } = {}): Promise<unknown[]> {
    const n = nonce();
    const signature = signAction(this.#key, { action, nonce: n, testnet: this.base === HL_TESTNET, ...o });
    let b: { status?: string; response?: unknown };
    try {
      const r = await this.f(`${this.base}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, nonce: n, signature, ...o }), signal: AbortSignal.timeout(10_000) });
      if (r.status >= 400 && r.status < 500 && r.status !== 408) throw new HlRefused(`Hyperliquid refused it: HTTP ${r.status}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      b = (await r.json()) as typeof b;
    } catch (e) {
      if (e instanceof HlRefused) throw e;
      throw new HlUnsure(`Hyperliquid gave no clear answer: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      cache.get(this.f)?.clear();
    }
    if (b.status !== "ok") throw new HlRefused(`Hyperliquid refused it: ${typeof b.response === "string" ? b.response : "no reason given"}`);
    return ((b.response as { data?: { statuses?: unknown[] } } | undefined)?.data?.statuses ?? []) as unknown[];
  }
}

export const ownerKey = (api: Pick<HlApi, "base" | "agent">) => `hl:owner:${api.base === HL_TESTNET ? "test:" : ""}${api.agent}`;
/** The account the agent wallet trades for. Kept once known, so an expired key still finds its account to read. */
export async function ownerOf(api: HlApi, kv: Kv): Promise<string> {
  const k = ownerKey(api);
  const kept = await kv.get(k);
  if (typeof kept === "string") return kept;
  const r = await api.info<{ role?: string; data?: { user?: string } } | null>({ type: "userRole", user: api.agent });
  const owner = r?.data?.user?.toLowerCase();
  if (r?.role !== "agent" || !owner || !/^0x[0-9a-f]{40}$/.test(owner)) throw new Error("the Hyperliquid key is not an API wallet's, or it expired");
  await kv.set(k, owner);
  return owner;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
export type HlPosition = { coin: string; szi: string; entryPx?: string; unrealizedPnl?: string; liquidationPx?: string | null; marginUsed?: string; positionValue?: string; leverage?: { type?: string; value?: number } };
export type Money = { equity: number; upnl: number; at: number; mode: "standard" | "unified"; positions: HlPosition[] };

/** What the account is worth. Standard: the perps account. Unified: the USDC balance, which already holds the open P&L and
 * isolated margin (it equals Hyperliquid's own portfolio figure). Portfolio margin borrows against other coins: refused. */
export async function readMoney(api: HlApi, owner: string, fresh = false): Promise<Money> {
  const o = { fresh };
  const [abs, perp] = await Promise.all([
    api.info<string>({ type: "userAbstraction", user: owner }, { keepMs: 60_000 }),
    api.info<{ marginSummary?: { accountValue?: string }; assetPositions?: Array<{ position: HlPosition }>; time?: number }>({ type: "clearinghouseState", user: owner }, o),
  ]);
  const value = Number(perp.marginSummary?.accountValue ?? NaN);
  if (!Number.isFinite(value) || !perp.time || !Array.isArray(perp.assetPositions)) throw new Error("Hyperliquid's account answer is incomplete");
  const positions = perp.assetPositions.map((p) => p.position).filter((p) => num(p.szi) !== 0);
  const upnl = positions.reduce((t, p) => t + num(p.unrealizedPnl), 0);
  if (abs === "disabled" || abs === "default") return { equity: value, upnl, at: perp.time, mode: "standard", positions };
  if (abs !== "unifiedAccount") throw new Error(`Hyperliquid's ${String(abs)} account mode is not supported: switch the account to unified or standard`);
  const spot = await api.info<{ balances?: Array<{ coin?: string; total?: string }> }>({ type: "spotClearinghouseState", user: owner }, o);
  if (!Array.isArray(spot.balances)) throw new Error("Hyperliquid's balance answer is incomplete");
  return { equity: num(spot.balances.find((b) => b.coin === "USDC")?.total), upnl, at: perp.time, mode: "unified", positions };
}

export type HlFill = { coin: string; px: string; sz: string; side: "A" | "B"; time: number; closedPnl?: string; fee?: string; feeToken?: string; oid: number; tid: number; dir?: string; startPosition?: string };
export const isSpot = (coin: string) => coin.includes("/") || coin.startsWith("@");

/** Every fill since a time, oldest first (Hyperliquid gives 2,000 an answer and keeps the latest 10,000). */
export async function fillsSince(api: HlApi, owner: string, since: number, fresh = false): Promise<HlFill[]> {
  const out = new Map<number, HlFill>();
  let from = Math.floor(since);
  for (let i = 0; i < 6; i++) {
    const got = await api.info<HlFill[]>({ type: "userFillsByTime", user: owner, startTime: from }, { fresh });
    for (const f of got) out.set(f.tid, f);
    if (got.length < 2000) break;
    from = Math.max(...got.map((f) => f.time));
  }
  return [...out.values()].sort((a, b) => a.time - b.time);
}
