# Tradespace

## Living software rules

- No price, level, date, account or market view in code, a prompt or a file a job reads. Fetch it, or take it as an input and validate it.
- What the owner says in chat is an input for that day. Save it as a dated record.
- One home per fact, with source, date and end date. Change the home and retire every copy in the same PR.
- Never overwrite the owner's words. Put suggestions beside them, labelled, and wait for a yes.
- A refresh with no news changes nothing.
- Retired files say so on line 1, and no job reads them.
- Before a PR, move the clock forward a year and list what breaks.

## Deploys

- Deploy with the Ample tools, directly (docs/server.md, "Ample runbook"). No GitHub Actions deploy, no deploy tokens.
- Deploy only when the owner asks. A merge deploys nothing.
