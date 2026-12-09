// Vite config for the vibeboard web app.
//   dev:   npx vite --config web/vite.config.ts            (proxies the API to the daemon)
//   build: npx vite build --config web/vite.config.ts      (writes web/dist, served by the daemon)
// The daemon origin defaults to http://127.0.0.1:4747; set VIBEBOARD_DAEMON to point elsewhere.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const daemon = process.env.VIBEBOARD_DAEMON || "http://127.0.0.1:4747";

export default defineConfig({
  root: webRoot,
  publicDir: "public",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2023",
    sourcemap: true,
    chunkSizeWarningLimit: 900,
  },
  server: {
    // web/ imports domain types from ../src/shared.
    fs: { allow: [repoRoot] },
    proxy: {
      // SSE (/api/events) goes through the same proxy; it streams fine.
      "/api": { target: daemon, changeOrigin: false, ws: false },
      "/mcp": { target: daemon, changeOrigin: false },
      // Guest links: /g/<token> (the daemon sets the guest session and redirects).
      "^/g/": { target: daemon, changeOrigin: false },
    },
  },
  preview: {
    proxy: {
      "/api": { target: daemon },
      "/mcp": { target: daemon },
      "^/g/": { target: daemon },
    },
  },
});
