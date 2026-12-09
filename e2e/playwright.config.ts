// vibeboard's own flows: the board app, driven against a seeded, isolated instance (e2e/fixture/serve.mjs).
//   npm run test:e2e                          starts an instance on 4810 (or reuses one already there), runs every flow
//   VIBEBOARD_BASE_URL=http://127.0.0.1:<p> npx playwright test -c e2e/playwright.config.ts   against a running one
// Under vibeboard (vibeboard.config.json, services.web) vibeboard starts the instance itself, sets
// VIBEBOARD_BASE_URL and drops webServer.
import { defineConfig } from "@playwright/test";

const PORT = 4810;
const external = process.env.VIBEBOARD_BASE_URL;
const baseURL = external ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  testIgnore: ["fixture/**"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    trace: "retain-on-failure",
  },
  webServer: external
    ? undefined
    : {
        // Relative to this file's folder (Playwright's default cwd for webServer).
        command: `node fixture/serve.mjs --port ${PORT}`,
        url: `${baseURL}/api/health`,
        timeout: 180_000,
        reuseExistingServer: !process.env.CI,
        // SIGTERM lets serve.mjs stop its daemon and remove its temp home (the default is SIGKILL).
        gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
        stdout: "pipe",
        stderr: "pipe",
      },
});
