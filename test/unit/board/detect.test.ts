// detectConfig: a Vite app whose index.html is below its package.json is started at that root (vibeboard's own
// repo: `vite` from the root answered 404 for every page), a Prisma app's install generates the client, and a mobile
// app captures on the platform this machine can run (iOS on a Mac, Android elsewhere).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { apiScript, detectConfig, pickPython, pinnedPnpm, pnpmFor } from "../../../src/board/detect.ts";

function repo(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-detect-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a Vite app with its index.html in a folder below the package.json is started with that root", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "tool", devDependencies: { vite: "^8.0.0" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "web/index.html": "<!doctype html>",
    "web/vite.config.ts": "export default {}",
  });
  try {
    const { config } = await detectConfig(r.root, { baseBranch: "main" });
    assert.equal(config.services?.web?.start, "pnpm exec vite web --port ${port} --strictPort");
    assert.equal(config.services?.web?.cwd, undefined);
  } finally {
    r.done();
  }
});

test("a Vite app with its own index.html, or more than one candidate root, is started where its package.json is", async () => {
  const own = repo({ "package.json": JSON.stringify({ devDependencies: { vite: "^8.0.0" } }), "index.html": "<!doctype html>", "web/index.html": "", "web/vite.config.ts": "" });
  const two = repo({ "package.json": JSON.stringify({ devDependencies: { vite: "^8.0.0" } }), "a/index.html": "", "a/vite.config.ts": "", "b/index.html": "", "b/vite.config.ts": "" });
  try {
    assert.equal((await detectConfig(own.root, { baseBranch: "main" })).config.services?.web?.start, "npx vite --port ${port} --strictPort");
    assert.equal((await detectConfig(two.root, { baseBranch: "main" })).config.services?.web?.start, "npx vite --port ${port} --strictPort");
  } finally {
    own.done();
    two.done();
  }
});

test("an Expo app captures on iOS on a Mac and on Android elsewhere, with that platform's app id", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "phone", dependencies: { expo: "54.0.0", "expo-dev-client": "6.0.0" } }),
    "package-lock.json": "{}",
    "app.json": JSON.stringify({ expo: { scheme: "phone", ios: { bundleIdentifier: "com.example.phone.ios" }, android: { package: "com.example.phone" } } }),
  });
  try {
    const mac = await detectConfig(r.root, { baseBranch: "main", host: "darwin" });
    assert.equal(mac.config.apps.mobile.platform, "ios");
    assert.equal(mac.config.apps.mobile.appId, "com.example.phone.ios");
    assert.ok(mac.notes.some((n) => n.includes('"platform": "android"') && n.includes("com.example.phone")), mac.notes.join("\n"));
    const linux = await detectConfig(r.root, { baseBranch: "main", host: "linux" });
    assert.equal(linux.config.apps.mobile.platform, "android");
    assert.equal(linux.config.apps.mobile.appId, "com.example.phone");
    assert.equal(linux.config.apps.mobile.runner, "maestro");
  } finally {
    r.done();
  }
});

test("a bare React Native app on Android takes its app id from the Gradle applicationId", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "bare", dependencies: { "react-native": "0.81.0" } }),
    "package-lock.json": "{}",
    "android/app/build.gradle": 'android {\n  defaultConfig {\n    applicationId "com.example.bare"\n  }\n}\n',
  });
  try {
    const { config } = await detectConfig(r.root, { baseBranch: "main", host: "linux" });
    assert.equal(config.apps.mobile.platform, "android");
    assert.equal(config.apps.mobile.appId, "com.example.bare");
  } finally {
    r.done();
  }
});

test("a Prisma app's worktree install also generates the client", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "app", dependencies: { next: "16.0.0", "@prisma/client": "5.14.0" }, devDependencies: { prisma: "5.14.0" } }),
    "package-lock.json": "{}",
    ".npmrc": "ignore-scripts=true\n",
    "prisma/schema.prisma": "generator client { provider = \"prisma-client-js\" }",
  });
  const plain = repo({ "package.json": JSON.stringify({ dependencies: { next: "16.0.0" } }), "package-lock.json": "{}" });
  try {
    assert.equal((await detectConfig(r.root, { baseBranch: "main" })).config.worktree?.install, "npm ci && npx prisma generate");
    assert.equal((await detectConfig(plain.root, { baseBranch: "main" })).config.worktree?.install, "npm ci");
  } finally {
    r.done();
    plain.done();
  }
});

