# Conjectures: trades the model starts

The model may start a trade when data backs it, never on its own conviction. It names the parts; code reads every value,
stamps the source and date, and refuses the whole thing when any part is missing, stale or not checkable.

A conjecture is a setup in the setups inbox, tied to a thesis in the ledger, with its confirmation written as ledger
checks. It has no store of its own. Code: `src/desk/conjecture.ts` (schema and rules, pure), `conjecture-store.ts`
(submit), `conjecture-quote.ts` (narratives), `conjecture-run.ts` (the desk's pass).

## The four parts

| Part | Who fills it | What code requires |
| --- | --- | --- |
| Priced in | code | a crowded side on a trapped-side map under 2h old, with sources, opposite the trade |
| Not priced in | model names one | a catalogue figure that is true now, fresh and speaks for the trade's side; a calendar event before expiry; or a sentence found word for word on a known publisher's page dated within 7 days |
| Confirmation | model names a level and a flow | one price check at a listed level on the trade's side; one flow check (OI falling with price going the trade's way, funding sign, or the crowd liquidated) |
| Kill | model names a level | a listed level on the losing side, at least 1 ATR of the trade's chart away and inside the stop cap. It is the stop |

Plus the **zone**: an on-chain level (`chain:...`). On-chain data picks the zone, levels and flow pick the moment.

There is no field for a probability, a confidence, a size or a typed price. An unknown field is refused.

| Chart | Order | Farthest from price | Widest stop | Rests for |
| --- | --- | --- | --- | --- |
| 4h | waits for the confirmation, then a limit at the level that confirmed; needs a target | | 8% | 3 days, up to 7 |
| 1d | limit rests at the zone at once (one kind of short waits, below) | 10% | 8% | 7 days, up to 14 |
| 1w | limit rests at the zone at once | 20% | 25% | 14 days, up to 30 |

## Which side each fact speaks for

These are assumptions, set in code, to be checked by the owner. A fact that speaks for neither side, or the other one, is
refused.

| Fact | Long | Short |
| --- | --- | --- |
| `realized_loss_7d_pct`, losses over the realized cap | 1% or more | |
| `lth_supply_5d_pct`, long-term holder supply | up 0.05% | down 0.05% |
| `exchange_net_3d` | 10K BTC (60K ETH) out | the same in |
| `mark_vs_realized_pct` | at or under realized price (+0.5%) | |
| `mark_vs_sth_pct` | | under what recent buyers paid (-0.5%) |
| `etf_flow_7d`, last 5 trading days | inflow | outflow |

`mark_vs_sth_pct` stays on for as long as price is under recent buyers' cost: 69% of the hours last summer. So it cannot
carry a short alone (the owner, 23 Dec 2026). Code looks for a second reason itself and stamps it (`readSecond`):

- **The top of the range.** The order sits within 1 daily ATR of the 12-week high, or above it, and no daily close has
  broken that high. "You should be short at the top of the range until proven otherwise": a daily close above it is the
  proof, and it stands until a daily close back under. A daily or weekly short may rest here ahead of its confirmation.
- **Another catalogue fact leaning short.** "Other than that, it needs good timing": this short waits for its level and flow
  to confirm on every chart, then rests at the level that confirmed.

When the second reason goes, a resting order is cancelled; on an open trade the owner gets a ping. The range top is a
reason, never a trade: the crowd, the zone, the confirmation and the kill are still required. The 1 ATR and the daily close
are choices made here, not the owner's words.

## After it is accepted

- **Size** comes from each account's limits and the stop. With no target there is no R:R, so the size is the policy risk.
- **Mode** is the account's: `dry` follows it on paper, `approve` asks, `auto` sends, and only with `TRADING_ENABLED`.
  An approval waits 4 hours, as for any order; one that lapses ends the conjecture.
- **Resting:** kept, moved or cancelled every poll. It moves only to where the on-chain level went (0.5% or more), with the
  same stop and never more coins. It is cancelled when the crowd flips to the trade's side, the fact stops being true or
  goes stale, the thesis breaks, price runs too far, or it expires. A cancel that fails leaves the order and its stop alone
  and tries again.
- **Open, no target:** the stop follows daily or weekly swings formed after the entry, tighter only. The owner gets one ping
  when the crowd flips to the trade's side, when price reaches a likely end of the move, when the fact or thesis goes, and when the confirmation
  arrives. Nothing sells for the owner except the stop.
- **Open, with a target:** stop and target rest at the exchange.
- **The model** can ask to cancel, reduce by half, or close. It cannot move a stop away or add. On an account not set to
  `auto` the request, or a trailed stop, reaches the owner as a ping to do by hand.
- One conjecture per coin. The owner's own setups are never replaced or edited by one.

## Tools

`conjecture_catalog` (what can be cited, and what is missing), `conjecture_submit`, `conjecture_request`; REST in
README.md. `CONJECTURE_SOURCES` adds publisher hosts for narratives (comma separated).

## Tested on

`backtest/conjecture-summer/README.md`: the past summer, point in time, with where hindsight leaks.
