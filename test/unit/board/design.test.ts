// The design system read from a checkout's files (src/board/design.ts): detection, the config override, token
// parsing per format, grouping, colour and length normalising, element-map fingerprints and usage on screens.
import assert from "node:assert/strict";
import { test } from "node:test";
import { componentName, firstFamily, lengthPx, mapFingerprint, normalizeColor, parseCssTokens, parseJsTokens, parseJsonTokens, readDesignSystem, scanDesignSystem, tokenGroup, withUsage } from "../../../src/board/design.ts";
import { validateConfig } from "../../../src/board/config-file.ts";
import type { ElementMap } from "../../../src/shared/types.ts";

const FILES = [
  "package.json",
  "tailwind.config.ts",
  "src/styles/globals.css",
  "src/styles/print.css",
  "src/theme/tokens.json",
  "src/components/ui/button.tsx",
  "src/components/ui/dropdown-menu/index.tsx",
  "src/components/ui/button.test.tsx",
  "src/components/ui/button.stories.tsx",
  "src/components/OrderRow.tsx",
  "src/app/page.tsx",
  ".storybook/main.ts",
  "node_modules/x/tokens.css",
];

test("detection: token files, Tailwind, stylesheet candidates, the shared components folder and Storybook", () => {
  const scan = scanDesignSystem(FILES);
  assert.equal(scan.source, "detected");
  const kinds = Object.fromEntries(scan.files.map((f) => [f.path, f.kind]));
  assert.equal(kinds["tailwind.config.ts"], "tailwind");
  assert.equal(kinds["src/theme/tokens.json"], "tokens");
  assert.equal(kinds["src/components/ui/button.tsx"], "components");
  assert.equal(kinds["src/components/ui/dropdown-menu/index.tsx"], "components");
  // Tests, stories and the app's other components are not the shared folder; node_modules never counts.
  assert.equal(kinds["src/components/ui/button.test.tsx"], undefined);
  assert.equal(kinds["src/components/ui/button.stories.tsx"], "storybook");
  assert.equal(kinds["src/components/OrderRow.tsx"], undefined);
  assert.equal(kinds["node_modules/x/tokens.css"], undefined);
  assert.equal(kinds[".storybook/main.ts"], "storybook");
  assert.deepEqual(scan.candidates, ["src/styles/globals.css"]);
  assert.deepEqual(scan.storybook, { dir: ".storybook", stories: 1 });
  assert.ok(scan.stories.has("Button"));
});

test("detection falls back to a top-level components folder, and finds nothing in a bare repo", () => {
  const scan = scanDesignSystem(["src/components/Card.tsx", "src/components/card.test.tsx", "src/pages/index.tsx"]);
  assert.deepEqual(scan.files, [{ path: "src/components/Card.tsx", kind: "components" }]);
  assert.equal(scanDesignSystem(["README.md", "src/main.ts"]).source, "none");
});

test("the config override replaces each part it names; storybook false turns Storybook off", () => {
  const scan = scanDesignSystem(FILES, { tokens: ["src/styles/print.css"], components: ["src/components/*.tsx"], storybook: false });
  assert.equal(scan.source, "config");
  assert.deepEqual(scan.files, [
    { path: "src/styles/print.css", kind: "css" },
    { path: "src/components/OrderRow.tsx", kind: "components" },
  ]);
  assert.deepEqual(scan.candidates, []);
  assert.equal(scan.storybook, null);
});

test("config validation: designSystem globs, the Storybook folder or false, no unknown keys", () => {
  const base = { version: 1, apps: { web: { platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } } };
  assert.deepEqual(validateConfig({ ...base, designSystem: { tokens: ["src/tokens.css"], components: ["src/ui/**"], storybook: false } }), []);
  assert.deepEqual(validateConfig({ ...base, designSystem: { storybook: ".storybook" } }), []);
  const errors = validateConfig({ ...base, designSystem: { tokens: "src/tokens.css", storybook: 3, colours: [] } });
  assert.equal(errors.length, 3);
  assert.match(errors.join("\n"), /designSystem.tokens must be a list of globs/);
  assert.match(errors.join("\n"), /unknown key "colours"/);
});

test("component names: PascalCase from kebab file names; index files take the folder's", () => {
  assert.equal(componentName("src/components/ui/button.tsx"), "Button");
  assert.equal(componentName("src/components/ui/dropdown-menu/index.tsx"), "DropdownMenu");
  assert.equal(componentName("packages/ui/src/DatePicker.vue"), "DatePicker");
});

