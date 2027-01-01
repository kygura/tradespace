# The desk's look and shared parts

One set of parts, three themes, each dark and light. `web/src/ui/index.css` holds the parts, `web/src/ui/components` the
components. [calm-desk-spec.md](calm-desk-spec.md) says why the desk is quiet; this file says what to build with.

## Themes

| Theme | Where | What it is like |
| --- | --- | --- |
| HyperDash (default) | `@theme` and `:root` in `index.css` | Warm black, panels 4 px apart, column names and the menu in monospace capitals, striped levels, an orange place button. |
| trade.xyz | `themes/tradexyz.css` | Slate, or white in light. On Trade everything lies flat on the page but the ticket and the account, which are cards. Inter, numbers in IBM Plex Sans, gold for the open page, prices in the menu bar. |
| Muted | `themes/muted.css` | Grey, a low sage and clay. No lines round panels, a bar only behind the largest level on each side, up candles hollow, prices without colour. |

- The account menu switches theme and brightness. Both are saved in the browser: `tradespace.style` and `tradespace.theme`
  (Device, Dark or Light). `lib/look.ts` puts them on `<html>` as `data-theme` and `data-look`. A theme saved before the two
  were split still counts, and the old Desk opens as Muted.
- A theme is only values: every colour, and the measures that differ (gaps, corners, row heights, Trade's columns, fonts,
  capitals). Three of them are choices: `--bar-rest` (bars behind every level or only the largest), `--candles-up` (filled or
  hollow) and `--menu-prices` with `--foot-prices` (where the prices stand). No component may know which theme is on, and
  words, limits and checks are the same in all of them.
- A new theme is one file, imported in `index.css`, and its name in `lib/look.ts`, `web/index.html` and `calm.test.ts`.
- The values come from measuring both sites in December 2026. No logos, art or code were taken. HyperDash has no light side, so
  that one is ours. Where a tone was too faint to read, ours is a step stronger.

## Look

- Every colour is one token: `light-dark(light, dark)`, given in all three themes. Add a colour there, never in a component.
  Charts drawn on canvas read tokens with `paint()` from `lib/look.ts` and are drawn again when the theme or brightness changes.
- Colour means direction (green, red), a warning (amber), something to press, or a plan's entry. Nothing else is coloured.
- Green and red come in two tones: `green-text` and `red-text` to write with, `green` and `red` for candles and bars.
  `long`, `short`, `place-long` and `place-short` are for the ticket's side and its button.
- Dense, and never a card in a card. Text goes by name: `xs` for small notes, `sm` for almost everything, `base` for titles,
  `lg` and `xl` for the few big numbers, `2xl` for an account's balance. Capitals only where a theme asks for them.
- Numbers first: the figure is bright, its name is grey. Explanations sit behind the small "?".
- Words, not symbols: tabs, menu items, sides and states are written out. Icons are for closing and opening a list.
- On touch every theme has controls of 40 px and fields and rows of 44, and fields use 16 px text so the phone doesn't zoom.

## Layout

- **Frame.** A bar with Trade, Today, Research, Journal and Agents, any order waiting, and Find. Under it the account line: a
  button with the account and its mode, then balance, left today, above the floor, at risk, to target, and a link to
  Accounts. It counts every open stop as if it had filled (`lib/accountLine.ts`), so it never moves with the price. The last
  line says whether the desk answers, with the prices. Under 1,024 px the same five words are at the bottom, and the account
  button is at the top with what is left today, or since when there has been no answer.
- **Old figures** go gray and say their age. A firm not read for over an hour shows the balance it had then and nothing
  worked out from it; a position on it says when it was last seen. An error is one plain sentence, never what the server sent.
- **Addresses** are in `lib/places.ts`, with where each old one goes now. A page's address starts with its section:
  `/research/plans/theses/asset/BTC`. Trade's holds the coin, the timeframe and the dock's tab, so a copied one opens the same view.
- **Find** (Ctrl K) lists open positions, recent coins, pages and a few commands. **Keys** are in `lib/keys.ts` and "?" shows
  them. Both only open and move: neither ever writes to the server.
- **Trade** (`/trade/:coin`) is where the app opens. From 1,024 px it fits one window and each panel scrolls by itself: the
  chart, levels and order book, the ticket, and a dock with positions, saved tickets, setups and history. On a phone the chart
  comes first with the positions under it, and "Plan a long" or "Plan a short" slides the ticket up under a shorter chart.
