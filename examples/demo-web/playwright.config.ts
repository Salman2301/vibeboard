import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  use: { baseURL: process.env.VIBEBOARD_BASE_URL ?? "http://127.0.0.1:4500", viewport: { width: 1280, height: 800 } },
  reporter: "list",
});
