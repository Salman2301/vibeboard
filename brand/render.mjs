// Renders every vibeboard brand PNG from the SVG sources in this folder.
//
//   npx --yes -p playwright@1.64.1 node brand/render.mjs
//
// Needs nothing but Playwright (through npx). If the browser build for that Playwright
// version is not installed, any cached chromium headless shell is used instead.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const pub = path.join(repo, 'web', 'public');

// Find playwright: a local install, the npx bin dir on PATH, or the npx cache.
function findPlaywright() {
  const dirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((p) => p.endsWith(path.join('node_modules', '.bin')))
    .map((p) => path.join(p, '..'));
  const npxCache = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxCache)) {
    const cached = fs
      .readdirSync(npxCache)
      .map((d) => path.join(npxCache, d, 'node_modules'))
      .filter((d) => fs.existsSync(path.join(d, 'playwright', 'package.json')))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    dirs.push(...cached);
  }
  for (const d of [path.join(repo, 'node_modules'), ...dirs]) {
    if (fs.existsSync(path.join(d, 'playwright', 'package.json'))) return createRequire(path.join(d, 'noop.js'))('playwright');
  }
  console.error('Playwright not found. Run with: npx --yes -p playwright@1.64.1 node brand/render.mjs');
  process.exit(1);
}
const { chromium } = findPlaywright();

async function launch() {
  try {
    return await chromium.launch();
  } catch (err) {
    const root = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
    const shells = fs.existsSync(root)
      ? fs.readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse()
      : [];
    for (const d of shells) {
      for (const sub of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell-linux64']) {
        const exe = path.join(root, d, sub, 'chrome-headless-shell');
        if (fs.existsSync(exe)) return chromium.launch({ executablePath: exe });
      }
    }
    throw err;
  }
}

const dataUri = (file) => 'data:image/svg+xml;base64,' + fs.readFileSync(file).toString('base64');

// One SVG -> one PNG of exactly size x size. `bg` fills the canvas (else transparent).
async function png(page, svgFile, out, size, bg) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<body style="margin:0;background:${bg ?? 'transparent'}"><img src="${dataUri(svgFile)}" width="${size}" height="${size}" style="display:block"></body>`,
  );
  await page.locator('img').evaluate((img) => img.decode());
  await page.screenshot({ path: out, omitBackground: !bg, clip: { x: 0, y: 0, width: size, height: size } });
  console.log('wrote', path.relative(repo, out));
}

// Candidates (and the final mark) at 512 / 128 / 32 / 16 px, plus 16 px magnified 8x
// with nearest-neighbour scaling, on the light board and on a dark background.
async function contactSheet(page, rows, out) {
  const half = (bg, uri, tab) => `
    <div class="half" style="background:${bg}">
      <img src="${uri}" width="512" height="512">
      <div class="col">
        <img src="${uri}" width="128" height="128">
        <div class="row"><img src="${uri}" width="32" height="32"><img src="${uri}" width="16" height="16">
          <canvas data-src="${uri}" width="16" height="16" class="px"></canvas></div>
        <div class="row tab" style="background:${tab}"><img src="${uri}" width="16" height="16"><span>vibeboard · board</span></div>
        <div class="sizes">512 · 128 · 32 · 16 · 16 (8x)</div>
      </div>
    </div>`;
  const html = `<!doctype html><style>
    body{margin:0;font:13px/1.35 -apple-system,system-ui,sans-serif;background:#fff;color:#16161a}
    h2{margin:0;padding:12px 24px;font-size:15px} h2 small{font-weight:400;color:#6b6b73;margin-left:8px}
    .pair{display:flex} .half{display:flex;gap:28px;padding:24px;width:820px;box-sizing:border-box}
    .col{display:flex;flex-direction:column;gap:22px} .row{display:flex;gap:20px;align-items:center}
    .px{width:128px;height:128px;image-rendering:pixelated;outline:1px solid rgba(128,128,128,.35)}
    .tab{padding:6px 10px;border-radius:8px;gap:8px;font-size:12px} .half:last-child .tab{color:#f4f4f1}
    .sizes{font-size:11px;color:#8a8a94}
  </style>${rows
    .map(({ title, note, file }) => {
      const uri = dataUri(file);
      return `<section><h2>${title}<small>${note}</small></h2><div class="pair">${half('#f4f4f1', uri, '#ffffff')}${half('#0f0f12', uri, '#1c1c21')}</div></section>`;
    })
    .join('')}
  <script>window.ready = Promise.all([...document.querySelectorAll('canvas[data-src]')].map(c => new Promise(r => {
    const i = new Image(); i.onload = () => { c.getContext('2d').drawImage(i, 0, 0, 16, 16); r(); }; i.src = c.dataset.src; })));</script>`;
  await page.setViewportSize({ width: 1640, height: 800 });
  await page.setContent(html);
  await page.evaluate(() => window.ready);
  await page.screenshot({ path: out, fullPage: true });
  console.log('wrote', path.relative(repo, out));
}

const browser = await launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
fs.mkdirSync(pub, { recursive: true });

const mark = path.join(here, 'logo-mark.svg');
await png(page, mark, path.join(pub, 'favicon-32.png'), 32);
await png(page, mark, path.join(pub, 'icon-512.png'), 512);
// iOS masks the corners itself, so the touch icon is full-bleed: the tile colour fills the square.
await png(page, mark, path.join(pub, 'apple-touch-icon.png'), 180, '#16161a');
await png(page, path.join(here, 'app-icon.svg'), path.join(here, 'app-icon.png'), 1024);

const c = (n) => path.join(here, 'candidates', `mark-${n}.svg`);
await contactSheet(
  page,
  [
    { title: 'A · Pinned screen', note: 'board tile, phone screen over its previous version, lime comment pin', file: c('a') },
    { title: 'B · Iteration stair', note: 'v1 stale grey → v2 agent indigo → v3 fresh lime', file: c('b') },
    { title: 'C · Pin bubble', note: 'the comment pin is the frame, a screen inside, no tile', file: c('c') },
    { title: 'Chosen · logo-mark.svg', note: 'A, refined: pixel-snapped grid, shorter phone, pin clear of the island', file: mark },
  ],
  path.join(here, 'candidates', 'contact-sheet.png'),
);

await browser.close();
