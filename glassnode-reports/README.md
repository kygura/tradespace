Retired December 29, 2026. No job reads this folder. The Glassnode read now comes from one page in Notion (docs/setups.md).

# Glassnode weekly reports

One file per Glassnode "Week On-chain" report, named `YYYY-wWW.md` (`2026-w49.md`), written by the "Glassnode tape watch" routine as a merged PR. The desk reads the newest one into every wake's snapshot under the HTF and LTF documents, and a new file asks for an early HTF rewrite (`src/desk/reports.ts`). The "tradespace routine" reads the newest file from its checkout when it rewrites HTF.

Format: front matter (`source`, `week`, `title`, `url`, `messageId`, `emailAt`, `dataAsOf`, `addedAt`, `read`, `stance`), a `## Levels` table (Label, Price, High, Kind), a `## Flows` table (Label, Value) and a `## Summary`. Anything under `## Notes` is for people and is not parsed. Every number must come from the report; code checks the url host, the dates and each level (`checkSource` in `src/desk/frames.ts`), and a file that fails is skipped with its error in the snapshot.

- `read`: full, condensed or teaser (how much of the report was actually read).
- `stance`: bullish, neutral or bearish, as the report frames it.
- Kind: support, resistance, cost basis, liquidity, range or invalidation. High is only for a zone.
- `addedAt`: when the file was written; the desk compares it with the HTF document's time to decide on the early rewrite.
