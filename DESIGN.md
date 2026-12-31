# ServTalk design

Mobile-first design for a voice app used with one hand. The sound wave sets the look: everything else takes its
colours from it.

References from [awesome-design-md](https://github.com/VoltAgent/awesome-design-md): `spotify` (dark, content-first
audio app; pill and circle controls) and `apple` (44px minimum touch target). Where this file differs, this file wins.

## Colour
Dark only. All colours come from the wave drawn on `#waveCanvas`; do not add others.

| Role | Value |
|---|---|
| Page, panels, fields | `#070713`, `#12122a`, `#191936` |
| Text, secondary text | `#f4f3ff`, `#aeabd0` |
| Wave | cyan `#38e0ff`, indigo `#6366f1`, violet `#a855f7`, pink `#ec4899` |
| Main button | the wave gradient, darkened so white text stays readable (`--primary`) |
| Listening to someone | emerald `#5eead4`, as the wave turns |
| Destructive, mic is live | pink `#ff8fc4` |

Colour never carries a state alone: the label changes too.

## Mic
- The wave has its own space above the mic. However loud the voice, it never rises above the status text or drops to the mic. The mic is the icon alone, a floating glass head with no arms or stand: no ring or disc in any state. The tap area is large but invisible.
- While the mic is open the wave is a live spectrum of the voice: left is low pitch, right is high (80 Hz to 8 kHz, even steps per octave), height is volume. Quiet and silence stay flat.
- When a part of the wave reaches half of the full height, the frequency measured there (such as 3.2kHz) glows in small text just above it and fades out in 1.5 seconds. At most three at a time, never overlapping, always between the status text and the wave. Only for the user's own voice: other people's voices arrive without their pitch.
- On iPhone and iPad the site asks for the mic only from a tap, never by itself. If iOS takes the mic away, the mic closes and the status text asks for one tap.
- One tap opens the mic, the next tap closes it. Holding it (300ms or more) is hold-to-talk.

| State | Icon | Label |
|---|---|---|
| Closed | Colour drained to grey, cut by a white slash | แตะเพื่อเปิดไมค์ |
| Open, silent | Dark cyan to pink glass, no light | แตะเพื่อปิดไมค์ |
| Open, speaking | The head (above the band) lights up and flashes with each syllable, soft voices too; the lower part stays dark. The light hugs the head's shape and never becomes a ring | แตะเพื่อปิดไมค์ |
| Held | Same as open | กำลังพูด... |
| Someone else is talking | Same as closed; the wave turns emerald | กำลังรับฟัง: ชื่อ |

## Auto mic
- `ไมค์ออโต้` in the room's bottom row is each user's own choice and is off on every entry. While on, that user's mic opens when someone else speaks; nobody else's does.
- On is the wave gradient with a white icon, and the label says เปิด or ปิด.
- The mic closes by itself after 10 seconds in which neither the user nor anyone else speaks. Closing it by hand keeps it closed until the person speaking pauses for 3 seconds. Closing a mic the user opened by hand does not hold it back.
- A mic the user opened by hand is never closed by this feature.

## One hand
- In the voice room every control is in the lower half: join requests, mic, leave, settings, speaker.
- Leave is the easiest button to hit by accident, so it needs a second tap within 3 seconds.
- The settings sheet closes from the bottom. Master navigation is a bottom bar.
- Touch targets are 44px or more. Fields use 16px text, or iOS zooms the page on focus.

## Type and icons
- Anuphan 400, 500 and 600, served from `fonts/`. Line height 1.35 or more: Thai vowels and tone marks need it.
- Line icons from Lucide (ISC licence), drawn as CSS masks so they survive label changes made by the script. No emoji.

## Version label
- Shown under the login title, under the account name in the lobby, and in the room header (hidden there on portrait screens up to 620px high).
- The text is the release time of the copy that is open, in Thai time. It comes from `document.lastModified`, which GitHub Pages sets at every release, so nobody bumps it.
- When the live site is newer, login and lobby show a link that updates the page. The room only says so, and never reloads by itself.
