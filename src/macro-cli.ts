#!/usr/bin/env bun
// The macro block by hand: `bun run macro` prints it as text, `bun run macro --json` as compact JSON.
import { getMacro } from "./macro.ts";

const report = await getMacro(fetch, new Date(), true);
console.log(process.argv.includes("--json") ? JSON.stringify(report) : report.lines.join("\n"));
