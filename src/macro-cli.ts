#!/usr/bin/env bun
// The macro block by hand: `bun run macro` prints it as text, `bun run macro --json` as compact JSON, and
// `bun run macro --gate` the macro gate condition by condition with its weekly reads (docs/five-year-plan.md, section 4).
import { gateLines, getMacro } from "./macro.ts";

const report = await getMacro(fetch, new Date(), true);
const args = process.argv;
console.log(args.includes("--json") ? JSON.stringify(report) : (args.includes("--gate") ? gateLines(report.gate) : report.lines).join("\n"));
