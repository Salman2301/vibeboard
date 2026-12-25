# Live screens: the browser-in-a-browser idea

Status: considered, not doing; the cheap option 2 below is built as *Watch live* (DESIGN.md). Written 2026-11-15, from the Twitter demo of hundreds of interactive
browser windows on a whiteboard.

## What the demo actually is

`pdufour/browserbrowserbrowser` (MIT, ~20 commits, built "because an LLM said it couldn't be done").
`wasm-pack` builds a wasm binary that calls Servo's `html5ever` and `stylo`, partly through
[Blitz](https://github.com/DioxusLabs/blitz) APIs, and paints the laid-out page to a texture with
[Vello](https://github.com/linebender/vello) on WebGPU. The "2 years" is the Rust browser engine
underneath, not the whiteboard.

It is a **renderer**, not a browser: no JavaScript engine, no cookies or session, no forms or input
beyond a page load, and pages are fetched through a CORS proxy. What runs at 120 fps is hundreds of
static textures being composited by one WebGPU renderer while the camera moves.

## Why it looks like a fit

vibeboard's pitch is a board of *living* screens; a PNG is a still. If each card were a tiny browser,
you could hover a button, scroll a list, and trust the card more.

## Why we are not doing it

1. **It cannot run the apps we screenshot.** Our screens are React/Next apps: state, event handlers,
   `fetch`, auth, a dev server with HMR. All of that is JavaScript. A stylo + Vello renderer paints
   the first frame of static HTML/CSS and then has nothing to click. A card that looks live but
   ignores a click is worse than an honest screenshot.
2. **Our screens are not the slow part.** `web/src/board/shotImage.ts` and the daemon's image variants
   already do the thing that makes the demo fast: pre-scaled copies, fold crops, one `<img>` per card,
   composited by the browser. The demo's 120 fps comes from compositing static textures — we get that
   for a fraction of the payload with images. Adding hundreds of wasm layout trees would make pan and
   zoom *slower*, not faster.
3. **The hard part is server side.** A real screen needs a running app, a seeded session, a route, a
   viewport, and a git worktree — `src/runner` and the stations already own that. A wasm engine in the
   page owns none of it, and would still need the daemon plus a CORS proxy in the data path.
4. **Cost.** Two years of engine work, a permanent fork-level dependency on stylo/Blitz/Vello, a
   multi-MB wasm payload per board (or one shared, with per-card state), WebGPU-only browsers, and a
   proxy in front of the user's own app. That is a company-sized bet against a feature that is not
   the product.
5. **Product risk.** The board works because it is a *map*: fixed, comparable artifacts pinned to a git
   commit, one per screen, with a try next to it. A live card cannot be diffed against a try, cannot
   be frozen for a guest link, and invites people to wander inside it instead of reading the flow.

## What to take from the idea instead

The real complaint behind the tweet is "a screenshot is dead". Two cheap ways to get most of the
aliveness, in order of value per day of work:

1. **A short video per screen.** The capture run already drives the app; record it (`recordVideo` in
   Playwright, or a CDP screencast) and store a webm beside the PNG. Cards stay still by default and
   play on hover or when selected. A try then shows *the change happening*, which is exactly what the
   agent story wants, and it is days of work, not years. Fits the existing "one artifact per capture"
   model.
2. **Live, but only for the screen you are looking at.** The daemon already owns a browser and the
   stations already run dev servers. A "Live" action on an open screen can stream that one screen
   (CDP screencast frames into a canvas over the existing WS) or simply open the station's dev server
   at the screen's route in a tab. One live view is a browser tab's worth of work; one hundred live
   views is an engine.
3. **If many live cells are ever wanted**, render on the daemon (one Chromium, many pages) and
   composite textures on the client. Never one engine instance per card inside the page.

## Revisit if

- Blitz or a wasm Servo gains a JS runtime *and* a way to drive a real app session, so a card could run
  the actual app rather than its first painted frame; or
- the product pivots to "browse the app inside the board" as the headline feature — and even then the
  answer is one live pane plus stills, not hundreds of engines.
