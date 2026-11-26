// Pure helpers for the server scheduler (src/scheduler.ts): parse the run times and find the next one.
// Times are UTC wall-clock "HH:MM", the same eight slots as the desk server's Vercel schedule: every 2 hours overnight
// (01:05, 03:05, 05:05, 07:05), then every 4 hours by day (09:05, 13:05, 17:05, 21:05).

export const DEFAULT_SCAN_TIMES = "01:05,03:05,05:05,07:05,09:05,13:05,17:05,21:05";
export const DEFAULT_SCAN_ARGS = "--notify --execute --publish --routine";

/** Minutes after UTC midnight, sorted and de-duplicated. Throws on anything that isn't HH:MM. */
export function parseTimes(spec: string): number[] {
  const out = new Set<number>();
  for (const raw of spec.split(",")) {
    const s = raw.trim();
    if (!s) continue;
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    const h = m ? Number(m[1]) : NaN;
    const min = m ? Number(m[2]) : NaN;
    if (!m || h > 23 || min > 59) throw new Error(`SCAN_TIMES: "${s}" is not HH:MM (UTC)`);
    out.add(h * 60 + min);
  }
  if (!out.size) throw new Error("SCAN_TIMES is empty");
  return [...out].sort((a, b) => a - b);
}

/** The first slot strictly after `now` (ms), as a timestamp. */
export function nextRun(now: number, times: number[]): number {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const day of [0, 1]) {
    for (const t of times) {
      const at = midnight + day * 86_400_000 + t * 60_000;
      if (at > now) return at;
    }
  }
  return midnight + 86_400_000 + (times[0] ?? 0) * 60_000;
}

/** "--notify --execute --publish --routine" → argv. Whitespace-separated; no quoting needed for these flags. */
export function parseArgs(spec: string): string[] {
  return spec.split(/\s+/).filter(Boolean);
}

/** Timestamped report files to delete so that only the newest `keep` remain (latest.json is never touched). */
export function filesToPrune(names: string[], keep: number): string[] {
  const stamped = names.filter((n) => n.endsWith(".json") && n !== "latest.json").sort();
  return stamped.slice(0, Math.max(0, stamped.length - keep));
}
