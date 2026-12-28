// bun run eval <command> [--flags]   (docs/eval.md; the agent loop is in docs/eval-program.md)
//   backfill                                       full history for BTC, ETH, HYPE into the store (from 2018)
//   refresh                                        what the scan's schedule runs: new days only, then the stored view
//   snapshot  --out f.json                         panels from the store, frozen to a file
//   search    [--data f.json] [--assets BTC,ETH,HYPE] [--families trend,...] [--max 600] [--budget 60] [--seed 1]
//             [--dir .eval/run]                    built-in mutator; writes results.tsv and best.json, prints search
//                                                  scores only (the holdout is read once, by finalize)
//   try       --spec '{...}' | --spec-file f.json [--data f.json] [--dir .eval/run] [--description "..."]
//             one experiment (an agent's proposal): scores it, keeps it in best.json if it beats the family's best,
//             appends a row to results.tsv either way, prints the row
//   finalize  [--data f.json] [--dir .eval/run]    holdout + deflated Sharpe for best.json
//   paths     [--data f.json] [--asset BTC] [--horizon 60] [--n 5000] [--levels price,price] [--races low:high]
//   calibrate [--data f.json] [--asset BTC] [--horizon 30]
//   report    [--data f.json] [--dir .eval/run] [--out .eval/report.html] [--horizon 60] [--levels COIN=price,price;COIN=...]
// Without --data, panels load from the store (KV_REST_API_URL / KV_REST_API_TOKEN for the desk's Upstash, else the local
// JSON file). Output dirs are git-ignored.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Journal, kvFromEnv } from "../journal/store.ts";
import { EVAL_ASSETS, type EvalPanel } from "./core/panel.ts";
import { calibrate, simulatePaths } from "./core/paths.ts";
import { renderReport } from "./core/report.ts";
import { avg as avgMetric, contextOf, finalize, runSearch, scoreSpec, TSV_HEADER, tsvRow, type Experiment, type Scored, type SearchResult } from "./core/search.ts";
import { FAMILIES, type Family, type StrategySpec } from "./core/strategies.ts";
import { refreshEval } from "./refresh.ts";
import { loadPanels } from "./service.ts";
import { panelsFromSnapshot, snapshotOf } from "./snapshot.ts";
import { levelsFor } from "./levels.ts";
import { EvalStore } from "./store.ts";

const env = process.env as Record<string, string | undefined>;
const kv = () => new Journal(kvFromEnv(env)).kv;

function parse(argv: string[]): { cmd: string; f: Record<string, string> } {
  const [cmd = "help", ...rest] = argv;
  const f: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) continue;
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) f[a.slice(2)] = "true";
    else {
      f[a.slice(2)] = next;
      i++;
    }
  }
  return { cmd, f };
}

const list = (s: string | undefined, d: readonly string[]) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : [...d]);
const nums = (s: string | undefined) => (s ? s.split(",").map(Number).filter(Number.isFinite) : undefined);

async function panelsOf(f: Record<string, string>): Promise<EvalPanel[]> {
  const assets = list(f.assets ?? f.asset, EVAL_ASSETS).map((a) => a.toUpperCase());
  if (f.data) return panelsFromSnapshot(JSON.parse(readFileSync(f.data, "utf8")), assets);
  const { panels, notes } = await loadPanels(new EvalStore(kv()), assets);
  for (const w of notes) console.error(`[eval] ${w}`);
  return panels;
}

function ensureDir(d: string) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

type BestFile = { assets: string[]; best: Partial<Record<Family, Scored>>; trials: number };