test("CSS tokens: custom properties in any block, SCSS and Less variables, comments skipped, the first of a name wins", () => {
  const css = [":root {", "  /* --ghost: red; */", "  --background: #ffffff;", "  --primary: 222.2 47.4% 11.2%;", "  --radius: 0.5rem;", "  --font-sans: 'Inter', sans-serif;", "}", ".dark { --background: #000; }", "@theme { --color-brand: oklch(0.7 0.1 200); --text-sm: 0.875rem; }", "$space-4: 16px;", "@media (min-width: 640px) { a { color: red } }"].join("\n");
  const tokens = parseCssTokens("src/styles/globals.css", css);
  const byName = Object.fromEntries(tokens.map((t) => [t.name, t]));
  assert.equal(byName["--ghost"], undefined);
  assert.deepEqual([byName["--background"].value, byName["--background"].group, byName["--background"].line], ["#ffffff", "color", 3]);
  assert.equal(byName["--primary"].group, "color");
  assert.equal(byName["--radius"].group, "radius");
  assert.equal(byName["--font-sans"].group, "type");
  assert.equal(byName["--color-brand"].group, "color");
  assert.equal(byName["--text-sm"].group, "type");
  assert.equal(byName["space-4"].group, "spacing");
  assert.equal(tokens.filter((t) => t.name === "--background").length, 1);
  assert.equal(byName.media, undefined);
});

test("JSON tokens: W3C $value/$type, Style Dictionary value, plain nesting; non-design values dropped", () => {
  const json = JSON.stringify({ color: { brand: { $value: "#3366ff", $type: "color" }, text: { value: "#111" } }, space: { "4": "16px" }, name: "not a token" }, null, 2);
  const tokens = parseJsonTokens("tokens.json", json);
  assert.deepEqual(
    tokens.map((t) => [t.name, t.value, t.group]),
    [
      ["color-brand", "#3366ff", "color"],
      ["color-text", "#111", "color"],
      ["space-4", "16px", "spacing"],
    ],
  );
  assert.deepEqual(parseJsonTokens("package.json", '{"name":"x","version":"1.0.0","private":true}'), []);
  assert.deepEqual(parseJsonTokens("broken.json", "{"), []);
});

test("JS/TS themes and Tailwind configs: nested keys by braces, categories group their leaves, arrays and DEFAULT", () => {
  const tw = [
    "import type { Config } from 'tailwindcss';",
    "export default {",
    "  content: ['./src/**/*.tsx'],",
    "  darkMode: 'class',",
    "  theme: {",
    "    extend: {",
    "      colors: {",
    "        brand: { DEFAULT: '#3366ff', 50: '#eef2ff' }, // comment",
    "        ink: 'hsl(222 47% 11%)',",
    "      },",
    "      fontFamily: { sans: ['Inter', 'sans-serif'] },",
    "      spacing: { 18: '4.5rem' },",
    "      borderRadius: { xl: '1rem' },",
    "    },",
    "  },",
    "} satisfies Config;",
  ].join("\n");
  const tokens = parseJsTokens("tailwind.config.ts", tw);
  assert.deepEqual(
    tokens.map((t) => [t.name, t.value, t.group, t.line]),
    [
      ["colors-brand", "#3366ff", "color", 8],
      ["colors-brand-50", "#eef2ff", "color", 8],
      ["colors-ink", "hsl(222 47% 11%)", "color", 9],
      ["fontFamily-sans", "Inter, sans-serif", "type", 11],
      ["spacing-18", "4.5rem", "spacing", 12],
      ["borderRadius-xl", "1rem", "radius", 13],
    ],
  );
});

test("grouping by name and value", () => {
  assert.equal(tokenGroup("--shadow-md", "0 1px 2px rgb(0 0 0 / 0.1)"), "shadow");
  assert.equal(tokenGroup("--text-muted", "#666"), "color");
  assert.equal(tokenGroup("--line-height-tight", "1.25"), "type");
  assert.equal(tokenGroup("--header-h", "64px"), "spacing");
  assert.equal(tokenGroup("--z-modal", "50"), "other");
  assert.equal(tokenGroup("anything", "16px", "type"), "type");
});

