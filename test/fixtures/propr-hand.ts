// The Propr 10K Pro as it was hand-listed in radar/desk-accounts.json (8 to 13 Dec 2026), before the desk read Propr
// accounts from the API: tests of the manual Propr path and of seeded balances use it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAccount, type RiskProfile } from "../../src/desk/rules.ts";
import type { DeskAccount } from "../../src/desk/types.ts";

const ENTRY = {
  "id": "propr-10k-pro",
  "label": "Propr 10K Pro",
  "profile": "propr-eval",
  "size": 10000,
  "enabled": true,
  "lastRead": {
    "proprName": "Explorer 1-Step Pro 10K",
    "balance": 10000,
    "equity": 10000,
    "dayStartBalance": 10000,
    "totalPnl": 0,
    "targetEquity": 11200,
    "floor": 9500,
    "dailyLossLimit": 9700,
    "openPositions": 0,
    "readAt": "2026-12-09T11:06Z",
    "source": "app.propr.xyz dashboard, read only in the owner's Chrome (0%, $0 / $1,200 to target)"
  }
};

export function handPropr(): DeskAccount {
  const file = JSON.parse(readFileSync(join(import.meta.dir, "../../radar/desk-accounts.json"), "utf8")) as { profiles?: Record<string, RiskProfile> };
  return parseAccount(structuredClone(ENTRY), file.profiles ?? {});
}