function readBest(dir: string): BestFile | null {
  const p = join(dir, "best.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as BestFile) : null;
}

function appendTsv(dir: string, rows: Experiment[]) {
  const p = join(dir, "results.tsv");
  if (!existsSync(p)) writeFileSync(p, `${TSV_HEADER}\n`);
  appendFileSync(p, rows.map((r) => `${tsvRow(r)}\n`).join(""));
}

async function main() {
  const { cmd, f } = parse(process.argv.slice(2));
  const dir = f.dir ?? ".eval/run";
  switch (cmd) {
    case "backfill":
    case "refresh": {
      const r = await refreshEval({ env, kv: kv(), full: cmd === "backfill", assets: f.assets ? list(f.assets, EVAL_ASSETS) : undefined });
      for (const n of r.notes) console.error(`[eval] ${n}`);
      console.log(JSON.stringify({ status: r.status, days: r.days }));
      return;
    }
    case "snapshot": {
      const panels = await panelsOf(f);
      const out = f.out ?? ".eval/snapshot.json";
      ensureDir(dirname(out));
      writeFileSync(out, JSON.stringify(snapshotOf(panels)));
      console.log(JSON.stringify({ out, assets: panels.map((p) => ({ asset: p.asset, days: p.t.length, iv: p.ivSource, sth: p.sthSource })) }));
      return;
    }
    case "search": {
      const panels = await panelsOf(f);
      const ctxs = panels.map((p) => contextOf(p));
      ensureDir(dir);
      const prior = readBest(dir);
      const families = list(f.families, FAMILIES) as Family[];
      const start: Partial<Record<Family, StrategySpec>> = {};
      for (const fam of families) if (prior?.best[fam]) start[fam] = prior.best[fam]!.spec;
      const res = runSearch(ctxs, {
        families,
        seed: Number(f.seed ?? 1),
        maxExperiments: Number(f.max ?? 600),
        budgetMs: f.budget ? Number(f.budget) * 1000 : undefined,
        start,
        firstN: prior?.trials ?? 0,
      });
      appendTsv(dir, res.log);
      const merged = { ...(prior?.best ?? {}) };
      for (const [fam, s] of Object.entries(res.best) as Array<[Family, Scored]>) if (!merged[fam] || s.score > merged[fam]!.score) merged[fam] = s;
      const best: BestFile = { assets: panels.map((p) => p.asset), best: merged, trials: (prior?.trials ?? 0) + res.trials };
      writeFileSync(join(dir, "best.json"), JSON.stringify(best, null, 1));
      for (const s of Object.values(merged)) if (s) console.log(`${s.score.toFixed(3)}\t${s.key}`);
      return;
    }
    case "try": {
      const spec = JSON.parse(f.spec ?? readFileSync(f["spec-file"]!, "utf8")) as StrategySpec;
      if (!(FAMILIES as readonly string[]).includes(spec.family)) throw new Error(`unknown family ${spec.family}`);
      const panels = await panelsOf(f);
      const ctxs = panels.map((p) => contextOf(p));
      ensureDir(dir);
      const prior = readBest(dir) ?? { assets: panels.map((p) => p.asset), best: {}, trials: 0 };
      const cur = prior.best[spec.family] ?? null;
      const s = scoreSpec(spec, ctxs);
      const status = cur === null ? "baseline" : s.score > cur.score ? "keep" : "discard";
      if (status !== "discard") prior.best[spec.family] = s;
      const row0 = prior.trials;
      prior.trials++;
      writeFileSync(join(dir, "best.json"), JSON.stringify(prior, null, 1));
      const avg = (k: "sharpe" | "maxDD" | "cvar95" | "ivCarry") => avgMetric(s, k);
      const row: Experiment = { n: row0, family: spec.family, key: s.key, score: s.score, sharpe: avg("sharpe"), maxDD: avg("maxDD"), cvar95: avg("cvar95"), ivCarry: avg("ivCarry"), status, description: f.description ?? "agent proposal" };
      appendTsv(dir, [row]);
      console.log(TSV_HEADER);
      console.log(tsvRow(row));
      console.log(`best ${spec.family}: ${prior.best[spec.family]!.score.toFixed(4)}`);
      return;
    }
    case "finalize": {
      const panels = await panelsOf(f);
      const ctxs = panels.map((p) => contextOf(p));
      const prior = readBest(dir);
      if (!prior) throw new Error(`no ${join(dir, "best.json")}`);
      const res: SearchResult = { best: prior.best, log: [], trials: prior.trials };
      const fin = finalize(res, ctxs);
      writeFileSync(join(dir, "finalists.json"), JSON.stringify(fin, null, 1));
      console.log(JSON.stringify(fin.map((x) => ({ key: x.key, search: x.searchScore, holdout: x.holdoutScore, now: x.now, perAsset: Object.fromEntries(Object.entries(x.holdout).map(([a, h]) => [a, { sharpe: h.sharpe, maxDD: h.maxDD, cagr: h.cagr, exposure: h.exposure, dsr: h.deflatedSharpe }])) })), null, 1));
      return;
    }
    case "paths": {
      const [panel] = await panelsOf({ ...f, assets: f.asset ?? "BTC" });
      const races = f.races?.split(",").map((r) => r.split(":").map(Number) as [number, number]);
      const r = simulatePaths(panel!, { horizon: Number(f.horizon ?? 60), n: Number(f.n ?? 5000), levels: nums(f.levels) ?? levelsFor(panel!).map((l) => l.level), races, keepPaths: 0 });
      console.log(JSON.stringify({ ...r, bands: r.bands.filter((b) => b.day % 5 === 0 || b.day === r.horizon), paths: undefined }, null, 1));
      return;
    }
    case "calibrate": {
      const panels = await panelsOf({ ...f, assets: f.asset ?? f.assets ?? "BTC,ETH,HYPE" });
      for (const p of panels) console.log(JSON.stringify(calibrate(p, { horizon: Number(f.horizon ?? 30) })));
      return;
    }
    case "report": {
      const panels = await panelsOf(f);
      const lv: Record<string, number[]> = {};
      for (const part of (f.levels ?? "").split(";").filter(Boolean)) {
        const [a, xs] = part.split("=");
        lv[a!.toUpperCase()] = nums(xs) ?? [];
      }
      const horizon = Number(f.horizon ?? 60);
      const paths = panels.map((p) => simulatePaths(p, { horizon, levels: lv[p.asset] ?? levelsFor(p).map((l) => l.level), keepPaths: 12 }));
      const calibration = f.calibrate === "false" ? undefined : panels.map((p) => calibrate(p, { horizon: 30 }));
      const fin = existsSync(join(dir, "finalists.json")) ? JSON.parse(readFileSync(join(dir, "finalists.json"), "utf8")) : undefined;
      const out = f.out ?? ".eval/report.html";
      ensureDir(dirname(out));
      const notes = panels.map((p) => `${p.asset}: implied vol from ${p.ivSource === "realized" ? "realized vol × the BTC variance premium (no options market)" : p.ivSource === "mixed" ? "DVOL, realized-vol stand-in before DVOL existed" : "DVOL"}; STH cost basis from ${p.sthSource === "proxy" ? "the 155-day mean stand-in" : p.sthSource === "mixed" ? "stored values, 155-day stand-in elsewhere" : "stored values"}.`);
      writeFileSync(out, renderReport({ generated: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC", paths, calibration, finalists: fin, trials: readBest(dir)?.trials, notes }));
      console.log(out);
      return;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n"));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
