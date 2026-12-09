// The project logo finder: declared icons first, then framework conventions, then generic logo files.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { detectProjectIcon, iconFile, iconMime } from "../../../src/board/icon.ts";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "vb-icon-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const PNG = "png-bytes";

test("finds nothing in an empty repo", async () => {
  const root = repo({ "README.md": "hi" });
  try {
    assert.equal(await detectProjectIcon(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prefers the icon the HTML entry declares over a convention", async () => {
  const root = repo({
    "index.html": '<html><head><link rel="icon" href="/brand/mark.svg"></head></html>',
    "public/brand/mark.svg": "<svg/>",
    "public/favicon.svg": "<svg/>",
  });
  try {
    assert.equal(await detectProjectIcon(root), "public/brand/mark.svg");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolves a relative icon href against the HTML file's folder", async () => {
  const root = repo({
    "public/index.html": '<link rel="shortcut icon" href="img/app.png">',
    "public/img/app.png": PNG,
  });
  try {
    assert.equal(await detectProjectIcon(root), "public/img/app.png");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads the largest icon from a web manifest", async () => {
  const root = repo({
    "public/site.webmanifest": JSON.stringify({ icons: [{ src: "/small.png", sizes: "48x48" }, { src: "/big.png", sizes: "512x512" }] }),
    "public/small.png": PNG,
    "public/big.png": PNG,
  });
  try {
    assert.equal(await detectProjectIcon(root), "public/big.png");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uses Expo's app.json icon", async () => {
  const root = repo({ "app.json": JSON.stringify({ expo: { icon: "./art/app.png" } }), "art/app.png": PNG });
  try {
    assert.equal(await detectProjectIcon(root), "art/app.png");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Next.js app-router icon beats a public favicon", async () => {
  const root = repo({ "app/icon.png": PNG, "public/favicon.svg": "<svg/>" });
  try {
    assert.equal(await detectProjectIcon(root), "app/icon.png");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Expo's assets/icon.png is found without app.json", async () => {
  const root = repo({ "assets/icon.png": PNG });
  try {
    assert.equal(await detectProjectIcon(root), "assets/icon.png");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SvelteKit static favicon and Vite public favicon are found", async () => {
  const svelte = repo({ "static/favicon.png": PNG });
  const vite = repo({ "public/favicon.ico": "ico" });
  try {
    assert.equal(await detectProjectIcon(svelte), "static/favicon.png");
    assert.equal(await detectProjectIcon(vite), "public/favicon.ico");
  } finally {
    rmSync(svelte, { recursive: true, force: true });
    rmSync(vite, { recursive: true, force: true });
  }
});

test("a generic logo in src/assets is found, and a public favicon beats it", async () => {
  const logoOnly = repo({ "src/assets/logo.svg": "<svg/>" });
  const both = repo({ "src/assets/logo.svg": "<svg/>", "public/favicon.png": PNG });
  try {
    assert.equal(await detectProjectIcon(logoOnly), "src/assets/logo.svg");
    assert.equal(await detectProjectIcon(both), "public/favicon.png");
  } finally {
    rmSync(logoOnly, { recursive: true, force: true });
    rmSync(both, { recursive: true, force: true });
  }
});

test("ignores non-image files and empty files", async () => {
  const root = repo({ "public/favicon.txt": "x", "public/logo.png": "" });
  try {
    assert.equal(await detectProjectIcon(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("never returns or serves a file outside the repo", async () => {
  const outside = repo({ "secret.png": PNG });
  const root = repo({ "index.html": `<link rel="icon" href="../../${outside.slice(1)}/secret.png">` });
  try {
    assert.equal(await detectProjectIcon(root), null);
    assert.equal(await iconFile(root, "../secret.png"), null);
    assert.equal(await iconFile(root, "/etc/passwd"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("refuses a symlink that points out of the repo", async () => {
  const outside = repo({ "logo.png": PNG });
  const root = repo({});
  symlinkSync(join(outside, "logo.png"), join(root, "logo.png"));
  try {
    assert.equal(await detectProjectIcon(root), null);
    assert.equal(await iconFile(root, "logo.png"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("iconFile resolves an in-repo icon to its absolute path", async () => {
  const root = repo({ "public/favicon.png": PNG });
  try {
    assert.equal(await iconFile(root, "public/favicon.png"), join(root, "public/favicon.png"));
    assert.equal(iconMime("public/favicon.png"), "image/png");
    assert.equal(iconMime("logo.SVG"), "image/svg+xml");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
