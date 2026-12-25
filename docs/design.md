# The desk's look and shared parts

One system, dark and light. `web/src/ui/index.css` holds every value, `web/src/ui/components` every part.
[calm-desk-spec.md](calm-desk-spec.md) says why the desk is quiet; this file says what to build with.

## Look

- It follows the device. The menu can fix it to Dark or Light. The choice is saved under `tradespace.theme`; a name saved
  by an older version (Hyperdash, Trade.xyz, Desk) reads as Device.
- Every colour is one token: `light-dark(light, dark)`. Add a colour there, never in a component. Charts drawn on canvas
  read tokens with `paint()` from `lib/look.ts` and redraw when the scheme changes.
- Colour means direction (green, red), a warning (amber) or something to press (blue). Nothing else is coloured.
- Text sizes: 12, 14, 16, 22 (28 from 768 px) and 32. Weights 400, 500, 600. Sentence case, no capitals. Geist only, with
  tabular figures.
- Space: 4, 8, 12, 16, 24, 40. Hairlines before boxes, and never a card inside a card.
- Controls are 36 px high, 44 on touch. Rows are 36, 48 on touch. Fields use 16 px text on touch so the phone doesn't zoom.

`lib/calm.test.ts` checks the contrast of every text colour on every surface in both schemes, that up and down stay muted,
and that no component brings its own colour, size or capitals.

## Parts

| Part | Use it for |
| --- | --- |
| `Panel`, `PanelHeader`, `PanelBody`, `FoldPanel` | One subject with a title. `HowToRead` inside it becomes the "?" beside the title. |
| `DataTable` | Rows of figures. A table where it fits, two-line rows where it doesn't. |
| `Button` | `primary` once per view, `plain` for the rest, `quiet` for minor ones, `danger` for what can't be undone. |
| `PressButton` | Anything the server answers. It locks, says what it is doing, and says what came back beside it. |
| `Segmented` | One of a few views or values. |
| `Field` | A label, its input, and a note or what is wrong with it. |
| `Tag` | A short state. Gray unless it is a direction or a warning. |
| `Meter` | How much of a limit or a target. |
| `Rail` | Price levels on a real scale: five a side at most, neighbours added together. |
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
