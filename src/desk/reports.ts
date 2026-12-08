// Glassnode weekly reports kept as files in the repo (glassnode-reports/YYYY-wWW.md, see its README). The "Glassnode
// tape watch" routine commits one per week as a merged PR, so the reports need no key and no store: the "tradespace
// routine" reads them from its checkout, and the desk reads the newest one into every wake's snapshot.
//
// The desk on Ample is deployed by hand, so a report merged after its last deploy is not on its disk. It reads its own
// copy first and, at most once per GLASSNODE_REPORTS_EVERY (a timeframe, default 4h, the HTF cadence), the folder on
// GitHub's main branch (public repo, two unauthenticated requests). GLASSNODE_REPORTS_REPO=off turns that off.
//
// Each file is checked by the same rules as the PUT /api/v1/frames/glassnode block (checkSource): a file that fails is
// skipped and its error is kept for the snapshot, never guessed around.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkSource, type SourceDoc, type SourceView, SOURCE_STALE_MIN } from "./frames.ts";
import { parseTimeframe } from "../timeframe.ts";

type Env = Record<string, string | undefined>;

export const REPORTS_DIR = "glassnode-reports";
export const REPORTS_REPO_DEFAULT = "kygura/tradespace";
export const REPORTS_EVERY_DEFAULT = "4h";
/** Report files are named for their week: 2026-w49.md. */
export const REPORT_FILE = /^\d{4}-w\d{2}\.md$/;

export interface ReportFile {
  name: string;
  doc: SourceDoc | null;
  error?: string;
}

/** The file name for a report's week ("Week 49, 2026" -> "2026-w49.md"), or null when the week doesn't say both. */
export function reportFileName(week: string): string | null {
  const w = /week\s*(\d{1,2})\D+(\d{4})/i.exec(week);
  return w ? `${w[2]}-w${w[1]!.padStart(2, "0")}.md` : null;
}

function table(md: string, heading: string): string[][] {
  const at = md.search(new RegExp(`^##\\s+${heading}\\b`, "im"));
  if (at < 0) return [];
  const rest = md.slice(at).split("\n").slice(1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end))
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|?$/.test(l))
    .slice(1)
    .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}

