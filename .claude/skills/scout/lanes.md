# Lanes

One scout each. Paths move: if one is gone, find where the code went and say so.

## execution

Everything between "an idea exists" and "money is at risk": `src/engine`, `src/orders`, `src/exec`, `src/core/{propr,risk}.ts`,
`src/guard`, `src/desk/{broker*,risk,chase,cancel,breakeven,inbox-run,position-alerts}.ts`, `src/journal/propr-sync.ts`.
Trace one order end to end (entry, stop, partial fill, restart mid-send, trailing, exit). Look for: orders sent twice or
lost, a position with no stop, orders that outlive their idea, unknown outcomes after a timeout, races between loops, wrong
units or sizing, stale balances and marks, daily-loss and drawdown maths against the firm's rules, kill switch coverage,
local state against the venue's, dry and live behaving differently, fail-open paths, fees and slippage, the same risk on
several accounts at once.

## harness

How the models are used and contained: `src/desk/{decider,loop,main,prompt,tools,conjecture*,inbox*,wakes,timing,verdicts,confidence}.ts`,
`src/agent`, `src/llm-guard.ts`, `src/numbers-check.ts`, `src/provenance.ts`, `src/goals/chat.ts`, `src/verdicts`,
`src/watch/{queue,wake}.ts`, `prompts/`, `docs/{decider,conjecture,setups-mcp,routine}.md`. Judge: the context the model gets,
tool design, output validation, prompt injection from news and web text into decisions, tools or commits, what each key can
really start, cost caps, what happens when the model or the routine fails, whether graded outcomes reach later decisions,
whether a decision can be replayed (model, prompt, inputs, output), offline evals of prompts, how the owner approves. Say
what stops it being trusted on its own.

## edge

Does it have a tested reason to make money, and is the testing honest: `src/{signals,setups,features,stats,regime,replay*,flow-events,flow-ledger,gates}.ts`,
`src/replay-summary.json`, `src/backtest`, `src/branches/sim.ts`, `src/eval`, `src/desk/{grade*,edge,quality,conjecture*}.ts`,
`backtest/`, `docs/{eval,eval-program,conjecture}.md`, `docs/perps-framework`. Tabulate per setup: n, clusters, net R with its
interval, costs, in or out of sample. Look for: look-ahead, survivorship, same-bar fills, missing costs, multiple testing,
overlapping samples, statistics errors, setups that trade on no or negative evidence, grading that differs from how trades
really exit, results nobody reads, no baseline. Say which setups the evidence supports, which it argues against, and which
one experiment would change the owner's mind most per unit of effort.

## data

Data in, state, and staying up: `src/sources`, `src/watch`, `src/server`, `src/history`, `src/onchain`, `src/chain`, `src/stops`,
`src/tape`, `src/macro.ts`, `src/http.ts`, `src/scan*.ts`, `src/schedule*.ts`, `src/journal/{sqlite-kv,store}.ts`, `api/`,
`ample.toml`, `deploy/`, `vercel.json`, `.github/workflows`. Look for: stale data read as fresh, a venue failing silently,
unit and clock mistakes, bad ticks, retries and rate limits, websocket gaps, leases and split brain, backup and restore,
unbounded growth, hung loops, single points of failure, whether anyone is told when it is down, what happens to open
positions then, and whether what is live is what is on main (compare workflow states and deploy runs through `gh api`).

## security

Three parts. Security: sign-in, sessions, CSRF and CORS, brute force, key scopes and escalation, SSRF, XSS from news or
model text, exposed secrets or personal data, workflow permissions, public endpoints and public branches. Code health: dead
and duplicated code, oversized files, docs that contradict the code, untested critical paths, whether tests run on every PR.
Product: can a trader see exposure, P&L, pending approvals and health and halt things fast on a phone (run the page locally at
375 px and measure). Local probes only.

## history

The PRs and commits. Page `gh api` by hand; the local clone may be shallow. Read every title and the bodies of those that
change trading, execution, safety or data. Report: phases with PR ranges; what was reversed, redone or fixed repeatedly
and why; fixes for live incidents; promises in PR bodies that never landed, checked on HEAD; open and closed-unmerged PRs
worth reviving or closing; whether changes were tested and reviewed before merge and reach production; strategy changes
made with and without evidence; the recurring class of bug that one test, invariant or process would stop.

## landscape

What exists outside, as of today: search, since training data is old. LLM trading agents and arenas, execution and backtest
engines, exchange MCP servers, prop-firm and perp trader tools. Open primary sources instead of trusting snippets. Never put
the repo's or owner's name, account details or strategy text in a query. Deliver: a feature matrix against five or six close
comparators; what published results say about agents' trading; four to six ideas worth taking, each with a URL, why it
fits, where it plugs in and its size; what not to copy; what could not be verified.
