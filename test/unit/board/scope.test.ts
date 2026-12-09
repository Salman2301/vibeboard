import assert from "node:assert/strict";
import { test } from "node:test";
import { routeMatches, routeOfFile, sameFile, sourceFile } from "../../../src/board/scope.ts";

test("route files: Next app and pages dirs, Expo Router", () => {
  assert.deepEqual(routeOfFile("src/app/(shop)/orders/[id]/page.tsx"), { segments: ["orders", ":"], prefix: false });
  assert.deepEqual(routeOfFile("app/page.tsx"), { segments: [], prefix: false });
  assert.deepEqual(routeOfFile("apps/web/app/settings/layout.tsx"), { segments: ["settings"], prefix: true });
  assert.deepEqual(routeOfFile("app/docs/[...slug]/page.mdx"), { segments: ["docs", "*"], prefix: false });
  assert.deepEqual(routeOfFile("pages/blog/[slug].tsx"), { segments: ["blog", ":"], prefix: false });
  assert.deepEqual(routeOfFile("pages/index.tsx"), { segments: [], prefix: false });
  assert.deepEqual(routeOfFile("app/(tabs)/profile.tsx"), { segments: ["profile"], prefix: false });
  assert.deepEqual(routeOfFile("app/user/_layout.tsx"), { segments: ["user"], prefix: true });
});

test("files that are no route, or the whole app, give none", () => {
  for (const file of ["src/components/Button.tsx", "app/layout.tsx", "app/(tabs)/_layout.tsx", "pages/_app.tsx", "pages/api/users.ts", "app/api/users/route.ts", "app/+not-found.tsx", "app/_components/nav.tsx", "app/globals.css"]) {
    assert.equal(routeOfFile(file), null, file);
  }
});

test("a route file matches screens on its route (layouts: everything under it)", () => {
  assert.equal(routeMatches({ segments: ["orders", ":"], prefix: false }, "/orders/:id"), true);
  assert.equal(routeMatches({ segments: ["orders", ":"], prefix: false }, "/orders/new"), true);
  assert.equal(routeMatches({ segments: ["orders", "new"], prefix: false }, "/orders/:id"), false);
  assert.equal(routeMatches({ segments: ["orders", ":"], prefix: false }, "/orders"), false);
  assert.equal(routeMatches({ segments: ["settings"], prefix: true }, "/settings/billing"), true);
  assert.equal(routeMatches({ segments: ["settings"], prefix: false }, "/settings/billing"), false);
  assert.equal(routeMatches({ segments: ["docs", "*"], prefix: false }, "/docs/a/b"), true);
  assert.equal(routeMatches({ segments: [], prefix: false }, "/"), true);
});

test("element sources become repo paths; files compare across a monorepo prefix", () => {
  assert.equal(sourceFile("webpack-internal:///./src/app/page.tsx:12:5", "/repo"), "src/app/page.tsx");
  assert.equal(sourceFile("webpack://_N_E/(app-pages-browser)/./src/x.tsx?abc", "/repo"), "src/x.tsx");
  assert.equal(sourceFile("/repo/src/y.tsx:3", "/repo"), "src/y.tsx");
  assert.equal(sourceFile("file:///repo/src/z.tsx", "/repo"), "src/z.tsx");
  assert.equal(sameFile("src/x.tsx", "apps/web/src/x.tsx"), true);
  assert.equal(sameFile("x.tsx", "apps/web/x.tsx"), false);
  assert.equal(sameFile("src/x.tsx", "src/y.tsx"), false);
});

test("routeOfFile: TanStack Router flat and folder routes", () => {
  assert.deepEqual(routeOfFile("src/routes/settings.tsx"), { segments: ["settings"], prefix: false });
  assert.deepEqual(routeOfFile("src/routes/settings.billing.tsx"), { segments: ["settings", "billing"], prefix: false });
  assert.deepEqual(routeOfFile("src/routes/posts.$postId.tsx"), { segments: ["posts", ":"], prefix: false });
  assert.deepEqual(routeOfFile("src/routes/auth/signin.tsx"), { segments: ["auth", "signin"], prefix: false });
  assert.deepEqual(routeOfFile("src/routes/index.tsx"), { segments: [], prefix: false });
  assert.deepEqual(routeOfFile("src/routes/_app.settings.lazy.tsx"), { segments: ["settings"], prefix: false });
  assert.equal(routeOfFile("src/routes/__root.tsx"), null);
  assert.equal(routeOfFile("src/routes/-App.tsx"), null);
  assert.equal(routeOfFile("src/routeTree.gen.ts"), null);
  assert.equal(routeMatches(routeOfFile("src/routes/posts.$postId.tsx")!, "/posts/:id"), true);
  assert.equal(routeMatches(routeOfFile("src/routes/settings.tsx")!, "/settings/billing"), false);
});
