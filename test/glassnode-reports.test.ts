// Glassnode weekly reports kept as files (glassnode-reports/, src/desk/reports.ts): the backfilled file parses, bad
// files are skipped with their error, the newest wins, GitHub is asked at most once per window, and a new file asks
// for an early HTF rewrite until HTF is rewritten.
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestReport, newerSource, parseReport, readReportDir, reportEarlyKey, reportFileName, reportView, REPORTS_DIR } from "../src/desk/reports.ts";
import { sourcesText } from "../src/desk/frames.ts";

const NOW = Date.UTC(2026, 11, 8, 23);
const W49 = () => readFile(join(REPORTS_DIR, "2026-w49.md"), "utf8");

describe("report files", () => {
  test("the backfilled Week 49 file parses with its provenance, levels and flows", async () => {
    const d = parseReport(await W49(), NOW);
    expect(d).toMatchObject({ week: "Week 49, 2026", read: "condensed", stance: "neutral", messageId: "1a2569a5f67fccac", dataAsOf: "2026-12-08T09:00:00.000Z", at: "2026-12-08T22:20:00.000Z", by: "repo" });
    expect(d.levels.find((l) => l.kind === "liquidity")).toEqual({ label: "sweep zone under the low", price: 37900, hi: 40400, kind: "liquidity" });
    expect(d.flows.map((f) => f.label)).toContain("exchange inflows, three days");
    expect(sourcesText([reportView({ name: "2026-w49.md", doc: d }, NOW)])).toContain("Realized Price, now overhead 51,700 (resistance)");
  });

  test("file names come from the week", () => {
    expect(reportFileName("Week 49, 2026")).toBe("2026-w49.md");
    expect(reportFileName("Week 3 2027")).toBe("2027-w03.md");
    expect(reportFileName("last week")).toBeNull();
  });

  test("a bad file is skipped with its error; the newest data comes first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gn-"));
    const w49 = await W49();
    await writeFile(join(dir, "2026-w49.md"), w49);
    await writeFile(join(dir, "2026-w48.md"), w49.replace("Week 49", "Week 48").replace("2026-12-08T09:00:00Z", "2026-12-01T11:00:00Z"));
    await writeFile(join(dir, "2026-w50.md"), w49.replace("https://research.glassnode.com", "https://glassnode.example.com"));
    await writeFile(join(dir, "notes.md"), "ignored");
    const r = await readReportDir(dir, NOW);
    expect(r.map((x) => x.name)).toEqual(["2026-w49.md", "2026-w48.md", "2026-w50.md"]);
    expect(r[2]!.doc).toBeNull();
    expect(r[2]!.error).toContain("url must be");
  });
});

describe("the desk's read", () => {
  test("GitHub is asked at most once per window and its newer file wins over the local copy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gn-"));
    await writeFile(join(dir, "2026-w49.md"), await W49());
    const w50 = (await W49()).replace("Week 49", "Week 50").replace("2026-12-08T09:00:00Z", "2026-12-15T09:00:00Z").replace("2026-12-08T17:01:26Z", "2026-12-15T17:00:00Z").replace("2026-12-08T22:20:00Z", "2026-12-15T18:00:00Z");
    let calls = 0;
    const f = async (url: string) => {
      calls++;
      if (url.includes("api.github.com")) return { ok: true, status: 200, json: async () => [{ name: "2026-w49.md", download_url: "x/49" }, { name: "2026-w50.md", download_url: "x/50" }, { name: "README.md", download_url: "x/r" }], text: async () => "" };
      return { ok: true, status: 200, json: async () => null, text: async () => (url.endsWith("50") ? w50 : "") };
    };
    const later = Date.UTC(2026, 11, 15, 19);
    const cache = { latest: null, checkedAt: 0 };
    const a = await latestReport({}, dir, later, cache, f);
    expect(a!.doc!.week).toBe("Week 50, 2026");
    expect(calls).toBe(2);
    await latestReport({}, dir, later + 60 * 60_000, cache, f);
    expect(calls).toBe(2);
    await latestReport({}, dir, later + 4 * 60 * 60_000, cache, f);
    expect(calls).toBe(4);
    expect((await latestReport({ GLASSNODE_REPORTS_REPO: "off" }, dir, later, { latest: null, checkedAt: 0 }, f))!.doc!.week).toBe("Week 49, 2026");
  });

  test("a failed GitHub read keeps the local copy and records the error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gn-"));
    await writeFile(join(dir, "2026-w49.md"), await W49());
    const cache: { latest: null; checkedAt: number; error?: string } = { latest: null, checkedAt: 0 };
    const r = await latestReport({}, dir, NOW, cache, async () => ({ ok: false, status: 403, json: async () => null, text: async () => "" }));
    expect(r!.doc!.week).toBe("Week 49, 2026");
    expect(cache.error).toContain("403");
  });

  test("a new file asks for an early HTF rewrite until HTF is written after it; the newer data wins", async () => {
    const v = reportView({ name: "2026-w49.md", doc: parseReport(await W49(), NOW) }, NOW);
    expect(reportEarlyKey(v, "2026-12-08T22:00:00.000Z")).toEqual({ key: "thesis:htf:early:glassnode:2026-12-08T09:00:00.000Z", reason: "HTF (1d / 4h) thesis: early rewrite asked (new glassnode report, Week 49, 2026)" });
    expect(reportEarlyKey(v, "2026-12-08T22:30:00.000Z")).toBeNull();
    expect(reportEarlyKey(v, null)).not.toBeNull();
    const older = { ...v, doc: { ...v.doc!, dataAsOf: "2026-12-01T11:00:00.000Z", week: "Week 48, 2026" } };
    expect(newerSource(older, v).doc!.week).toBe("Week 49, 2026");
    expect(newerSource(v, reportView(null, NOW)).doc!.week).toBe("Week 49, 2026");
  });
});
