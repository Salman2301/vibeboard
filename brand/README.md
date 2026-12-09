# vibeboard brand

## The mark

![vibeboard app icon](app-icon.png)

A board (the dark tile) with one app screen on it, a comment pinned to the screen's
corner, and the screen's previous version showing behind it. Read left to right, it is
the product loop: **v1 → comment → v2**. The pin is the same teardrop as the comment
pins on the board (round, with one tighter corner pointing at the spot), and it is lime
because lime means *fresh / latest* everywhere in vibeboard.

The black squircle and white glyph put it in the same family as T3 Code's icon. The lime
pin is what makes it vibeboard: the visual layer on top of T3.

### Why this one

Three candidates were drawn and compared at 512, 128, 32 and 16 px on the light board and
on a dark background ([`candidates/contact-sheet.png`](candidates/contact-sheet.png)).

| | Idea | Verdict |
| --- | --- | --- |
| **A · Pinned screen** | Board tile, phone screen over its previous version, lime pin | **Chosen.** It is the only one that shows board, screen, comment *and* versions, and it still reads at 16 px. The two strongest shapes (white screen, lime pin) are the two that survive at favicon size; the version behind fades gracefully. |
| B · Iteration stair | v1 grey → v2 indigo → v3 lime, stepping up-right | Best colour story at 128 px and up, but at 16 px it becomes a lime-and-indigo blob. It has no comment idea, and it spends indigo, which the UI reserves for agent state. |
| C · Pin bubble | The comment pin is the frame, with a screen inside | The most distinctive silhouette, and it works without a tile. But "phone inside a speech bubble" reads as a messaging app, the lime fill needs its ink outline to survive on white, and there are no versions. |

A before/after split screen (half white, half lime, slider knob) was also tried. It was
crisp at 16 px but read as a toggle switch, and it had no pin.

**A → final:** everything snapped to a 64-unit grid where 4 units = 1 px at 16 px. Every
edge of the screen and of the version behind it lands on a whole pixel at 16 and 32 px.
The screen was shortened from 39 to 36 units so it snaps. The previous-version offset
went from (−7, +5) to (−8, +4). The pin moved so its gap ring clears the screen's
"island" pill. The gaps are drawn as explicit ink shapes, not `paint-order` strokes, so
the SVG renders the same in browsers, Figma, Illustrator and librsvg.

### Geometry (64-unit grid, `logo-mark.svg`)

| Element | Spec |
| --- | --- |
| Tile (board) | 64 × 64, radius 14, `#16161a` |
| Previous version | 24 × 36 at (12, 20), radius 5, `#5c5c60` |
| Screen | 24 × 36 at (20, 16), radius 5, `#ffffff`, 1.5-unit ink gap around it |
| Island | 7.5 × 2.6 at (28.25, 19.2), radius 1.3, ink |
| Pin | circle r 7 centred (46, 15); bottom-left corner radius 1.54; 1.75-unit ink gap; `#c6f432` |

## Files

| File | Use |
| --- | --- |
| `logo-mark.svg` | The mark. Square, any size from 16 px up. |
| `logo-wordmark.svg` | The mark on its tile, for light backgrounds (no name). |
| `logo-wordmark-dark.svg` | The mark for dark backgrounds, with a hairline on the tile (no name). |
| `app-icon.svg` → `app-icon.png` | macOS app icon, 1024 × 1024: an 824 px squircle with a drop shadow, a faint board dot grid and soft depth. |
| `candidates/mark-{a,b,c}.svg`, `candidates/contact-sheet.png` | The exploration above. |
| `render.mjs` | Regenerates every PNG (see below). |
| `../web/public/favicon.svg` | The mark, plus a faint edge in `prefers-color-scheme: dark` so the tile does not vanish on dark tab bars. |
| `../web/public/favicon-32.png`, `icon-512.png` | PNG fallbacks and the PWA icon (transparent corners). |
| `../web/public/apple-touch-icon.png` | 180 × 180, full-bleed (iOS rounds the corners itself). |
| `../web/public/logo-wordmark.svg` | Copy of the light wordmark for the app. |
| `../web/src/styles/tokens.css` | The design system (colours, type, spacing, motion, board). |