test("values: colours as computed styles write them, lengths in px, the first named font family", () => {
  assert.equal(normalizeColor("#FFF"), "rgb(255, 255, 255)");
  assert.equal(normalizeColor("#3366ff80"), "rgba(51, 102, 255, 0.502)");
  assert.equal(normalizeColor("rgb(51 102 255 / 50%)"), "rgba(51, 102, 255, 0.5)");
  assert.equal(normalizeColor("rgba(0,0,0,0)"), "rgba(0, 0, 0, 0)");
  assert.equal(normalizeColor("hsl(0, 100%, 50%)"), "rgb(255, 0, 0)");
  assert.equal(normalizeColor("0 0% 100%"), "rgb(255, 255, 255)");
  assert.equal(normalizeColor("oklch(0.7  0.1 200)"), "oklch(0.7 0.1 200)");
  assert.equal(normalizeColor("16px"), null);
  assert.equal(lengthPx("0.875rem"), 14);
  assert.equal(lengthPx("12px"), 12);
  assert.equal(lengthPx("1.5"), null);
  assert.equal(firstFamily('"Inter", system-ui, sans-serif'), "inter");
  assert.equal(firstFamily("sans-serif"), null);
});

const MAP = {
  styles: [{ color: "rgb(255, 255, 255)", "background-color": "rgb(51, 102, 255)", "font-size": "14px", "font-family": "Inter, sans-serif" }, { border: "1px solid rgb(17, 17, 17)" }],
  elements: [{ source: "webpack-internal:///./src/components/ui/button.tsx:3:5", component: [] }],
  components: [
    { name: "Button", owner: null, parent: null, at: "src/components/ui/button.tsx:3:5", usedAt: null },
    { name: "Dialog", owner: 0, parent: null, at: "node_modules/ui/dialog.js:1:1", usedAt: null, lib: true },
  ],
} as unknown as ElementMap;

test("fingerprints: colours (borders too), font sizes and families, app component files and names, no libraries", () => {
  const fp = mapFingerprint(MAP, "/repo");
  assert.deepEqual([...fp.colors].sort(), ["rgb(17, 17, 17)", "rgb(255, 255, 255)", "rgb(51, 102, 255)"]);
  assert.deepEqual([...fp.fontSizes], [14]);
  assert.deepEqual([...fp.families], ["inter"]);
  assert.deepEqual([...fp.files], ["src/components/ui/button.tsx"]);
  assert.deepEqual([...fp.names], ["Button"]);
  assert.equal(mapFingerprint(null, "/repo").colors.size, 0);
});

test("usage: colour, font-size and family tokens by value (aliases resolved), components by file; spacing unmatched", () => {
  const css = ":root { --blue: #3366ff; --primary: var(--blue); --red: #ff0000; --text-sm: 0.875rem; --font-sans: Inter, sans-serif; --space-2: 8px; }";
  const scan = scanDesignSystem(["src/styles/globals.css", "src/components/ui/button.tsx", "src/components/ui/card.tsx"]);
  const read = readDesignSystem(scan, (p) => (p.endsWith(".css") ? css : null));
  assert.deepEqual(
    read.files.map((f) => f.kind),
    ["css", "components", "components"],
  );
  const screens = new Map([
    ["checkout", [mapFingerprint(MAP, "/repo")]],
    ["home", [mapFingerprint({ styles: [{ color: "rgb(0, 0, 0)" }] } as unknown as ElementMap, "/repo")]],
  ]);
  const ds = withUsage(read, screens);
  const tok = Object.fromEntries(ds.tokens.map((t) => [t.name, t.screens]));
  assert.deepEqual(tok["--blue"], ["checkout"]);
  assert.deepEqual(tok["--primary"], ["checkout"]);
  assert.deepEqual(tok["--red"], []);
  assert.deepEqual(tok["--text-sm"], ["checkout"]);
  assert.deepEqual(tok["--font-sans"], ["checkout"]);
  assert.equal(tok["--space-2"], null);
  assert.equal(ds.tokens.find((t) => t.name === "--primary")?.value, "var(--blue)");
  assert.ok(!("resolved" in (ds.tokens.find((t) => t.name === "--primary") as object)));
  // Without any element map, token usage is unknown.
  assert.ok(withUsage(read, new Map()).tokens.every((t) => t.screens === null));
  assert.deepEqual(
    ds.components.map((c) => [c.name, c.screens]),
    [
      ["Button", ["checkout"]],
      ["Card", []],
    ],
  );
});

test("a stylesheet candidate without custom properties is left out", () => {
  const scan = scanDesignSystem(["src/index.css"]);
  assert.deepEqual(readDesignSystem(scan, () => "body { margin: 0 }").files, []);
  assert.deepEqual(readDesignSystem(scan, () => ":root{--x: 4px}").files, [{ path: "src/index.css", kind: "css" }]);
});
