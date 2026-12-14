# Interface rules

Every look in the web app has one job. Before adding a new color, button shape or panel, find the
kind below that already does the job and use it. Tokens live in `src/styles.css` (`@theme` and
`@layer components`); shared pieces live in this folder.

## Colors: one meaning each

| Token | Means | Used for |
| --- | --- | --- |
| ink, ink-2, ink-3, line | structure | text, frames, ordinary buttons, any label that is not a state. The default. |
| `--color-intent` (indigo) | you picked it, it has focus, it is a link, it is on | focus ring, check boxes, radio buttons, switches that are on, the chosen view, links, the selected card, the goal card's frame |
| `--color-attention` (amber) | waiting on you | "pending review", "pending decision", "needs you N", the box you review in |
| `--color-danger` (red) | stuck, failed, destructive | stuck cards, failed runs, delete/cancel confirmations, budget spent |
| `--color-write` (green) | done, passed, live | finished, approved, submitted, the live connection dot, a member at work |
| member colors | who | only the ring round a member's avatar and the dot next to their name |
| pulse colors | what moved | only the pulses running along links on the canvas |

Not a state, no color: "demo data", "unassigned", "running", "idle" are grey chips.
Something the assistant noticed but that needs nothing from you is grey too.

## Buttons: six kinds

| Kind | Class | Looks | When |
| --- | --- | --- | --- |
| Primary | `btn btn-primary` | solid ink, white text | the main action of a block; at most one per block (New task, Approve, Save, Confirm) |
| Secondary | `btn` | white, thin frame | the other actions in the block (Request changes, Edit goal, View decision, Cancel/Close in a panel footer) |
| Quiet | `btn btn-quiet`, `btn btn-quiet btn-icon` | no frame, pale grey on hover | toolbars, in-line and repeated actions, icon buttons (full view, reset, zoom, ×, fold) and small text actions (Mark as read) |
| Switch | `SegmentedControl` | pale track, the chosen option raised in white and sliding | picking one of a few: views, activity filters, structure/illustration, language |
| Status entry | `status-entry` | icon or dot and words, no frame | shows a state and opens its details: live connection, budget, "needs you N" (an amber chip inside) |
| Danger | `btn btn-danger`; `btn btn-danger-solid` | red text on the secondary shape; solid red | destructive actions; the solid one only for the go-ahead inside a confirm box |

Two sizes only: 32px (default) and 28px (`btn-sm`). One radius: `--radius-control`.

Top bar order, left to right: project name and its chips; then, on the right, status entries,
actions (secondary, then primary), quiet icon buttons, switches. Groups are split by space, not
frames. Buttons that only work in one view stay in place, disabled, in the others.

## Forms and focus

- Focus ring: 2px indigo, 1px away from the edge, everywhere. Do not add other focus styles.
- Text fields, text areas and `Select` share `field`: 32px high, same radius, frame and placeholder
  color. Disabled is a pale grey ground with faded text.
- Labels go above the field. Hints are small grey text under it.

## Chips

`Chip` (or `chip chip-<tone>`): one height and one radius. Grey by default; state chips use the
state's pale ground and dark text (`attention`, `danger`, `write`). `intent` only for something you
switched on.

## Panels

- Side panels (task details, new task, project goal, automation and budget, member) come from the
  right, all the same width (`Sheet`). Head: small kind label, title, × at the top right. Foot:
  secondary Cancel/Close, then the primary action, on the right. Short forms pass `fit` so the
  panel ends under the last field.
- Something that needs a focused choice (the decision between proposals) is a centred box over a
  dimmed page. Confirmations use `useConfirm`.
- Panels never sit on top of each other; opening one closes or hides the others.
- Opening or closing a panel does not move the canvas. Only "go to" actions do.

## Text

- Links: `link`, indigo, underlined on hover. One kind.
- Times: relative ("5 minutes ago"), the exact time on hover.
- Monospace only for code-like things: run IDs, paths, commands, raw output.