```html
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
```

## Wordmark

"vibeboard", always lowercase, in **Inter Bold (700)**. The glyphs are outlined to paths, so
no font is needed to render the SVGs. Inter is under the SIL Open Font License, which
allows logos made with it. Tracking is −0.02 em, with optical kerning: t·3 +24, 3·v −56,
v·i +8 and i·z −34 (font units of 2816/em). The dot of the **i** is the comment pin: ink
on light, lime on dark. The x-height is 24 units against the 64-unit mark, the gap
between mark and text is 15 units, and the text is centred on the mark.

Set in running UI text (not as the logo), the name is just `vibeboard` in the UI font.

## Usage rules

- **Clear space:** at least a quarter of the mark's height (16 units) on every side.
- **Minimum size:** 16 px.
- **Backgrounds:** use `logo-wordmark.svg` on light and `logo-wordmark-dark.svg` on dark.
  The mark itself is the same on both; on very dark surfaces, add the hairline edge the
  dark wordmark and favicon use.
- **Don't** recolour the mark, rotate or stretch it, add effects to the flat mark, take
  the screen and pin off the tile, or swap the lime pin for another status colour.
- **Lime is a fill, never text on a light surface** (1.3:1 on white). For lime-family
  text use `--accent-text`.
- Indigo is the agent's colour (T3 / Claude working). Do not use it for the brand.

## Colour

### Brand

| Token | Hex | Role |
| --- | --- | --- |
| `--brand-ink` | `#16161a` | Tile, text, primary buttons, pins |
| `--brand-lime` | `#c6f432` | The accent: the pin, NEW, latest/fresh, pin numbers |
| `--brand-indigo` | `#5b5bd6` | Agent (T3 / Claude) states, links, focus |
| `--brand-board` | `#f4f4f1` | The light board |
| ghost | `#5c5c60` | Previous version, in the mark only |

### Neutrals

| Token | Light | Dark |
| --- | --- | --- |
| `--bg` (board) | `#f4f4f1` | `#0f0f12` |
| `--surface` | `#ffffff` | `#17171b` |
| `--surface-2` | `#f8f8f5` | `#1c1c21` |
| `--surface-3` (hover) | `#f0f0ec` | `#24242a` |
| `--border` | `#d9d9d3` | `#2c2c33` |
| `--border-strong` | `#8c8c94` | `#6c6c78` |
| `--text` | `#16161a` | `#f4f4f1` |
| `--text-muted` | `#6b6b73` | `#a1a1aa` |
| `--accent-text` | `#4a6000` | `#c6f432` |
| `--link` | `#4f4fc9` | `#a5a6fb` |
| `--focus-ring` | `#5b5bd6` | `#9d9ef9` |

### Status (`--status-<name>-{bg,fg,border,solid,on-solid}`)

