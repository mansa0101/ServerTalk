# ServTalk design

Mobile-first design for a push-to-talk voice app used one-handed, often outdoors or on the move.

Source: `design-md/spotify/DESIGN.md` in [awesome-design-md](https://github.com/VoltAgent/awesome-design-md) for
colour, pill and circle shapes, elevation and the bottom bar; `design-md/apple/DESIGN.md` for the 44px minimum touch
target. Where this file differs from them, this file wins.

## Colour
| Token | Value | Use |
|---|---|---|
| `--bg` | `#121212` | Page |
| `--surface`, `--surface-2`, `--surface-3` | `#181818`, `#1f1f1f`, `#2a2a2a` | Dock and cards, fields and rows, buttons |
| `--text`, `--muted` | `#ffffff`, `#b3b3b3` | Text, secondary text |
| `--accent` | `#1ed760`, black text on it | Only the main action, "on" states and who is speaking |
| `--red` | `#f3727f`, black text on it | Mic is live, destructive actions, errors |
| `--amber` | `#ffa42b` | Something is waiting for the user |

The interface is otherwise grey. The multicoloured sound wave is the only decoration. Colour never carries a state
alone: the label changes too.

## Type
System fonts, 24 / 18 / 16 / 14 / 12px, weights 400, 600 and 700. Line height is 1.4 or more, because Thai vowels and
tone marks are clipped or collide below that. No uppercase or letter spacing on labels: Thai has no capitals.

## Layout
- The voice room fills the screen and does not scroll as a page. Order: room, people, then the dock.
- The dock holds only what is used while talking: status, mic, lock mic, speaker, settings.
- Everything else goes in the settings sheet (`#settingsSheet`).
- Master navigation is a bottom tab bar.
- Sideways phones get two columns: people left, dock right.

## Touch
- Targets are 44px or more; main actions 52px; the mic 138px or more.
- Fields use 16px text, or iOS zooms the page on focus.
- Edges use `env(safe-area-inset-*)`.
- Destructive buttons are never next to the main action.

## Mic states
| State | Look | Label |
|---|---|---|
| Ready | Green circle | กดค้างเพื่อพูด |
| Someone else is talking | Dark circle, green ring; ring on that person | กำลังรับฟัง: ชื่อ |
| Mic is live | Red circle, pulsing | กำลังพูด... |
