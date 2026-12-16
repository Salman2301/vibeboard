// Which dev servers a capture starts, in which order, and the deep link that points a dev build at its bundler.
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseServiceOf, devClientUrl, servicesFor } from "../../../src/runner/execute.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";

const svc = (start: string, env?: Record<string, string>) => ({ start, port: "auto", ...(env ? { env } : {}) });
const config = (services: Record<string, unknown>, apps: Record<string, unknown>) => ({ version: 1, services, apps }) as unknown as VibeBoardConfig;

test("a web app gets the first service as its base when it names none", () => {
  const c = config({ web: svc("pnpm dev"), api: svc("pnpm api") }, { site: { platform: "web", runner: "playwright" } });
  assert.equal(baseServiceOf(c, "site"), "web");
  assert.deepEqual(servicesFor(c, "site"), ["web"]);
});

test("playwright.service picks the base, and an unknown name gives none", () => {
  const c = config({ web: svc("a"), docs: svc("b") }, { good: { platform: "web", runner: "playwright", playwright: { service: "docs" } }, bad: { platform: "web", runner: "playwright", playwright: { service: "nope" } } });
  assert.equal(baseServiceOf(c, "good"), "docs");
  assert.equal(baseServiceOf(c, "bad"), null);
  assert.deepEqual(servicesFor(c, "bad"), []);
});

test("a mobile app has no base service and starts only the services its config references", () => {
  const c = config({ api: svc("pnpm api"), web: svc("pnpm web") }, { phone: { platform: "ios", runner: "maestro", env: { API_URL: "${services.api.url}" } } });
  assert.equal(baseServiceOf(c, "phone"), null);
  assert.deepEqual(servicesFor(c, "phone"), ["api"]);
});

test("services a service references start first, transitively; a cycle does not loop", () => {
  const c = config(
    {
      web: svc("pnpm web", { API: "${services.api.url}" }),
      api: svc("pnpm api", { DB: "${services.db.port}" }),
      db: svc("postgres", { BACK: "${services.api.url}" }),
    },
    { site: { platform: "web", runner: "playwright" } },
  );
  assert.deepEqual(servicesFor(c, "site"), ["db", "api", "web"]);
});

test("devClientUrl: openUrl template first, then the Expo dev client or Expo Go link, else none", () => {
  const vars = { bundler: { urlEncoded: "http%3A%2F%2F127.0.0.1%3A8082" } };
  const metro = "http://127.0.0.1:8082";
  assert.equal(devClientUrl({ openUrl: "myapp://dev?u=${bundler.urlEncoded}" } as AppConfig, metro, 8082, vars), "myapp://dev?u=http%3A%2F%2F127.0.0.1%3A8082");
  assert.equal(
    devClientUrl({ scheme: "pulse" } as AppConfig, metro, 8082, vars),
    "pulse://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8082&disableOnboarding=1&__expo_disable_fab=1",
  );
  assert.equal(devClientUrl({ appKind: "expo-go" } as AppConfig, metro, 8082, vars), "exp://127.0.0.1:8082");
  assert.equal(devClientUrl({ appKind: "expo-dev-client" } as AppConfig, metro, 8082, vars), null, "a dev client needs a scheme");
  assert.equal(devClientUrl({ appKind: "bare" } as AppConfig, metro, 8082, vars), null);
});