| Status | Light bg / fg / border | Light solid | Dark bg / fg / border | Dark solid |
| --- | --- | --- | --- | --- |
| `fresh` (latest, NEW) | `#ecfcc4` / `#3f5400` / `#b5dc3a` | `#c6f432` + ink | `#222a0c` / `#d4f56a` / `#4d6114` | `#c6f432` + ink |
| `agent` (T3 working) | `#eef0ff` / `#3c3ca8` / `#c9c9f2` | `#5b5bd6` + white | `#1f1f3d` / `#b4b5ff` / `#3d3d85` | `#8486f7` + ink |
| `needs` (needs you) | `#fff1e5` / `#9a4a00` / `#f7b47a` | `#f08a24` + ink | `#33200d` / `#ffb26b` / `#7a4310` | `#f08a24` + ink |
| `error` | `#fdecea` / `#a8231a` / `#f1a9a3` | `#d93025` + white | `#3a1614` / `#ff9b91` / `#7d2a24` | `#ff6b5e` + ink |
| `done` | `#e7f6ec` / `#1f7a3a` / `#a3d9b4` | `#1f7a3a` + white | `#10291a` / `#7fdc9c` / `#1f5c35` | `#4cc27a` + ink |
| `uncommitted` (dashed) | `#fff8e8` / `#855900` / `#e3a63b` | `#f5a524` + ink | `#2d2410` / `#f5c565` / `#8a6a1f` | `#f5a524` + ink |
| `stale` (stripes) | `#efefeb` / `#5c5c64` / `#c9c9c4` | `#6b6b73` + white | `#222227` / `#a8a8b2` / `#3a3a42` | `#8a8a94` + ink |
| `pending` (approval) | `#fff4d6` / `#855900` / `#f2c55c` | `#f5a524` + ink | `#30260c` / `#f7c948` / `#806419` | `#f5a524` + ink |
| `unexpected` (change) | `#fdeaf6` / `#a3166f` / `#f2a7d6` | `#c21f86` + white | `#36122a` / `#ff8fd2` / `#7a2560` | `#f062b8` + ink |
| `iteration` (candidate) | `#f3edff` / `#6d32d1` / `#cdb8fb` | `#7c3aed` + white | `#261a40` / `#c9adff` / `#553199` | `#a47cf8` + ink |

`uncommitted` and `pending` share amber. They are told apart by the dashed border
(`--status-uncommitted-border-style`) and by where they appear: on screens versus on
comments. `stale` has `--status-stale-pattern` for the grey stripes.

Comment pins on the board are ink with a lime number and a white ring (`--pin-*`), like
the mark. State rings (working, needs you, error) use the status solids.

### Contrast (WCAG 2.x, measured)

Every text pair in `tokens.css` was checked numerically in both themes: 58 pairs, no
failures. The AA threshold is 4.5:1 for text and 3:1 for borders, arrows and the focus
ring. Key results:

| Pair | Light | Dark |
| --- | --- | --- |
| `--text` on `--bg` | 16.37 | 17.37 |
| `--text-muted` on `--bg` | 4.79 | 7.47 |
| `--text-muted` on `--surface-3` (hover, the tightest) | 4.62 | 6.02 |
| `--accent-text` on `--surface` | 7.08 | 13.95 |
| `--link` on `--surface` | 6.37 | 8.04 |
| ink on lime (`--accent-fg` on `--accent`, pin numbers) | 14.08 | 14.08 |
| `--status-agent-fg` on its bg | 7.71 | 8.32 |
| `--status-done-fg` on its bg (the tightest status) | 4.81 | 9.32 |
| `--status-error-on-solid` on `--status-error-solid` | 4.77 | 6.46 |
| `--border-strong` on `--bg` (non-text, 3:1) | 3.03 | 3.69 |
| `--board-arrow` on `--board-bg` (non-text, 3:1) | 3.10 | 3.18 |
| lime on white (why lime is never text) | 1.28 | — |

`--text-faint` (`#9a9aa2` / `#6b6b73`) is for disabled and decorative text only and is
not AA.

### Themes

`tokens.css` writes each colour once as `light-dark(light, dark)` and switches with
`color-scheme`. `:root` is light; `[data-theme="dark"]` is dark; `[data-theme="system"]`
follows `prefers-color-scheme`. This needs `light-dark()` support (Chrome 123,
Safari 17.5, Firefox 120). Verified in Chromium: all three `data-theme` values resolve,
including `system` under an emulated dark preference.

## Regenerating the PNGs

The SVGs are the sources. To rebuild every PNG from them (favicon-32, icon-512,
apple-touch-icon, app-icon and the contact sheet), from the repo root:

```sh
npx --yes -p playwright@1.64.1 node brand/render.mjs
```

It needs only Playwright, through npx. If the browser build for that Playwright version
is not installed, it falls back to any cached Chromium headless shell in
`~/Library/Caches/ms-playwright`.