function section(md: string, heading: string): string {
  const at = md.search(new RegExp(`^##\\s+${heading}\\b`, "im"));
  if (at < 0) return "";
  const rest = md.slice(at).split("\n").slice(1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join(" ").trim();
}

const num = (s: string | undefined) => (s ? Number(s.replace(/[$,\s]/g, "")) : NaN);

/** Parse one report file into a checked source block. Throws InputError (from checkSource) or Error naming the problem. */
export function parseReport(md: string, now: number): SourceDoc {
  const fm = /^---\n([\s\S]*?)\n---/.exec(md.trimStart());
  if (!fm) throw new Error("the file needs front matter between --- lines");
  const meta: Record<string, string> = {};
  for (const line of fm[1]!.split("\n")) {
    const m = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
    if (m) meta[m[1]!] = m[2]!.trim();
  }
  const levels = table(md, "Levels").map(([label, price, hi, kind]) => ({ label, price: num(price), ...(hi ? { hi: num(hi) } : {}), kind }));
  const flows = table(md, "Flows").map(([label, value]) => ({ label, value }));
  const doc = checkSource({ ...meta, levels, flows, summary: section(md, "Summary") }, "repo", now);
  const added = meta.addedAt && Number.isFinite(Date.parse(meta.addedAt)) ? new Date(Date.parse(meta.addedAt)).toISOString() : doc.emailAt;
  return { ...doc, at: added };
}

/** Every report file in a directory, newest data first; files that fail keep their error. */
export async function readReportDir(dir: string, now: number): Promise<ReportFile[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out = await Promise.all(
    names.filter((n) => REPORT_FILE.test(n)).map(async (name): Promise<ReportFile> => {
      try {
        return { name, doc: parseReport(await readFile(join(dir, name), "utf8"), now) };
      } catch (e) {
        return { name, doc: null, error: (e as Error).message };
      }
    }),
  );
  return sortReports(out);
}

function sortReports(r: ReportFile[]): ReportFile[] {
  return r.sort((a, b) => (b.doc ? Date.parse(b.doc.dataAsOf) : 0) - (a.doc ? Date.parse(a.doc.dataAsOf) : 0) || b.name.localeCompare(a.name));
}

type Fetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** The newest report file on the repo's main branch: one listing and one file. Null when there is none. */
export async function fetchLatestReport(repo: string, now: number, f: Fetch = fetch as unknown as Fetch): Promise<ReportFile | null> {
  const signal = AbortSignal.timeout(10_000);
  const r = await f(`https://api.github.com/repos/${repo}/contents/${REPORTS_DIR}?ref=main`, { signal, headers: { accept: "application/vnd.github+json" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub listing answered ${r.status}`);
  const list = ((await r.json()) as Array<{ name?: string; download_url?: string }>).filter((x) => typeof x.name === "string" && REPORT_FILE.test(x.name) && typeof x.download_url === "string");
  const newest = list.sort((a, b) => b.name!.localeCompare(a.name!))[0];
  if (!newest) return null;
  const file = await f(newest.download_url!, { signal });
  if (!file.ok) throw new Error(`GitHub file answered ${file.status}`);
  try {
    return { name: newest.name!, doc: parseReport(await file.text(), now) };
  } catch (e) {
    return { name: newest.name!, doc: null, error: (e as Error).message };
  }
}

/** What the desk keeps between polls: the newest report it found and when it last asked GitHub. */
export interface ReportCache { latest: ReportFile | null; checkedAt: number; error?: string }

/** The newest report: the local folder every poll, GitHub's main at most once per GLASSNODE_REPORTS_EVERY. */
export async function latestReport(env: Env, dir: string, now: number, cache: ReportCache, f?: Fetch): Promise<ReportFile | null> {
  const local = (await readReportDir(dir, now))[0] ?? null;
  const repo = env.GLASSNODE_REPORTS_REPO?.trim() || REPORTS_REPO_DEFAULT;
  const every = (parseTimeframe(env.GLASSNODE_REPORTS_EVERY?.trim() || "") || parseTimeframe(REPORTS_EVERY_DEFAULT)!) * 60_000;
  if (repo !== "off" && now - cache.checkedAt >= every) {
    cache.checkedAt = now;
    try {
      cache.latest = await fetchLatestReport(repo, now, f);
      delete cache.error;
    } catch (e) {
      cache.error = (e as Error).message;
    }
  }
  return sortReports([local, cache.latest].filter((x): x is ReportFile => !!x))[0] ?? null;
}

/** A report file as a source view, the shape sourcesText and the frames read take. */
export function reportView(r: ReportFile | null, now: number): SourceView {
  const doc = r?.doc ?? null;
  const ageMin = doc ? Math.max(0, Math.round((now - Date.parse(doc.dataAsOf)) / 60_000)) : null;
  return { source: "glassnode", doc, ageMin, stale: ageMin == null || ageMin > SOURCE_STALE_MIN };
}

/** Of a stored block and a report file, the one with the newer data. */
export function newerSource(a: SourceView | undefined, b: SourceView): SourceView {
  if (!a?.doc) return b;
  if (!b.doc) return a;
  return Date.parse(b.doc.dataAsOf) >= Date.parse(a.doc.dataAsOf) ? b : a;
}

/** The early HTF rewrite a report file asks for: one key per report, while the HTF document is older than the file. */
export function reportEarlyKey(r: SourceView, htfAt: string | null): { key: string; reason: string } | null {
  if (!r.doc || r.doc.by !== "repo") return null;
  if (htfAt && Date.parse(htfAt) >= Date.parse(r.doc.at)) return null;
  return { key: `thesis:htf:early:glassnode:${r.doc.dataAsOf}`, reason: `HTF (1d / 4h) thesis: early rewrite asked (new glassnode report, ${r.doc.week})` };
}