- Under the ticket: the limit price (today’s room, the floor or liquidation, whichever comes first), the fees both ways, and,
  for an entry that crosses the price, what the live book makes of it (`lib/slippage.ts`). "Also on" writes the same plan for
  the other account from its own risk and limits. The edges beside the levels and above the dock drag, answer to the arrows,
  and go back on a double click (`trade/Edges.tsx`).
- **One price.** `lib/live.ts` holds the markets: the coins on screen stream from Hyperliquid, the rest come from its table,
  and the header, the chart's tag, the levels, the book, the ticket and the bottom line all read the same row. Figures change
  every two seconds at most and ease for 300 ms. After ten seconds without a message the table is read every five seconds and
  the bottom line says "Slow". One connection per tab, closed while it is hidden. The book and the trades are in `lib/depth.ts`.
- **Today**: the briefing and the coins beside the BTC and ETH levels, live setups, orders waiting, then what comes next
  (releases from the server's calendar and three headlines that name one of his markets, `lib/coming.ts`). On a phone an
  order waiting comes first, and the page stays under four screens. A level or a live setup pressed opens Trade with it in
  the ticket. Approve asks once more with side, size, account and loss. What the scan and the watch found is on
  Research, Ideas; account modes and the auto-trader's settings are on Agents.
- **The ticket** (`lib/ticket.ts`, one draft per coin). Its lines on the chart (`PlanLines.tsx`) are dragged by mouse, finger
  or arrow keys (10 steps, 100 with Shift); Escape puts the draft back. A click on the chart fills the price box he is in,
  and nothing without one. A ladder is its first and last price, how many and how much bigger the last one is. Up to four
  targets with a share each; the rest can be left to close by hand and counts for nothing in the gain. A stop reads as a
  price or a percent, a target as a price or a multiple of the risk. None of it sends anything but the check.
- **Every market** (`lib/markets.ts`). Hyperliquid's coins and trade.xyz's stocks, indices and commodities are one list. The
  latter go by a plain name with the ticker beside it, in the address as `xyz:SP500` or `SP500`; the journal saves the
  ticker. The picker has Yours, Crypto, Stocks and indices, and Commodities; a star keeps a market in Yours, which starts as
  the desk's list. The hours their own market is closed are shaded and the header says when it opens (`lib/hours.ts`, with
  the holidays to renew each December). Six timeframes stay in the row and five wait behind More, with the log scale and
  full screen. Funding is a view of its own beside Price.
- **Plans** (`/research/plans`, [setups.md](setups.md)). Research opens on it. One panel a coin, the one that
  needs him first: its thesis and the narratives its setups come from, then the HTF view and the LTF view of it, each with the coin's own research and a row for
  each setup under it, whatever store runs it (`lib/board.ts`). A row says its name, side and chart, what happens next and where it
  stands. One held back by the coin's trade names the plan it waits for. After the coins: the whole market, coins with a
  narrative or thesis and nothing set up, ended setups, theme theses and the checker's score.
- **A plan** (a setup with several steps; `GoalPlan.tsx`, [plans.md](plans.md)). The top says how the trade is doing in percent since the
  entry, what waits for a yes and what happens next, beside its candles (`charts/PlanChart.tsx`): the entry, the stop, the next
  step, what ends it, and a number where each step was done. Those prices are worked out when it is drawn
  (`lib/planLines.ts`). Under it the steps, the why, the talk and the log. The one black button is the one that needs him.
- **Journal** is six figures, the result in R, the month by day, what made it (coin, setup, time frame, weekday, side, hold time,
  session of the entry, each with its number of trades), then the trades. Export CSV saves every row of the account shown, whatever its status. **Accounts** is one account at a time:
  its balance between floor and target, the curve, and how much of each limit is used.
- **The ticket's types.** Limit, Ladder and Advanced; the list comes from the server, and one it can't work is named with why.
  The button says what happens: "Send long for approval" where the account may send, else "Save long ticket" (`lib/send.ts`).
- **Agents.** Waiting orders first, then who is connected (what each may do, its limits, what its trades made, Pause, Revoke), then what they
  did as sentences from `GET /api/agent-activity`. Older rows go under the others, so the list never moves.