test("a React Router v7 app whose dev script runs its own server starts through that script, otherwise with react-router dev", async () => {
  const custom = repo({
    "package.json": JSON.stringify({ name: "epic", scripts: { dev: "cross-env NODE_ENV=development MOCKS=true node ./server/dev-server.js" }, dependencies: { "react-router": "7.0.0" }, devDependencies: { "@react-router/dev": "7.0.0", vite: "6.0.0" } }),
    "package-lock.json": "{}",
    "vite.config.ts": "",
  });
  const plain = repo({
    "package.json": JSON.stringify({ name: "rr", scripts: { dev: "react-router dev" }, devDependencies: { "@react-router/dev": "7.0.0", vite: "6.0.0" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "vite.config.ts": "",
  });
  try {
    const a = (await detectConfig(custom.root, { baseBranch: "main" })).config.services?.web;
    assert.equal(a?.start, "npm run dev");
    assert.deepEqual(a?.env, { PORT: "${port}" });
    assert.equal((await detectConfig(plain.root, { baseBranch: "main" })).config.services?.web?.start, "pnpm exec react-router dev --port ${port} --strictPort");
  } finally {
    custom.done();
    plain.done();
  }
});

test("an Express API at the repo root with the React client in frontend/ starts the API alone with the client", async () => {
  const shop = repo({
    "package.json": JSON.stringify({ name: "proshop", scripts: { start: "node backend/server.js", server: "nodemon backend/server.js", dev: 'concurrently "npm run server" "npm run client"' }, dependencies: { express: "4.0.0", mongoose: "8.0.0" } }),
    "package-lock.json": "{}",
    ".env.example": "PORT=5000\nMONGO_URI=\n",
    "frontend/package.json": JSON.stringify({ name: "frontend", proxy: "http://localhost:5000", dependencies: { "react-scripts": "5.0.1" } }),
    "frontend/package-lock.json": "{}",
  });
  try {
    const { config, notes } = await detectConfig(shop.root, { baseBranch: "main" });
    const api = config.services?.api;
    assert.equal(api?.start, "npm run start");
    assert.equal(api?.cwd, undefined);
    assert.deepEqual(api?.port, { fixed: 5000 });
    assert.equal(config.services?.frontend?.env?.VIBEBOARD_API_URL, "${services.api.url}");
    assert.ok(notes.some((n) => n.includes("AirPlay")));
  } finally {
    shop.done();
  }
});

test("a server-rendered Express app (Pug views) is the web app, started by its own script on PORT", async () => {
  const app = repo({
    "package.json": JSON.stringify({ name: "hackathon-starter", scripts: { start: "node app.js", test: "playwright test" }, dependencies: { express: "5.0.0", pug: "3.0.0", mongoose: "8.0.0" } }),
    "package-lock.json": "{}",
  });
  try {
    const { config } = await detectConfig(app.root, { baseBranch: "main" });
    const web = config.services?.web;
    assert.equal(web?.start, "npm run start");
    assert.deepEqual(web?.env, { PORT: "${port}" });
    assert.equal(config.apps.web?.title, "Web");
    assert.equal(config.services?.api, undefined, "not also an API");
  } finally {
    app.done();
  }
});

test("an API's own script is chosen over one that also starts the client", () => {
  assert.equal(apiScript({ dev: "nodemon index.js" }, ["client"]), "dev");
  assert.equal(apiScript({ dev: "concurrently a b", start: "node server.js" }, ["frontend"]), "start");
  assert.equal(apiScript({ dev: "npm run client & npm run server", start: "npm --prefix frontend start", server: "node api.js" }, ["frontend"]), "server");
  assert.equal(apiScript({ dev: "concurrently a b" }, []), null);
});

test("a Django repo (manage.py, django in requirements.txt) is a web app run by runserver from a .venv per checkout", async () => {
  const dj = repo({ "manage.py": "#!/usr/bin/env python\n", "requirements.txt": "Django==6.1.2\ndjango-allauth\n", "pyproject.toml": '[project]\nrequires-python = ">=3.12"\n', "accounts/models.py": "" });
  try {
    const { config, notes } = await detectConfig(dj.root, { baseBranch: "main" });
    const web = config.services?.web;
    assert.match(web?.start ?? "", /manage\.py migrate --noinput && exec \.venv\/bin\/python manage\.py runserver 127\.0\.0\.1:\$\{port\} --noreload$/);
    assert.match(config.worktree?.install ?? "", /^test -x \.venv\/bin\/python \|\| python3(\.1[2-9])? -m venv \.venv && \.venv\/bin\/pip install -q -r requirements\.txt$/);
    assert.equal(config.apps.web?.runner, "playwright");
    assert.ok(config.apps.web?.inputs.includes("**/*.py"));
    assert.ok(notes.some((n) => n.includes("Django app")));
    assert.ok(!notes.some((n) => n.startsWith("No app detected")));
  } finally {
    dj.done();
  }
});

test("the Python for a new virtualenv is the newest on PATH the project allows", () => {
  assert.equal(pickPython(12, (c) => c === "python3.12" || c === "python3.10"), "python3.12");
  assert.equal(pickPython(12, (c) => c === "python3.10"), "python3");
  assert.equal(pickPython(10, (c) => c === "python3.11"), "python3.11");
});

test("a classic Remix app with its own server and no remix-serve builds and starts that server on PORT", async () => {
  const blues = repo({
    "package.json": JSON.stringify({
      name: "blues",
      scripts: { build: "remix build", "dev:remix": 'remix dev --manual -c "node ./build/server.js"', start: "node ./build/server.js" },
      dependencies: { "@remix-run/express": "2.0.0" },
      devDependencies: { "@remix-run/dev": "2.0.0" },
    }),
    "remix.config.js": "module.exports = {}",
  });
  try {
    const web = (await detectConfig(blues.root, { baseBranch: "main" })).config.services?.web;
    assert.equal(web?.start, "npm run build && npm run start");
    assert.deepEqual(web?.env, { PORT: "${port}", METRICS_PORT: "0" });
  } finally {
    blues.done();
  }
});

test("a classic Remix app with vite only for its tests starts with remix dev, not vite:dev", async () => {
  const classic = repo({
    "package.json": JSON.stringify({ name: "indie", devDependencies: { "@remix-run/dev": "2.0.0", vite: "5.0.0", vitest: "1.0.0" } }),
    "package-lock.json": "{}",
    "remix.config.js": "module.exports = {}",
  });
  const viteRemix = repo({ "package.json": JSON.stringify({ devDependencies: { "@remix-run/dev": "2.8.0", vite: "5.0.0" } }), "package-lock.json": "{}", "vite.config.ts": "" });
  try {
    const web = (await detectConfig(classic.root, { baseBranch: "main" })).config.services?.web;
    assert.equal(web?.start, "npx remix dev");
    assert.deepEqual(web?.env, { PORT: "${port}" });
    assert.equal((await detectConfig(viteRemix.root, { baseBranch: "main" })).config.services?.web?.start, "npx remix vite:dev --port ${port} --strictPort");
  } finally {
    classic.done();
    viteRemix.done();
  }
});

test("a repo with no lockfile still gets an install, and an old pnpm lockfile pins the pnpm that can read it", async () => {
  const none = repo({ "package.json": JSON.stringify({ dependencies: { next: "14.0.0" } }) });
  const v6 = repo({ "package.json": JSON.stringify({ dependencies: { next: "14.0.0" } }), "pnpm-lock.yaml": "lockfileVersion: '6.0'\n" });
  const v5 = repo({ "package.json": JSON.stringify({ dependencies: { next: "13.0.0" } }), "pnpm-lock.yaml": "lockfileVersion: 5.4\n" });
  const declared = repo({ "package.json": JSON.stringify({ packageManager: "pnpm@8.15.0", dependencies: { next: "14.0.0" } }), "pnpm-lock.yaml": "lockfileVersion: '6.0'\n" });
  try {
    assert.equal((await detectConfig(none.root, { baseBranch: "main" })).config.worktree?.install, "npm install --no-audit --no-fund");
    const six = (await detectConfig(v6.root, { baseBranch: "main" })).config;
    assert.equal(six.worktree?.install, "npx -y pnpm@8 install --frozen-lockfile");
    assert.equal(six.services?.web?.start, "npx -y pnpm@8 exec next dev --port ${port}");
    assert.equal((await detectConfig(v5.root, { baseBranch: "main" })).config.worktree?.install, "npx -y pnpm@7 install --frozen-lockfile");
    assert.equal((await detectConfig(declared.root, { baseBranch: "main" })).config.worktree?.install, "pnpm install --frozen-lockfile", "packageManager decides (corepack)");
  } finally {
    for (const r of [none, v6, v5, declared]) r.done();
  }
});

test("a Prisma schema with TypedSQL generates its SQL client too", async () => {
  const r = repo({
    "package.json": JSON.stringify({ dependencies: { "@prisma/client": "6.0.0" }, devDependencies: { prisma: "6.0.0" } }),
    "package-lock.json": "{}",
    "prisma/schema.prisma": 'generator client {\n  provider = "prisma-client-js"\n  previewFeatures = ["typedSql"]\n}',
  });
  try {
    assert.equal((await detectConfig(r.root, { baseBranch: "main" })).config.worktree?.install, "npm ci && npx prisma generate --sql");
  } finally {
    r.done();
  }
});

test("a repo whose client and server each have their own lockfile installs both and starts the API server with the client", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "store", scripts: { dev: "concurrently npm:client npm:server" } }),
    "package-lock.json": "{}",
    "client/package.json": JSON.stringify({ dependencies: { react: "18.0.0", vite: "5.0.0" } }),
    "client/package-lock.json": "{}",
    "client/index.html": "<div id=root></div>",
    "server/package.json": JSON.stringify({ scripts: { start: "node index.js" }, dependencies: { express: "4.0.0", pg: "8.0.0" } }),
    "server/package-lock.json": "{}",
    "server/.env.example": "PORT=9000\n",
  });
  try {
    const config = (await detectConfig(r.root, { baseBranch: "main" })).config;
    assert.equal(config.worktree?.install, "npm ci && (cd client && npm ci) && (cd server && npm ci)");
    const api = config.services?.server;
    assert.ok(api, "the Express server is a service of its own");
    assert.equal(api.start, "npm run start");
    assert.equal(api.cwd, "server");
    assert.deepEqual(api.port, { fixed: 9000 }, "the port its env example names, which the client calls");
    assert.equal(config.services?.client?.env?.VIBEBOARD_SERVER_URL, "${services.server.url}", "so the client's captures start it");
  } finally {
    r.done();
  }
});

test("a repo that pins another pnpm major runs that pnpm through npx; old lockfiles keep their pnpm", () => {
  assert.equal(pinnedPnpm({ engines: { pnpm: "12.3.4" } }), "12.3.4");
  assert.equal(pinnedPnpm({ packageManager: "pnpm@10.4.1+sha512.abc", engines: { pnpm: "10.4.1" } }), null, "pnpm switches to packageManager itself");
  assert.equal(pinnedPnpm({ engines: { pnpm: ">=9" } }), null);
  assert.equal(pnpmFor("12.3.4", "11.9.0", "9"), "npx -y pnpm@12.3.4");
  assert.equal(pnpmFor("11.2.0", "11.9.0", "9"), "pnpm");
  assert.equal(pnpmFor("12.3.4", null, "9"), "npx -y pnpm@12.3.4");
  assert.equal(pnpmFor(null, null, "6"), "npx -y pnpm@8");
  assert.equal(pnpmFor(null, null, "9"), "pnpm");
});
