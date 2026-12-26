# The desk's look and shared parts

One system, dark and light. `web/src/ui/index.css` holds every value, `web/src/ui/components` every part.
[calm-desk-spec.md](calm-desk-spec.md) says why the desk is quiet; this file says what to build with.

## Look

- It follows the device. The menu can fix it to Dark or Light. The choice is saved under `tradespace.theme`; a name saved
  by an older version (Hyperdash, Trade.xyz, Desk) reads as Device.
- Every colour is one token: `light-dark(light, dark)`. Add a colour there, never in a component. Charts drawn on canvas
  read tokens with `paint()` from `lib/look.ts` and redraw when the scheme changes.
- Colour means direction (green, red), a warning (amber) or something to press (blue). Nothing else is coloured.
- Green and red come in two tones: `green-text` and `red-text` to write with, `green` and `red` for candles, bars and the
  place button.
- Dense: a page is panels 8 px apart with a 1 px border and a corner of 8, 12 px inside, and never a card in a card. Text
  sizes: 11 for names of columns, 12 for almost everything, 13 for titles, 15 and 22 for the few big numbers, 30 for an
  account's balance. Weights 500 and 600. Sentence case, no capitals. Geist only, with tabular figures.
- Numbers first: the figure is white, its name is grey. Explanations sit behind the small "?".
- Words, not symbols: tabs, menu items, sides and states are written out. Icons are for closing and opening a list.
- Controls are 28 px high, fields 34, rows 34; on touch 40 and 44. Fields use 16 px text on touch so the phone doesn't zoom.

## Layout

- **Frame.** A 52 px bar with Trade, Today, Journal, Accounts, Research and Agents, any order waiting, and the account.
  Under it the limits line: balance, left today, above the floor, at risk, to target. It counts every open stop as if it had
  filled (`lib/accountLine.ts`), so it never moves with the price. A line of prices closes the page. Under 1,024 px the
  menu is five words at the bottom and the limits are behind the account button.
- **Trade** (`/trade/:coin`) is where the app opens. From 1,024 px it fits one window and each panel scrolls by itself: the
  chart, levels and order book, the ticket, and a dock with positions, plans, setups and history. On a phone the chart
  comes first with the positions under it, and "Plan a long" or "Plan a short" slides the ticket up under a shorter chart.
- **Today** puts the briefing beside the BTC and ETH levels, then setups, orders waiting and what comes next. On a phone
  an order waiting comes first.
- **Journal** is six figures, the result in R, the month by day, then the trades. **Accounts** is one account at a time:
  its balance between floor and target, the curve, and how much of each limit is used.
- A row opens in place to its reasons and buttons. A setup, idea or trade opens on Trade with its levels on the chart.

`lib/calm.test.ts` checks the contrast of every text colour on every surface in both schemes, that up and down get no louder,
and that no component brings its own colour, size or capitals.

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
| `OpenRow` | One line that opens in place, instead of a page or a dialog. |
| `Notice`, `ErrorBlock` | Something old, failed, or simply said, across a panel. |
| `Sheet` | A short task over the page: from the bottom on a phone, beside its button on a desktop. |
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
