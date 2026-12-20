// The scan's last runs, as it wrote them: the Today tab (/api/today) and the research desk read them the same way.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { feedRow } from "../feed.ts";
import type { Report } from "../types.ts";
import type { Kv } from "./store.ts";

export type FeedRow = ReturnType<typeof feedRow>;

export async function readRuns(kv: Kv, n = 8): Promise<{ runs: FeedRow[]; source: string }> {
  const runs = (await kv.list("feed:runs", n)) as FeedRow[];
  if (runs.length || kv.kind !== "file") return { runs, source: kv.kind === "redis" || kv.kind === "sqlite" ? "feed" : kv.kind };
  // Local runs with no feed: the last scan on this machine (bun run scan writes out/latest.json).
  const p = join(process.cwd(), "out/latest.json");
  if (!existsSync(p)) return { runs: [], source: "none" };
  return { runs: [feedRow(JSON.parse(readFileSync(p, "utf8")) as Report, "local scan")], source: "local scan" };
}
