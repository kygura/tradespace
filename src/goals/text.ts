// A goal check in a few words, for revisions, desk events and the chat's view of the tree. Pure.
import { checkText } from "../thesis/recheck.ts";
import { isLiveCheck, liveCheckWords } from "./plan.ts";
import type { GoalCheck } from "./contract.ts";

export function thesisCheckText(c: GoalCheck): string {
  if (c.kind === "gate_open") return `macro gate open ${c.op} ${c.count}/7`;
  if (c.kind === "gate_condition") return `macro gate ${c.key} ${c.state}`;
  if (c.kind === "gate_phase") return `macro gate phase ${c.phase}`;
  if (isLiveCheck(c)) return liveCheckWords(c);
  return checkText(c);
}