- **Journal and Accounts.** One quiet panel until a trade has closed. Rates and averages wait for ten closed trades and say
  "Needs more trades" before that. Setup and time frame come from the trade record, never from a form.
- **Ideas** has the scan's table across the top and, under it, what came of earlier
  calls. Dates are written "Dec 31" (`dayText`) and written levels get their commas (`spaced`), both in `lib/num.ts`.
- **Changing what is there.** Close, Move stop and Move target open in the position's row, show the result first and never send:
  the press asks for approval or, on an account that can't yet, is written down (`lib/orders.ts`). The open position's stop
  and target are lines on the chart too; a stop only gets tighter. Running lists what the server works over time and what
  waits for his OK, Resting what rests at the exchange. An older server has none of it and the buttons stay away.
- A row opens in place to its reasons and buttons. A setup, idea or trade opens on Trade with its levels on the chart.

`lib/calm.test.ts` checks the contrast of every text colour on every surface in every theme, dark and light, that up and down
get no louder than the theme allows, and that no component brings its own colour, size or capitals.

## As an app

An open page or the installed app moves to a newly published site by itself (`web/src/lib/build.ts`). It looks every five
minutes and reloads only on coming back to the front or changing page. It never does over a field being filled in, a
ticket, a sheet, a write not answered yet or a new agent key. Use `useHold` for anything else a reload would lose.

Chrome on Android installs the site from the account menu ("Install app", shown only while Chrome offers it). It opens on
Today, without the browser's bar. `web/public/manifest.webmanifest` names it, and its `id` never changes: a new one would be a
second app. `web/public/sw.js` is written by hand and stores nothing: no page, nothing from `/api` and no press. With no
connection a page or a press says "Can't reach Tradespace. Nothing was sent." and nothing is kept to send later.

It also shows the server's alerts (docs/server.md, "Phone alerts"): the words come from the server, the time left is worked
out on the phone, and a tap opens `/today#waiting`. An alert has no button on it, so nothing is approved from a lock screen.

## Parts

| Part | Use it for |
| --- | --- |
| `Panel`, `PanelHeader`, `PanelBody`, `FoldPanel` | One subject with a title. `HowToRead` inside it becomes the "?" beside the title. |
| `DataTable` | Rows of figures. A table where it fits, two-line rows where it doesn't. `renderOpen` makes a row open in place. |
| `Button` | `primary` once per view, `plain` for the rest, `quiet` for minor ones, `danger` for what can't be undone. |
| `PressButton` | Anything the server answers. It locks, says what it is doing, and says what came back beside it. |
| `Segmented` | One of a few views or values. |
| `Field` | A label, its input, and a note or what is wrong with it. |
| `Tag` | A short state. Gray unless it is a direction or a warning. |
| `Meter` | How much of a limit or a target. |
| `Gauge` | An account between its floor and its target. |
| `Curve` | One line over time, green above its base and red below, with marks such as a limit. |
| `Tabs` | A tile with several views, each with its count. |
| `Notice`, `ErrorBlock` | Something old, failed, or simply said, across a panel. |
| `Sheet` | A short task over the page: from the bottom on a phone, beside its button on a desktop. |
| `Dialog` | The same from the keyboard, in the middle of the window: Find and the list of keys. |
| `say()` | One quiet notice for something finished ("Copied"). A new one replaces the last. |

## How it answers

- **Presses.** A press locks its button at once. With no answer after 10 seconds it says so and re-reads; it never sends
  again by itself. A refusal is said in the desk's own words. Deleting, removing and revoking ask once, in place, and the
  second button names what it does.
- **Loading.** Grey rows, only after 200 ms.
- **Failures.** A failed re-read keeps the last numbers and says when they are from, with "Try again". Server errors go through
  `lib/errors.ts`, so nothing technical reaches a page.
- **Choices.** Filters and timeframes come back on the next visit: `useSaved` in `lib/saved.ts`.
- **Numbers.** `lib/num.ts` writes all of them.

To see the parts with made-up numbers: `bun run dev:fixtures`, then open `/?parts`. That page isn't in the production build.

For looking at the whole desk where the project can't be installed: `bun run build:copy` writes the made-up version into one file,
`dist/copy/index.html`, that opens in any browser and reaches nothing outside itself. Pages and settings are after the `#`:
`index.html#/research/ideas?data=empty&theme=muted&look=dark`, or as a plain name, `#research-ideas--empty--muted--dark`.
