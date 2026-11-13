// fetch with a timeout and one retry on 429/5xx/network error (hypertrade's hl-client rule).

export type Fetch = typeof fetch;

const TIMEOUT_MS = 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function getJson<T>(url: string, init: RequestInit = {}, fetchFn: Fetch = fetch, attempt = 0): Promise<T> {
  let r: Response;
  try {
    r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    if (attempt === 0) {
      await sleep(500);
      return getJson<T>(url, init, fetchFn, 1);
    }
    throw new Error(`${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!r.ok) {
    if ((r.status === 429 || r.status >= 500) && attempt === 0) {
      await sleep(800);
      return getJson<T>(url, init, fetchFn, 1);
    }
    throw new Error(`${new URL(url).host} ${r.status}`);
  }
  return (await r.json()) as T;
}

export const postJson = <T>(url: string, body: unknown, fetchFn: Fetch = fetch) =>
  getJson<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, fetchFn);

/** Run tasks with at most `n` in flight. */
export async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const j = i++;
        out[j] = await fn(items[j]!);
      }
    }),
  );
  return out;
}

/** Settle a promise into {ok, value} | {ok: false, error} so one venue failing never fails the scan. */
export async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
