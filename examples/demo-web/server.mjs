// A tiny web app for vibeboard's own tests and demos: four pages, one stylesheet, no dependencies.
//   node server.mjs --port 4500
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const portArg = process.argv.indexOf("--port");
const port = Number(portArg > -1 ? process.argv[portArg + 1] : process.env.PORT || 4500);

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Pulse</title>
<link rel="stylesheet" href="/styles.css"></head><body>${body}</body></html>`;

const pages = {
  "/": () => page("Welcome", readFileSync(join(here, "src/home.html"), "utf8")),
  "/login": () => page("Sign in", readFileSync(join(here, "src/login.html"), "utf8")),
  "/dashboard": () => page("Dashboard", readFileSync(join(here, "src/dashboard.html"), "utf8")),
  "/settings": () => page("Settings", readFileSync(join(here, "src/settings.html"), "utf8")),
};

createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/styles.css") {
    res.writeHead(200, { "content-type": "text/css" });
    return res.end(readFileSync(join(here, "src/styles.css")));
  }
  const render = pages[path];
  if (!render) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(render());
}).listen(port, "127.0.0.1", () => console.log(`demo-web on http://127.0.0.1:${port}`));
