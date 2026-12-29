# Leash Orbit Mou: design system

What the page (`web/index.html`) really uses. The first draft came from a local style generator (UI/UX Pro Max, query "fintech developer tool security minimal"). It proposed navy and green, IBM Plex Sans and a dark-only page. We kept its rules on contrast, visible focus, 150 to 300 ms transitions, staggered entrances, reduced motion and SVG icons, and kept our own brand for the rest. The reasons are in [docs/DESIGN.md](../../docs/DESIGN.md#design-notes-logo-type-color-and-page-structure).

## Color

One brand color. The main tokens; the rest (lines, field borders, text on a filled button, code blocks) are at the top of the page's CSS. The knob of the theme switch is the one part with its own black and white.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#F7F7F8` | `#111113` | page |
| `--surface` | `#FFFFFF` | `#1B1B1F` | cards, menu |
| `--tint` | `#EEEEF1` | `#25252A` | quiet blocks, hover |
| `--rail` | `#DADAE0` | `#35353C` | track of a switch, a choice or a progress bar |
| `--pill` | `#FFFFFF` | `#55555F` | the chosen option |
| `--ink` / `--muted` | `#141416` / `#55555E` | `#F2F2F4` / `#A9A9B3` | text |
| `--accent` | `#141416` | `#FFC62E` | the one main button of a zone |
| `--brand` | `#FFC62E` | `#FFC62E` | logo, highlight, link underline, the leash |
| `--error` | `#B3261E` | `#FF9C94` | error or danger, always with an icon and a word |

## Type and shape

- Figtree for everything, JetBrains Mono for ids and code. Hero headline 32 to 80 px, the claim ("231 payments") 27 to 84, title 32 to 50, heading 21, body 18 (17 on phones). Nothing under 14 px.
- Radius 8 px; 6 px inside a rail, 12 px on the menu, round for the theme switch and step numbers.
- Touch targets of 44 px or more. No sideways scroll at 320 px.

## Motion

`transform`, `opacity` and `clip-path`, plus color changes and one short blur on a button's label. Springs where a person can interrupt, 150 to 600 ms curves elsewhere. With *Reduce motion*, springs, stretching and entrances stop: color or a short fade says the same. It is followed live, not only on load. The page works without either file.

| Where | What moves | File |
|---|---|---|
| Background | the scene of the hero and of the demo: the planet is the owner, the ring the leash, the moon Pepe, the wire ground the Stellar ledger. Each payment leaves a dot on the ring; only a transaction sends a drop to the ground. On wide screens Pepe also advances with the reading in the margin | `web/orbit.js` |
| Header of the landing | stays at the top; a yellow line slides to the section being read | `web/micro.js` and CSS |
| Cards and lists | rise 26 px into place when reached, once, 45 ms apart; they are never invisible | `web/micro.js` |
| Hero | the texts arrive in reading order, once; the headline is never invisible | CSS |
| "One answer, start to end" | each arrow is drawn when its step comes into view, once | `web/micro.js` and CSS |
| Theme switch | the knob stretches toward where it goes | `web/micro.js` |
| Main button of the hero | leans toward a mouse that comes near; never on touch | `web/micro.js` |
| "What Pepe does", "Who gets the money", "Who signs" | one pill slides to the choice | `web/micro.js` |
| Answer of the try box | its outline, then one pass of light uncovers it | `web/micro.js` |
| Sections menu, phones and tablets | grows out of its button | `web/micro.js` |
| *Run all attacks* (demo) | the button becomes the progress of the run | `web/micro.js` |

Never: motion on *Freeze Pepe* (an emergency has to be instant), press-and-hold to confirm, or a motion that is the only way to know something.

## Composition

- The hero is a split: words on the left, scene on the right. On phones the scene sits between the headline and the text. `.scene` is a still drawing of the same thing, shown when there is no JavaScript; `web/orbit.js` draws over its place.
- No row of three equal cards. When one point matters more it gets more room: a full row with its proof beside it, or a tall column. One yellow card per page at most, for the point nobody had solved.
- Three button levels: filled (one per zone), outlined, and a text link underlined in yellow.
- A yellow chip means *Blocked*, on every screen.
- States of a list: its outline while it loads, the error with a way to retry, and the result.

The generator was asked again on 2026-12-29 ("developer security fintech landing", motion 6, variance 7). It proposed gold and violet on navy with IBM Plex Sans. We took its page pattern (claim, proof, then action), the staggered entrance under 450 ms and its checklist, and kept our colors and type.
